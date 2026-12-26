import { randomUUID } from 'node:crypto';
import { ErrorCodes, GrowthTrialAction, RdError, TrialFailure, type CallerContext, type GrowthTrialPage } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { P1Practice } from './learning-practice';
import type { ProjectAccess } from './ports';
import { recordP1Audit } from './project-access';
import { freezeChecks, type Frozen, sealBank } from './trial-inputs';
import { changed, fingerprint, type TrialTarget } from './trial-policy';
import { grade } from './trial-score';
import { admitted, environment, releaseLease, TrialProblem, type TrialResources, verifyTrial } from './trial-verifier';
import { type Plan, plan, type TrialContext, trialView } from './trial-view';

type Launch = { caller: CallerContext; target: TrialTarget; prepared: Plan; runId: string; rows: Frozen[]; budgetSeconds: number };
type Action = GrowthTrialAction['action'];
const descriptions: Record<Action, string> = {
  seal: '已更新影子试验的补充检查', start: '已固定候选和对照版本，启动影子试验', retry: '按原版本和样本重试三组核对',
  cancel: '已要求停止试验', observe: '已授权只读影子观察', stop: '已关闭影子观察',
};

function retryRows(db: Db, runId: string, current: Plan) {
  const prior = db.get<{ snapshot_json: string }>('SELECT snapshot_json FROM p1_trial_runs WHERE id=? AND plan_hash=?', runId, current.planHash);
  if (!prior) throw changed();
  const rows = db.all<{ input_json: string; goal_hash: string; practice_hash: string; family_hash: string; kind: Frozen['kind']; expected: number }>(
    'SELECT * FROM p1_trial_inputs WHERE run_id=? ORDER BY position', runId)
    .map((r): Frozen => ({ input: JSON.parse(r.input_json), kind: r.kind, expected: Boolean(r.expected), goalHash: r.goal_hash,
      practiceHash: r.practice_hash, familyHash: r.family_hash }));
  const snapshot = JSON.parse(prior.snapshot_json);
  if (snapshot.inputs !== fingerprint(rows) || fingerprint({ ...current.snapshot, inputs: snapshot.inputs }) !== fingerprint(snapshot)) throw changed();
  return rows;
}

function begin(ctx: TrialContext, caller: CallerContext, target: TrialTarget, current: Plan,
  page: GrowthTrialPage, input: Extract<GrowthTrialAction, { action: 'start' }> | { action: 'retry'; runId: string }): Launch {
  const { db } = ctx;
  const { planHash, binding, design, context, bank, snapshot } = current;
  if (page.blocked === 'unavailable' || page.blocked === 'capacity') throw new RdError(ErrorCodes.not_ready, '独立验证沙箱暂不可用');
  const retry = input.action === 'retry';
  const previous = page.runs[0];
  if (retry ? (page.blocked !== 'retry' || input.runId !== previous?.id || previous.state !== 'failed') : page.blocked !== null) throw changed();
  const budgetSeconds = retry ? previous!.budgetSeconds : input.budgetSeconds;
  const rows = retry ? retryRows(db, previous!.id, current) : freezeChecks(db, context, design, bank);
  const runId = 'trial_' + randomUUID();
  db.run(`INSERT INTO p1_trial_runs(id,project_id,employee_id,proposal_id,version,actor_id,actor_issuer,plan_hash,
    snapshot_json,fingerprint,candidate,attempt,retry_of,budget_seconds,state,started_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'running',?)`,
  runId, ...binding, caller.subjectId, caller.issuer, planHash, JSON.stringify({ ...snapshot, inputs: fingerprint(rows) }),
  design.chosen.fingerprint, design.chosen.policy, retry ? 2 : 1, retry ? previous!.id : null, budgetSeconds, ctx.now());
  const insert = db.raw.prepare(`INSERT INTO p1_trial_inputs(run_id,position,goal_hash,practice_hash,family_hash,kind,expected,input_json)
    VALUES(?,?,?,?,?,?,?,?)`);
  rows.forEach((row, i) => insert.run(runId, i, row.goalHash, row.practiceHash, row.familyHash,
    row.kind, Number(row.expected), JSON.stringify(row.input)));
  return { caller: { ...caller }, target, prepared: current, runId, rows, budgetSeconds };
}

/** Owner approvals are durable and idempotent. No transaction spans a Pod operation.
 * A retry reuses the original blinded inputs and repeats all arms, never just the losing side. */
export class GrowthTrials {
  private readonly ctx: TrialContext;
  private readonly running = new Map<string, { control: AbortController; done: Promise<void> }>();
  private closing = false;
  private recovering?: Promise<void>;
  private nextCleanup = 0;

