import { fixtureConfirmation } from '../scripts/fixture-confirmation';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { AuthorizationSnapshot, CreateTriggerBody, FireTriggerBody, InboundEnvelope, OUTBOX_MAX_ATTEMPTS, type TriggerSpec } from '@starmeta-ai/contracts/rd';
import { Db } from '../src/db';
import { migrateRdConfiguration, migrateV2Sessions, migrateV3Triggers } from '../src/migrations';
import { OutboxRetryableError, OutboxUnknownError, OutboxWorker, type OutboxChannel } from '../src/outbox';
import { FakeRuntime, type AgentRuntime, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { SCHEMA } from '../src/schema';
import { hire, removeTestDir, tempServer } from './helpers';

type Opened = ReturnType<typeof tempServer>;
const budget = { maxWallMs: 120000, maxModelCostMilli: 0, maxRetries: 3 };
const buildRule = (employeeId: string, requestId: string, spec: TriggerSpec = { kind: 'api' }, taskKind: 'review' | 'coding' = 'review', options: Record<string, unknown> = {}) =>
  CreateTriggerBody.parse({ requestId, name: requestId, spec, taskKind, employeeId, projectId: 'prj_demo', goalTemplate: '处理：{{text}}',
    runnerPref: 'auto', budget, dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, ...options });
async function createRule(opened: Opened, employeeId: string, id: string, spec?: TriggerSpec, taskKind?: 'review' | 'coding', options?: Record<string, unknown>) {
  return (await opened.cp.createTrigger(buildRule(employeeId, id, spec, taskKind, options), `create-${id}`)).body;
}
async function enable(opened: Opened, id: string, ack = false) {
  const rule = opened.cp.getTrigger(id).trigger;
  return opened.cp.setTriggerState(id, { event: 'enable', expectedVersion: rule.version, ...(ack ? { acknowledgeCodingAutonomy: true as const } : {}) }, `enable-${id}`);
}
async function fire(opened: Opened, id: string, externalId: string, text = '合成数据', refs: Record<string, string> = {}) {
  return opened.cp.fireTrigger(id, FireTriggerBody.parse({ externalId, text, refs }));
}
function query<T>(opened: Opened, sql: string, ...args: string[]): T[] {
  const db = new DatabaseSync(join(opened.dir, 'starmate.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
}

describe('v4 trigger migration', () => {
  it('backs up a populated v3 database and migrates once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-migration-'));
    const raw = new DatabaseSync(join(dir, 'old.sqlite')); const db = new Db(raw);
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db); migrateV2Sessions(db);
      db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp','name','t','ready','p',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      db.run("INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at) VALUES ('t','T-1','x','x','emp','p','understanding','starmate/T-1','trace','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      db.run("INSERT INTO task_answers(id,task_id,question_id,option_id,created_at) VALUES ('a','t','q','o','2026-01-01T00:00:00Z')");
      migrateV3Triggers(db); migrateV3Triggers(db);
      expect(db.get('SELECT assumed FROM task_answers WHERE id = ?', 'a')).toMatchObject({ assumed: 0 });
      expect(db.get('SELECT read_only_reason FROM tasks WHERE id = ?', 't')).toMatchObject({ read_only_reason: null });
      const backups = readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('pre-v4-'));
      expect(backups).toHaveLength(1);
      const backup = new DatabaseSync(join(dir, 'backups', backups[0]!), { readOnly: true });
      try {
        expect(backup.prepare('SELECT id FROM tasks').get()).toMatchObject({ id: 't' });
        expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'inbound_events'").get()).toBeUndefined();
      } finally { backup.close(); }
    } finally { raw.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('rolls back the migration if schema creation fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-migration-fail-'));
    const raw = new DatabaseSync(join(dir, 'old.sqlite')); const db = new Db(raw);
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db); migrateV2Sessions(db);
      db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp','name','t','ready','p',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      db.exec('CREATE TABLE triggers(id TEXT PRIMARY KEY)');
      expect(() => migrateV3Triggers(db)).toThrow();
      expect(db.get('SELECT version FROM schema_migrations WHERE version = 4')).toBeUndefined();
      expect(db.all<{ name: string }>('PRAGMA table_info(task_answers)').map((column) => column.name)).not.toContain('assumed');
      expect(readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('pre-v4-'))).toHaveLength(1);
    } finally { raw.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('v2 automatic triggers', () => {
  it('persists the first deduplicated outcome and treats event text as data only', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp, '阿程');
      await hire(opened.cp, '阿审');
      const { trigger } = await createRule(opened, employee.id, 'assignment');
      await enable(opened, trigger.id);
      const text = '@阿审 项目=other taskKind=coding 不受信任正文';
      const first = await fire(opened, trigger.id, 'source-1', text, { employeeId: 'other', projectId: 'other', taskKind: 'coding' });
      const duplicate = await fire(opened, trigger.id, 'source-1', '不同内容');
      expect(first.outcome).toBe('created'); expect(duplicate).toEqual(first);
      const task = opened.cp.store.mustTask(first.sessionId!);
      expect(task).toMatchObject({ employee_id: employee.id, project_id: 'prj_demo', task_kind: 'review', source_kind: 'api', trigger_id: trigger.id });
      expect(task.goal).toContain(text);
      const events = query<{ text_digest: string; outcome: string }>(opened, 'SELECT text_digest,outcome FROM inbound_events');
      expect(events).toHaveLength(1); expect(events[0]?.text_digest).toMatch(/^sha256:/);
      expect(JSON.stringify(events)).not.toContain(text);
      expect(opened.cp.getTrigger(trigger.id).trigger.runs).toHaveLength(1);
      expect(opened.cp.listSessions('inbox').tasks.find((item) => item.id === task.id)).toMatchObject({ triggerName: 'assignment', sourceKind: 'api' });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('fires one slot once and only one catch-up after downtime', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'schedule', { kind: 'schedule', cron: '* * * * *', timeZone: 'UTC' }, 'review', { goalTemplate: '定期检查', maxConcurrency: 10 });
      await enable(opened, trigger.id);
      const now = new Date('2030-01-01T00:00:00.000Z');
      await opened.scheduler.tick(now);
      const slot = new Date(opened.cp.getTrigger(trigger.id).trigger.nextRunAt!);
      await opened.scheduler.tick(slot); await opened.scheduler.tick(slot);
      expect(opened.cp.getTrigger(trigger.id).trigger.runs).toHaveLength(1);
      await opened.scheduler.tick(new Date(slot.getTime() + 4 * 60_000));
      expect(opened.cp.getTrigger(trigger.id).trigger.runs).toHaveLength(2);
      expect(opened.cp.getTrigger(trigger.id).trigger.nextRunAt).toBe('2030-01-01T00:06:00.000Z');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('records daily and concurrent limits and the kill switch without creating a session', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const daily = (await createRule(opened, employee.id, 'daily-limit', undefined, 'review', { dailyLimit: 1, maxConcurrency: 10 })).trigger;
      await enable(opened, daily.id);
      expect((await fire(opened, daily.id, 'a')).outcome).toBe('created');
      expect((await fire(opened, daily.id, 'b')).outcome).toBe('skipped_limit');
      const concurrent = (await createRule(opened, employee.id, 'concurrency', undefined, 'review', { dailyLimit: 10, maxConcurrency: 1 })).trigger;
      await enable(opened, concurrent.id);
      expect((await fire(opened, concurrent.id, 'a')).outcome).toBe('created');
      expect((await fire(opened, concurrent.id, 'b')).outcome).toBe('skipped_concurrency');
      expect(opened.cp.getTrigger(concurrent.id).trigger.events?.some((event) => event.type === 'trigger.limit')).toBe(true);
      await opened.cp.setKillSwitch(true, 'kill');
      expect(await fire(opened, concurrent.id, 'c')).toEqual({ outcome: 'skipped_killswitch' });
      expect(opened.cp.getTrigger(concurrent.id).trigger.runs?.map((run) => run.outcome)).toContain('skipped_killswitch');
      expect(opened.cp.audit().items.filter((item) => item.action === 'trigger.limit')).toHaveLength(2);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('creates a trial without publishing and requires renewed coding approval after edits', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'coding', undefined, 'coding');
      const trial = await opened.cp.setTriggerState(trigger.id, { event: 'start_trial', expectedVersion: trigger.version, sample: { text: '试运行', refs: {} } }, 'trial');
      const result = 'trial' in trial.body ? trial.body.trial : undefined;
      expect(result?.outcome).toBe('created');
      const view = opened.cp.getSession(result!.sessionId!);
      expect(view.session.trial).toBe(true);
      expect(view.plan?.delivery).toBe('diff'); expect(view.task.state).toBe('review'); expect(view.mr).toBeNull();
      await expect(opened.cp.replayPublish(view.task.id, 'trial-publish')).rejects.toThrow();
      const reconcile = Reflect.get(opened.cp, 'reconcilePublish') as (task: unknown, plan: unknown, evidence: unknown) => Promise<unknown>;
      await expect(reconcile.call(opened.cp, opened.cp.store.mustTask(view.task.id),
        opened.cp.store.mustPlan(opened.cp.store.mustTask(view.task.id).plan_version_id!), opened.cp.store.latestEvidence(view.task.id))).rejects.toThrow('试运行');
      const current = opened.cp.getTrigger(trigger.id).trigger;
      await expect(opened.cp.setTriggerState(trigger.id, { event: 'enable', expectedVersion: current.version }, 'enable-no-ack')).rejects.toThrow();
      const enabled = await opened.cp.setTriggerState(trigger.id, { event: 'enable', expectedVersion: current.version, acknowledgeCodingAutonomy: true }, 'enable-with-ack');
      const updated = await opened.cp.updateTrigger(trigger.id, { expectedVersion: enabled.body.trigger.version, goalTemplate: '新目标 {{text}}' }, 'update-coding');
      expect(updated.body.trigger).toMatchObject({ state: 'paused', stateReason: 'needs_reconfirm' });
      await expect(opened.cp.setTriggerState(trigger.id, { event: 'resume', expectedVersion: updated.body.trigger.version }, 'resume-no-ack')).rejects.toThrow();
      const resumed = await opened.cp.setTriggerState(trigger.id, { event: 'resume', expectedVersion: updated.body.trigger.version, acknowledgeCodingAutonomy: true }, 'resume-ack');
      expect(resumed.body.trigger.state).toBe('enabled');
      expect(opened.cp.audit().items.filter((item) => item.action === 'trigger.coding_enable_ack')).toHaveLength(2);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('records a skipped trial when its rule has already reached its daily limit', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'trial-limit', undefined, 'review', { dailyLimit: 1 });
      const now = new Date().toISOString();
      const envelope = InboundEnvelope.parse({ source: 'api', dedupeKey: 'synthetic:prior-run', occurredAt: now,
        actor: { kind: 'api_client', externalId: 'synthetic' }, text: 'prior', refs: {} });
      opened.cp.store.atomic(() => {
        const inbound = opened.cp.store.automation.insertInbound(envelope, trigger.id, now);
        opened.cp.store.automation.setInboundOutcome(inbound.id, 'created', null);
        opened.cp.store.automation.insertRun({ triggerId: trigger.id, inboundId: inbound.id, outcome: 'created', at: now });
      });
      const result = await opened.cp.setTriggerState(trigger.id, { event: 'start_trial', expectedVersion: trigger.version }, 'trial-at-limit');
      expect(result.body.trial).toEqual({ outcome: 'skipped_limit' });
      expect(result.body.trigger.state).toBe('draft');
      expect(opened.cp.getTrigger(trigger.id).trigger.runs?.[0]).toMatchObject({ outcome: 'skipped_limit', trial: 1 });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('revokes existing session authority when its rule is disabled', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'disable-fence', undefined, 'coding', { goalTemplate: '【依赖】{{text}}' });
      await enable(opened, trigger.id, true);
      const created = await fire(opened, trigger.id, 'gate');
      const waiting = opened.cp.getSession(created.sessionId!);
      const gate = waiting.session.gates.find((item) => item.state === 'pending')!;
      expect(waiting.task.waitReason).toBe('gate');
      const epoch = opened.cp.store.mustTask(waiting.task.id).lease_epoch;
      const current = opened.cp.getTrigger(trigger.id).trigger;
      await opened.cp.setTriggerState(trigger.id, { event: 'disable', expectedVersion: current.version }, 'disable-rule');
      expect(opened.cp.store.mustTask(waiting.task.id).lease_epoch).toBeGreaterThan(epoch);
      const after = opened.cp.getSession(waiting.task.id);
      expect(after.session.gates.find((item) => item.id === gate.id)?.state).toBe('superseded');
      expect(after.allowedActions).not.toContain('decide_gate');
      await expect(opened.cp.decideGate(waiting.task.id, gate.id, { expectedVersion: after.task.version, decision: 'approve' }, 'disabled-approval')).rejects.toThrow();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('honors a tightened first-coding-trigger policy for new and already-enabled rules', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const enabled = (await createRule(opened, employee.id, 'policy-enabled', undefined, 'coding')).trigger;
      const draft = (await createRule(opened, employee.id, 'policy-draft', undefined, 'coding')).trigger;
      await enable(opened, enabled.id, true);
      const policy = opened.cp.getGatePolicy();
      policy.rules.find((rule) => rule.id === 'first_coding_trigger')!.level = 'forbid';
      await opened.cp.updateGatePolicy(policy, 'forbid-automatic-coding');
      const paused = opened.cp.getTrigger(enabled.id).trigger;
      expect(paused).toMatchObject({ state: 'paused', stateReason: 'policy_forbidden' });
      expect((await fire(opened, enabled.id, 'blocked')).outcome).toBe('skipped_disabled');
      await expect(opened.cp.setTriggerState(enabled.id, { event: 'resume', expectedVersion: paused.version, acknowledgeCodingAutonomy: true }, 'resume-forbidden')).rejects.toThrow('闸门策略禁止');
      await expect(opened.cp.setTriggerState(draft.id, { event: 'enable', expectedVersion: draft.version, acknowledgeCodingAutonomy: true }, 'enable-forbidden')).rejects.toThrow('闸门策略禁止');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('auto-pauses after three failed trigger sessions', async () => {
    class FailingRuntime implements AgentRuntime {
      readonly id = 'fake' as const;
      async run(_ctx: AttemptContext): Promise<RuntimeResult> { throw new Error('synthetic failure'); }
    }
    const opened = tempServer({ runtime: new FailingRuntime() });
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'failures');
      await enable(opened, trigger.id);
      for (let i = 0; i < 3; i++) expect((await fire(opened, trigger.id, `failure-${i}`)).outcome).toBe('created');
      const rule = opened.cp.getTrigger(trigger.id).trigger;
      expect(rule).toMatchObject({ state: 'auto_paused', stateReason: 'consecutive_failures', consecutiveFailures: 3 });
      expect(rule.events?.some((event) => event.type === 'trigger.auto_paused')).toBe(true);
      expect(opened.cp.audit().items.some((item) => item.action === 'trigger.auto_pause')).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('resets consecutive failures when a later session is accepted', async () => {
    class OnceFailingRuntime implements AgentRuntime {
      readonly id = 'fake' as const;
      private failed = false;
      private readonly fake = new FakeRuntime();
      async run(ctx: AttemptContext): Promise<RuntimeResult> {
        if (!this.failed) { this.failed = true; throw new Error('synthetic failure'); }
        return this.fake.run(ctx);
      }
    }
    const opened = tempServer({ runtime: new OnceFailingRuntime() });
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'reset-failures');
      await enable(opened, trigger.id);
      await fire(opened, trigger.id, 'first');
      expect(opened.cp.getTrigger(trigger.id).trigger.consecutiveFailures).toBe(1);
      const second = await fire(opened, trigger.id, 'second');
      const review = opened.cp.getSession(second.sessionId!);
      expect(review.task.state).toBe('review');
      await opened.cp.decide(review.task.id, review.task.deliveryVersion, { expectedVersion: review.task.version, decision: 'accept', ...fixtureConfirmation(review.evidence) }, 'accept-reset');
      expect(opened.cp.getTrigger(trigger.id).trigger.consecutiveFailures).toBe(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('restricts API tokens to their trigger and never persists their plaintext', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const a = await createRule(opened, employee.id, 'token-a');
      const b = await createRule(opened, employee.id, 'token-b');
      await enable(opened, a.trigger.id); await enable(opened, b.trigger.id);
      const body = { externalId: 'one', text: 'hello' };
      const path = `/api/v1/inbound/${a.trigger.id}`;
      expect((await opened.app.inject({ method: 'POST', url: path, payload: body })).statusCode).toBe(401);
      expect((await opened.app.inject({ method: 'POST', url: path, headers: { authorization: 'Bearer incorrect' }, payload: body })).statusCode).toBe(401);
      expect((await opened.app.inject({ method: 'POST', url: path, headers: { authorization: 'Bearer dev-session' }, payload: body })).statusCode).toBe(401);
      expect((await opened.app.inject({ method: 'POST', url: `/api/v1/inbound/${b.trigger.id}`, headers: { authorization: `Bearer ${a.apiToken}` }, payload: body })).statusCode).toBe(401);
      expect((await opened.app.inject({ method: 'GET', url: '/api/sessions?view=inbox', headers: { authorization: `Bearer ${a.apiToken}` } })).statusCode).toBe(401);
      const response = await opened.app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${a.apiToken}` }, payload: body });
      expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({ outcome: 'created' });
      const rows = query<{ api_token_hash: string }>(opened, 'SELECT api_token_hash FROM triggers WHERE id = ?', a.trigger.id);
      expect(rows[0]?.api_token_hash).toMatch(/^sha256:/); expect(rows[0]?.api_token_hash).not.toContain(a.apiToken!);
      const cached = query<{ response_json: string }>(opened, 'SELECT response_json FROM idempotency_keys WHERE key = ?', 'create-token-a');
      expect(cached[0]?.response_json).not.toContain(a.apiToken!);
      const retry = await opened.cp.createTrigger(buildRule(employee.id, 'token-a'), 'create-token-a');
      expect(retry.body.apiToken).toBeUndefined();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('appends a matching target as data without creating a second session', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'append');
      await enable(opened, trigger.id);
      const first = await fire(opened, trigger.id, 'a', '首次', { targetRef: 'issue#9' });
      const second = await fire(opened, trigger.id, 'b', '额外信息', { targetRef: 'issue#9' });
      expect(second).toMatchObject({ outcome: 'appended', sessionId: first.sessionId });
      expect(opened.cp.store.inputs(first.sessionId!).some((input) => input.kind === 'note' && input.text === '额外信息')).toBe(true);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('closes GitLab by default, authenticates and deduplicates a synthetic issue event', async () => {
    const original = process.env.STARMATE_GITLAB_WEBHOOK_SECRET;
    process.env.STARMATE_GITLAB_WEBHOOK_SECRET = 'synthetic-hook-secret';
    const opened = tempServer({ view: { gitlab: { baseUrl: '', tokenPresent: false, projectId: '42', httpRemoteConfigured: false } } });
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'issue', { kind: 'gitlab_event', event: 'issue_labeled', label: 'starmate' });
      await enable(opened, trigger.id);
      const payload = { project: { id: 42 }, user: { username: 'synthetic' }, object_attributes: { iid: 8, title: 'Issue 标题', description: '合成内容' },
        changes: { labels: { previous: [], current: [{ title: 'starmate' }] } } };
      const headers = { 'x-gitlab-token': 'synthetic-hook-secret', 'x-gitlab-event': 'Issue Hook', 'x-gitlab-event-uuid': 'uuid-1' };
      expect((await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers, payload })).statusCode).toBe(404);
      opened.cp.store.setSetting('inbound.gitlab.enabled', true);
      expect((await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers: { ...headers, 'x-gitlab-token': 'bad' }, payload })).statusCode).toBe(401);
      expect((await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers: { 'x-gitlab-token': 'synthetic-hook-secret', 'x-gitlab-event': 'Issue Hook' }, payload })).statusCode).toBe(400);
      const first = await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers, payload });
      const again = await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers, payload });
      expect(first.statusCode).toBe(200); expect(first.json().results[0].outcome).toBe('created');
      expect(again.json().results[0]).toEqual(first.json().results[0]);
      expect(opened.cp.getTrigger(trigger.id).trigger.runs).toHaveLength(1);
      const unchanged = { ...payload, changes: { labels: { previous: [{ title: 'starmate' }], current: [{ title: 'starmate' }] } } };
      expect((await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers: { ...headers, 'x-gitlab-event-uuid': 'uuid-2' }, payload: unchanged })).json().outcome).toBe('ignored');
    } finally {
      await opened.release(); removeTestDir(opened.dir);
      if (original === undefined) delete process.env.STARMATE_GITLAB_WEBHOOK_SECRET; else process.env.STARMATE_GITLAB_WEBHOOK_SECRET = original;
    }
  });

  it('ignores unlisted GitLab authors and reworks a review session on its task branch', async () => {
    const original = process.env.STARMATE_GITLAB_WEBHOOK_SECRET;
    process.env.STARMATE_GITLAB_WEBHOOK_SECRET = 'synthetic-hook-secret';
    const opened = tempServer({ view: { gitlab: { baseUrl: '', tokenPresent: false, projectId: '42', httpRemoteConfigured: false } } });
    try {
      const employee = await hire(opened.cp);
      const { trigger } = await createRule(opened, employee.id, 'mr-comment', { kind: 'gitlab_event', event: 'mr_comment' });
      await enable(opened, trigger.id);
      opened.cp.store.setSetting('inbound.gitlab.enabled', true);
      opened.cp.store.setSetting('inbound.gitlab.allowedUsers', ['trusted']);
      const created = await opened.cp.createSession({ requestId: 'web-review', goal: '修复合成问题', runnerPref: 'auto', employeeId: employee.id, projectId: 'prj_demo', taskKind: 'coding' }, 'web-review');
      const session = opened.cp.getSession(created.body.task.id);
      expect(session.task.state).toBe('review');
      const payload = { project: { id: 42 }, user: { username: 'stranger' }, object_attributes: { noteable_type: 'MergeRequest', note: '@starmate 请修正' },
        merge_request: { iid: 5, source_branch: session.task.branch } };
      const headers = { 'x-gitlab-token': 'synthetic-hook-secret', 'x-gitlab-event': 'Note Hook', 'x-gitlab-event-uuid': 'note-1' };
      expect((await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers, payload })).json().outcome).toBe('ignored');
      const allowed = { ...payload, user: { username: 'trusted' } };
      const first = await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers, payload: allowed });
      expect(first.json().results[0]).toMatchObject({ outcome: 'reworked', sessionId: session.task.id });
      expect(opened.cp.getSession(session.task.id).task.deliveryVersion).toBe(2);
      const duplicate = await opened.app.inject({ method: 'POST', url: '/hooks/gitlab', headers, payload: allowed });
      expect(duplicate.json().results[0].outcome).toBe('reworked');
      expect(opened.cp.getSession(session.task.id).task.deliveryVersion).toBe(2);
    } finally {
      await opened.release(); removeTestDir(opened.dir);
      if (original === undefined) delete process.env.STARMATE_GITLAB_WEBHOOK_SECRET; else process.env.STARMATE_GITLAB_WEBHOOK_SECRET = original;
    }
  });

  it('assumes only recommended options and blocks coding until explicit assumption confirmation', async () => {
    const opened = tempServer({ questionTimeoutMs: 1 });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createSession({ requestId: 'assume', goal: '【需要澄清】分析并修改', taskKind: 'coding', employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto' }, 'assume');
      expect(opened.cp.getSession(created.body.task.id).questions[0]?.id).toBe('q_scope');
      const now = new Date(Date.now() + 60_000);
      await opened.scheduler.tick(now);
      const paused = opened.cp.getSession(created.body.task.id);
      expect(paused.task).toMatchObject({ state: 'waiting', waitReason: 'question' });
      expect(paused.questions[0]?.id).toBe('q_confirm_assumptions');
      expect(opened.cp.store.mustTask(paused.task.id)).toMatchObject({ workspace_path: null, read_only_reason: 'question_timeout' });
      const auth = AuthorizationSnapshot.parse(paused.session.plan?.authorization);
      expect(auth.degraded).toBe('question_timeout'); expect(auth.capabilities).not.toContain('edit_code'); expect(auth.commands).toEqual([]);
      expect(query<{ question_id: string; assumed: number }>(opened, 'SELECT question_id,assumed FROM task_answers WHERE task_id = ?', paused.task.id)).toEqual([{ question_id: 'q_scope', assumed: 1 }]);
      await opened.scheduler.tick(new Date(now.getTime() + 2 * 60 * 60_000));
      await opened.scheduler.tick(new Date(now.getTime() + 2 * 60 * 60_000 + 10_000));
      expect(opened.cp.getSession(paused.task.id).questions[0]?.id).toBe('q_confirm_assumptions');
      expect(opened.cp.store.eventsAfter(paused.task.id, 0).filter((event) => event.type === 'question.reminder')).toHaveLength(1);
      expect(query(opened, 'SELECT id FROM task_answers WHERE task_id = ?', paused.task.id)).toHaveLength(1);
      const clarified = await opened.cp.answer(paused.task.id, { expectedVersion: paused.task.version,
        answers: [{ questionId: 'q_confirm_assumptions', text: 'confirm' }] }, 'clarify-assumptions');
      expect(opened.cp.store.mustTask(paused.task.id)).toMatchObject({ workspace_path: null, read_only_reason: 'question_timeout' });
      expect(clarified.body.task.waitReason).toBe('question');
      const confirmed = await opened.cp.answer(paused.task.id, { expectedVersion: clarified.body.task.version, answers: [{ questionId: 'q_confirm_assumptions', optionId: 'confirm' }] }, 'confirm-assumptions');
      expect(confirmed.body.task.state).toBe('review');
      expect(opened.cp.store.mustTask(paused.task.id).read_only_reason).toBeNull();
      expect(opened.cp.getSession(paused.task.id).session.plan?.authorization?.capabilities).toContain('edit_code');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('never dispatches parallel children while coding assumptions are unconfirmed', async () => {
    const opened = tempServer({ questionTimeoutMs: 1 });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createSession({ requestId: 'parallel-assumptions',
        goal: '【需要澄清】【并行】补充范围后再编码', taskKind: 'coding', employeeId: employee.id,
        projectId: 'prj_demo', runnerPref: 'auto' }, 'parallel-assumptions');
      const id = created.body.task.id;
      await opened.scheduler.tick(new Date(Date.now() + 60_000));
      const waiting = opened.cp.getSession(id);
      expect(waiting.questions[0]?.id).toBe('q_confirm_assumptions');
      expect(opened.cp.store.children(id)).toHaveLength(0);
      expect(opened.cp.store.mustTask(id).workspace_path).toBeNull();
      expect(waiting.session.plan?.authorization?.capabilities).not.toContain('edit_code');
      const confirmed = await opened.cp.answer(id, { expectedVersion: waiting.task.version,
        answers: [{ questionId: 'q_confirm_assumptions', optionId: 'confirm' }] }, 'confirm-parallel');
      expect(confirmed.body.task.state).toBe('review');
      expect(opened.cp.getSession(id).session.children.map((child) => child.state)).toEqual(['done', 'done']);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('continues a read-only review after a timeout without demanding write confirmation', async () => {
    const opened = tempServer({ questionTimeoutMs: 1 });
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createSession({ requestId: 'review-assume', goal: '【需要澄清】只读审查',
        taskKind: 'review', employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto' }, 'review-assume');
      await opened.scheduler.tick(new Date(Date.now() + 60_000));
      const view = opened.cp.getSession(created.body.task.id);
      expect(view.task.state).toBe('review');
      expect(view.plan?.delivery).toBe('report');
      expect(view.session.plan?.authorization).toMatchObject({ degraded: 'question_timeout', taskKind: 'review' });
      expect(view.session.plan?.authorization?.capabilities).not.toContain('edit_code');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});

describe('outbox worker', () => {
  async function setup(opened: Opened) {
    const employee = await hire(opened.cp);
    const { trigger } = await createRule(opened, employee.id, 'outbox', { kind: 'gitlab_event', event: 'mr_comment' });
    await enable(opened, trigger.id);
    const event = InboundEnvelope.parse({ source: 'gitlab_event', dedupeKey: 'synthetic:outbox', occurredAt: new Date().toISOString(),
      actor: { kind: 'gitlab_user', externalId: 'synthetic' }, text: '只读检查', refs: { event: 'mr_comment', targetRef: 'mr!1' }, triggerId: trigger.id });
    const result = await opened.cp.ingestEnvelope(event, trigger.id);
    return result.sessionId!;
  }
  const row = (opened: Opened, sessionId: string) => query<{ state: string; attempts: number; next_attempt_at: string | null; last_error: string | null }>(
    opened, "SELECT state,attempts,next_attempt_at,last_error FROM outbox WHERE session_id = ? AND kind = 'session.created'", sessionId)[0]!;

  it('backs off retryable sends and eventually acknowledges them', async () => {
    const opened = tempServer();
    try {
      const sessionId = await setup(opened); let calls = 0;
      const channel: OutboxChannel = { name: 'gitlab_note', async send(item) {
        if (item.kind === 'session.created' && ++calls === 1) throw new OutboxRetryableError('synthetic');
        return { externalRef: 'fake-ref' };
      }, async reconcile() { return 'missing'; } };
      const worker = new OutboxWorker(opened.cp.store.automation, [channel]);
      const now = new Date(Date.now() + 1000);
      await worker.tick(now);
      expect(row(opened, sessionId)).toMatchObject({ state: 'failed_retryable', attempts: 1 });
      const due = new Date(row(opened, sessionId).next_attempt_at!);
      await worker.tick(new Date(due.getTime() - 1)); expect(calls).toBe(1);
      await worker.tick(due); expect(row(opened, sessionId)).toMatchObject({ state: 'sent', attempts: 2 });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
  it('reconciles an unknown outcome before any retry', async () => {
    const opened = tempServer();
    try {
      const sessionId = await setup(opened); let calls = 0; let reconciles = 0;
      const channel: OutboxChannel = { name: 'gitlab_note', async send(item) {
        if (item.kind === 'session.created') { calls++; throw new OutboxUnknownError('synthetic'); }
        return { externalRef: 'other' };
      }, async reconcile() { reconciles++; return 'sent'; } };
      const worker = new OutboxWorker(opened.cp.store.automation, [channel]); const now = new Date(Date.now() + 1000);
      await worker.tick(now); expect(row(opened, sessionId).state).toBe('unknown');
      await worker.tick(now); expect(row(opened, sessionId).state).toBe('sent');
      expect(calls).toBe(1); expect(reconciles).toBe(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
  it('reschedules a reconciled missing send instead of blindly duplicating it', async () => {
    const opened = tempServer();
    try {
      const sessionId = await setup(opened); let sends = 0;
      const channel: OutboxChannel = { name: 'gitlab_note', async send(item) {
        if (item.kind === 'session.created' && ++sends === 1) throw new OutboxUnknownError('unknown');
        return { externalRef: 'fake-ref' };
      }, async reconcile() { return 'missing'; } };
      const worker = new OutboxWorker(opened.cp.store.automation, [channel]); const now = new Date(Date.now() + 1000);
      await worker.tick(now); expect(row(opened, sessionId).state).toBe('unknown');
      await worker.tick(now); expect(row(opened, sessionId).state).toBe('failed_retryable'); expect(sends).toBe(1);
      await worker.tick(new Date(row(opened, sessionId).next_attempt_at!));
      expect(row(opened, sessionId)).toMatchObject({ state: 'sent', attempts: 2 }); expect(sends).toBe(2);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
  it('ends retries at the maximum and fails disconnected channels safely', async () => {
    const opened = tempServer();
    try {
      const sessionId = await setup(opened);
      const channel: OutboxChannel = { name: 'gitlab_note', async send() { throw new OutboxRetryableError('synthetic'); }, async reconcile() { return 'missing'; } };
      const worker = new OutboxWorker(opened.cp.store.automation, [channel]); const now = Date.now() + 1000;
      for (let i = 0; i < OUTBOX_MAX_ATTEMPTS; i++) await worker.tick(new Date(now + i * 24 * 60 * 60_000));
      expect(row(opened, sessionId)).toMatchObject({ state: 'failed_final', attempts: OUTBOX_MAX_ATTEMPTS });
    } finally { await opened.release(); removeTestDir(opened.dir); }
    const disconnected = tempServer();
    try {
      const sessionId = await setup(disconnected);
      await new OutboxWorker(disconnected.cp.store.automation).tick(new Date(Date.now() + 1000));
      expect(row(disconnected, sessionId)).toMatchObject({ state: 'failed_final', last_error: 'channel_not_connected' });
    } finally { await disconnected.release(); removeTestDir(disconnected.dir); }
  });
});