  constructor(db: Db, access: ProjectAccess, practice: P1Practice, now: () => string, resources?: TrialResources) {
    this.ctx = { db, access, practice, now, resources };
  }

  read(caller: CallerContext, target: TrialTarget) {
    return trialView(this.ctx, caller, plan(this.ctx, caller, target));
  }

  decide(caller: CallerContext, path: Pick<TrialTarget, 'employeeId' | 'proposalId'>, body: GrowthTrialAction, key: string) {
    const input = GrowthTrialAction.parse(body);
    const { projectId, expectedVersion, action } = input;
    const { employeeId, proposalId } = path;
    const target = { projectId, expectedVersion, employeeId, proposalId };
    const { db, now, resources } = this.ctx;
    if (!key || key.length > 180 || /\s/.test(key)) throw new RdError(ErrorCodes.validation, '幂等键无效');
    if (this.closing) throw new RdError(ErrorCodes.not_ready, '正在停止服务');
    let launch: Launch | undefined;
    let cancel: string | undefined;
    const result = db.tx(() => {
      const current = plan(this.ctx, caller, target);
      const page = trialView(this.ctx, caller, current);
      const previous = db.get<{ request_hash: string }>(`SELECT request_hash FROM p1_trial_actions
        WHERE project_id=? AND employee_id=? AND actor_id=? AND actor_issuer=? AND request_key=?`,
      projectId, employeeId, caller.subjectId, caller.issuer, key);
      const digest = fingerprint([target, input]);
      if (previous) {
        if (previous.request_hash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '相同请求键的内容不一致');
        return page;
      }
      if (input.token !== page.token) throw changed();
      if (resources?.disabled && action !== 'stop' && action !== 'cancel') throw new RdError(ErrorCodes.not_ready, '影子试验已停用');
      let checks: string | null = null;
      if (input.action === 'seal') {
        if (page.blocked === 'running' || page.observation?.state === 'watching') throw changed();
        checks = sealBank(db, current.context, input.checks);
      } else if (input.action === 'start' || input.action === 'retry') {
        launch = begin(this.ctx, caller, target, current, page, input.action === 'start' ? input : { action: 'retry', runId: input.runId });
      } else if (input.action === 'cancel') {
        if (page.runs[0]?.state !== 'running' || page.runs[0]?.id !== input.runId || !this.running.has(input.runId)) throw changed();
        cancel = input.runId;
      } else if (input.action === 'observe') {
        if (page.eligible !== input.runId || page.observation?.state === 'watching') throw changed();
      } else if (page.observation?.runId !== input.runId || page.observation.state === 'stopped') throw changed();
      const runId = launch?.runId ?? ('runId' in input ? input.runId : null);
      const at = now();
      const finalCounts = action === 'stop' && page.observation ? JSON.stringify({
        sampled: page.observation.sampled, added: page.observation.added, removed: page.observation.removed,
      }) : null;
      db.run(`INSERT INTO p1_trial_actions(project_id,employee_id,proposal_id,version,actor_id,actor_issuer,request_key,request_hash,
        at,action,run_id,checks_json,percent,final_counts,permission_epoch)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT membership_version FROM projects WHERE id=?))`,
      ...current.binding, caller.subjectId, caller.issuer, key, digest, at, action, runId, checks, input.action === 'observe' ? input.percent : null, finalCounts, projectId);
      recordP1Audit(db, caller, { projectId, employeeId, action: 'growth.trial.' + action, targetType: 'learning',
        targetId: proposalId, version: expectedVersion, summary: descriptions[action] }, at);
      return trialView(this.ctx, caller, plan(this.ctx, caller, target));
    });
    if (cancel) this.running.get(cancel)?.control.abort();
    if (launch) this.schedule(launch);
    return result;
  }

  private schedule(job: Launch) {
    const control = new AbortController();
    const done = Promise.resolve().then(() => this.drive(job, control.signal)).finally(() => this.running.delete(job.runId));
    this.running.set(job.runId, { control, done });
    // A DB failure leaves state=running for the normal recovery pass.
    void done.catch(() => undefined);
  }

  private async drive(job: Launch, cancelled: AbortSignal) {
    const { db, now, resources } = this.ctx;
    const { prepared, runId, caller, target, rows } = job;
    const started = Date.now();
    const elapsed = () => Math.max(0, Date.now() - started);
    const time = AbortSignal.timeout(job.budgetSeconds * 1000);
    const signal = AbortSignal.any([time, cancelled]);
    const remaining = () => Math.max(1, job.budgetSeconds * 1000 - elapsed());
    // Revalidate across every await. Skip a repeated full 30-day evidence scan only
    // while the connection, external writes and short time window are all unchanged.
    let last: { writes: number; generation: number; at: number } | undefined;
    const check = (force = false) => {
      if (this.closing) throw new TrialProblem('interrupted');
      if (cancelled.aborted) throw new TrialProblem('cancelled');
      if (time.aborted || elapsed() >= job.budgetSeconds * 1000) throw new TrialProblem('timeout');
      if (!admitted(resources)) throw new TrialProblem('unavailable');
      try {
        this.ctx.access.require(caller, 'manage_project', { projectId: target.projectId, kind: 'project' });
        if (environment(resources?.provider) !== prepared.snapshot.verifier) throw changed();
        const stamp = db.get<{ writes: number; generation: number }>(
          'SELECT total_changes() AS writes,data_version AS generation FROM pragma_data_version')!;
        if (!force && last && stamp.writes === last.writes && stamp.generation === last.generation && elapsed() - last.at < 1000) return;
        if (plan(this.ctx, caller, target).planHash !== prepared.planHash) throw changed();
        last = { ...stamp, at: elapsed() };
      } catch { throw new TrialProblem('changed'); }
    };
    try {
      check();
      const values = await verifyTrial({
        db, now, runId, employeeId: target.employeeId, provider: resources!.provider!, environment: prepared.snapshot.verifier!,
        signal, check, remaining, rule: prepared.design.rule, candidate: prepared.design.chosen.policy, questions: rows.map(r => r.input),
        progress: () => {
          const r = db.run("UPDATE p1_trial_runs SET steps=steps+1,elapsed_ms=? WHERE id=? AND state='running'", elapsed(), runId);
          if (r.changes !== 1) throw new TrialProblem('changed');
        },
      });
      const report = grade(rows, values);
      db.tx(() => {
        check(true);
        const saved = db.run(`UPDATE p1_trial_runs SET state='completed',finished_at=?,elapsed_ms=?,report_json=?
          WHERE id=? AND state='running' AND steps=9 AND NOT EXISTS(
            SELECT 1 FROM p1_trial_leases WHERE run_id=? AND released_at IS NULL)`, now(), elapsed(), JSON.stringify(report), runId, runId);
        if (saved.changes !== 1) throw new TrialProblem('release');
      });
    } catch (problem) {
      const failure = problem instanceof TrialProblem ? problem.reason : 'execute';
      const reason = failure === 'release' ? failure : this.closing ? 'interrupted' : cancelled.aborted ? 'cancelled' :
        time.aborted ? 'timeout' : failure;
      db.run(`UPDATE p1_trial_runs SET state='failed',finished_at=?,elapsed_ms=?,failure=? WHERE id=? AND state='running'`,
        now(), elapsed(), TrialFailure.parse(reason), runId);
    }
  }

  /** Single-instance lock held. Never resume a partially scored or interrupted experiment. */
  drain() {
    if (this.closing) return Promise.resolve();
    if (this.recovering) return this.recovering;
    this.recovering = this.recover().finally(() => { this.recovering = undefined; });
    return this.recovering;
  }

  private async recover() {
    const { db, now, resources } = this.ctx;
    for (const row of db.all<{ id: string }>("SELECT id FROM p1_trial_runs WHERE state='running'")) {
      if (this.running.has(row.id)) continue;
      db.run("UPDATE p1_trial_runs SET state='failed',finished_at=?,failure='interrupted' WHERE id=? AND state='running'", now(), row.id);
    }
    if (Date.now() < this.nextCleanup) return;
    this.nextCleanup = Date.now() + 30000;
    const provider = resources?.provider;
    const key = environment(provider);
    if (!key || !provider) return;
    const pending = db.all<{ id: string }>(`SELECT l.sandbox_id AS id FROM p1_trial_leases l JOIN p1_trial_runs r ON l.run_id=r.id
      WHERE l.released_at IS NULL AND r.state='failed' AND l.provider_hash=? AND (l.verify_after IS NULL OR l.verify_after<=?)
      ORDER BY l.last_check_at,l.acquired_at LIMIT 10`, key, now());
    for (const lease of pending) await releaseLease(db, provider, lease.id, now);
  }

  async close() {
    this.closing = true;
    for (const op of this.running.values()) op.control.abort();
    await Promise.allSettled([this.recovering, ...Array.from(this.running.values(), op => op.done)]);
  }
}
