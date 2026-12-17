import { randomUUID } from 'node:crypto';
import {
  ErrorCodes, ExplorationState, ExplorationView, RdError, SignalLink, explorationBusy, requestHash,
  type CallerContext, type ExplorationCommand, type ExplorationSettings, type ExplorationReport,
} from '@starmeta-ai/contracts/rd';
import type { ReadOnlyRounds } from '../chat/discussion';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { MinuteLimit } from '../limits';
import type { P1HttpOptions } from '../p1/http';
import { assertPersonalTextSafe } from '../personal/discovery';
import { analyze } from './analyst';
import { collectSources, ExplorationFailure, snapshotSources, type Feed } from './feeds';
import { ProjectReader, projectOutcomes } from './project';

type Owner = { user: string; issuer: string; projectId: string };
export type Explorer = Owner & { active: () => boolean };
type Row = Owner & { id: string; data: string; scope: string; version: number; failures: number; probe: number };
type Job = { id: string; owner: Owner; state: ExplorationState; scope: string; failures: number; probe: number };
const key = ({ user,issuer,projectId }: Owner) => requestHash([projectId,issuer,user]);
const denied = (): never => { throw new RdError(ErrorCodes.forbidden,'请核对项目负责人、员工和仓库的授权。'); };
const conflict = (): never => { throw new RdError(ErrorCodes.version_conflict,'探索记录有变化，请刷新后再试。'); };
const iso = (ms: number) => new Date(ms).toISOString();
const checkpoint = 15 * 60_000;
const empty = (): ExplorationState => ({
  version: 0, settings: null, phase: 'idle', nextCheckAt: null, lastCheckedAt: null, issue: null, reports: [],
});

function next(cadence: ExplorationSettings['cadence'], now: number) {
  return cadence === 'once' ? null : iso(now + (cadence === 'weekly' ? 7 : 1) * 86_400_000);
}
export function previousDecisions(reports: ExplorationReport[]) {
  return reports.flatMap(report => report.ideas.flatMap(idea => idea.decision
    ? [idea.title + ' · ' + idea.decision.choice + ' · ' + idea.decision.reason] : [])).slice(0,10);
}

/** A private project mandate. No generic trigger, service identity, publication channel or write tool. */
export class ProjectExplorations {
  private readonly quota = new MinuteLimit(4);
  private readonly abort = new Map<string, AbortController>();
  private pending?: Promise<void>;
  private closing = false;
  constructor(private db: Db, private cp: ControlPlane, private rounds: ReadOnlyRounds, private home: string,
    private feeds: Map<string, Feed[]>, private access?: P1HttpOptions['access'], private snapshotFile?: string) {
    db.exec('CREATE TABLE IF NOT EXISTS project_explorations (' +
      'id TEXT PRIMARY KEY, projectId TEXT NOT NULL, issuer TEXT NOT NULL, user TEXT NOT NULL, scope TEXT NOT NULL,' +
      'data TEXT NOT NULL, version INTEGER NOT NULL, failures INTEGER NOT NULL, probe INTEGER NOT NULL, due INTEGER);' +
      'CREATE INDEX IF NOT EXISTS project_exploration_due ON project_explorations(due) WHERE due IS NOT NULL');
    // A crash must not replay a billable in-flight inference.
    for (const row of db.all<Row>('SELECT * FROM project_explorations WHERE due=-1')) {
      const job = this.unpack(row);
      job.state.phase = 'paused';
      job.state.issue = '上次检查因服务重启中断，请手动复查。';
      job.state.nextCheckAt = null;
      this.save(job);
    }
  }

  available(owner: Owner) {
    try { this.grant(owner); return this.feeds.has(owner.projectId); } catch { return false; }
  }
  private grant(owner: Owner, employeeId?: string) {
    const { issuer, user, projectId } = owner;
    if (!this.feeds.has(projectId) || !this.cp.store.getProject(projectId)) return denied();
    if (!this.access) {
      if (issuer || user !== 'local') return denied();
      return 'local';
    }
    const caller: CallerContext = { kind: 'user', subjectId: user, issuer, traceId: randomUUID() };
    this.access.require(caller, 'manage_project', { kind: 'project', projectId });
    if (employeeId) this.access.require(caller,'dispatch',{ kind:'employee', projectId, resourceId: employeeId });
    const db = this.cp.store.database;
    return db.get<{stamp:string}>("SELECT m.version || ':' || COALESCE((SELECT MAX(rowid) FROM audit_log WHERE project_id=? " +
      "AND target_type='member' AND target_id=? AND action='member.revoke'),0) AS stamp FROM p1_project_members m " +
      "WHERE project_id=? AND user_id=? AND role='owner'",projectId,user,projectId,user)?.stamp ?? denied();
  }

  private employee(projectId: string, id: string) {
    const store = this.cp.store;
    const e = store.getEmployee(id);
    if (!e || e.state !== 'ready' || !e.active_revision_id || !store.readyEmployeeProjects(id).includes(projectId) ||
      !(JSON.parse(e.skills_json) as string[]).some(s => s === 'observe' || s === 'review') || !store.employeeModels) return;
    const model = store.employeeModels.route(id).model;
    return { employee: e.name, revision: e.active_revision_id, model };
  }

  private authorization(owner: Owner, id: string) {
    const { projectId } = owner;
    const member = this.grant(owner, id);
    const store = this.cp.store;
    const actor = this.employee(projectId, id) ?? denied();
    const assignment = store.database.get('SELECT created_at,status FROM employee_projects WHERE employee_id=? AND project_id=?',id,projectId);
    const p = store.mustProject(projectId);
    return requestHash({ member, id, actor, assignment, employeeVersion: store.mustEmployee(id).version, project: p.version,
      repository: p.repo_path, branch: p.base_branch, environment: store.getSetting('environment_local'), feeds: this.feeds.get(projectId) });
  }

  private unpack(row: Row): Job {
    const { id, projectId, user, issuer, scope, failures, probe } = row;
    return { id, owner: { projectId, user, issuer }, state: ExplorationState.parse(JSON.parse(row.data)), scope, failures, probe };
  }
  private load(owner: Owner): Job {
    // Re-granting project ownership must not restore a revoked mandate or its private reports.
    const stamp = this.grant(owner);
    const id = this.access ? requestHash([key(owner),stamp]) : key(owner);
    const row = this.db.get<Row>('SELECT * FROM project_explorations WHERE id=?',id);
    return row ? this.unpack(row) : { id, owner, state: empty(), scope: '', failures: 0, probe: 0 };
  }
  private current(job: Job) {
    return this.db.get<{version:number}>('SELECT version FROM project_explorations WHERE id=?',job.id)?.version === job.state.version;
  }
  private save(job: Job) {
    const { owner, state, scope, failures, probe } = job;
    const old = state.version++;
    const due = state.phase === 'queued' ? 0 : explorationBusy(state.phase) ? -1 :
      state.nextCheckAt ? Math.min(probe, Date.parse(state.nextCheckAt)) : null;
    const data = JSON.stringify(ExplorationState.parse(state));
    const saved = old === 0
      ? this.db.run('INSERT OR IGNORE INTO project_explorations(id,projectId,issuer,user,scope,data,version,failures,probe,due) VALUES(?,?,?,?,?,?,?,?,?,?)',
        job.id,owner.projectId,owner.issuer,owner.user,scope,data,state.version,failures,probe,due)
      : this.db.run('UPDATE project_explorations SET scope=?,data=?,version=?,failures=?,probe=?,due=? WHERE id=? AND version=?',
        scope,data,state.version,failures,probe,due,job.id,old);
    if (!saved.changes) conflict();
  }

  view(viewer: Explorer): ExplorationView {
    if (!viewer.active()) return denied();
    const job = this.load(viewer);
    const projectId = viewer.projectId;
    const employees = this.cp.store.listEmployees([projectId]).flatMap(e => {
      try { return this.employee(projectId,e.id) ? [{ id:e.id, name:e.name }] : []; } catch { return []; }
    });
    const feeds = this.feeds.get(projectId)!.map(({ title, kind, url }) => SignalLink.parse({ title,kind,url }));
    const unavailable = this.cp.store.getSetting('kill_switch') === true ? '平台已紧急停用' :
      !employees.length ? '请先为项目分配已就绪、能读取代码并提交报告的员工。' : null;
    return ExplorationView.parse({ ...job.state, projectId, employees, feeds, unavailable, fromSnapshot: Boolean(this.snapshotFile) });
  }

  command(viewer: Explorer, command: ExplorationCommand): ExplorationView {
    if (!viewer.active()) return denied();
    const job = this.load(viewer);
    const {state} = job;
    if (state.version !== command.expectedVersion) return conflict();
    if (command.action === 'pause') {
      if (!state.settings) return conflict();
      state.phase = 'paused';
      state.nextCheckAt = null;
      state.issue = null;
      this.abort.get(job.id)?.abort();
    } else {
      if (explorationBusy(state.phase) || this.cp.store.getSetting('kill_switch') === true) return conflict();
      if (command.action === 'decide') {
        const idea = state.reports.find(r => r.id === command.reportId)?.ideas.find(i => i.id === command.ideaId);
        if (!idea) return conflict();
        assertPersonalTextSafe(command.reason);
        idea.decision = { choice: command.choice, reason: command.reason, at: iso(Date.now()) };
      } else {
        if (command.action === 'start') {
          assertPersonalTextSafe(command.goal);
          state.settings = { employeeId: command.employeeId, cadence: command.cadence, goal: command.goal };
        }
        if (!state.settings || command.action === 'resume' && state.phase !== 'paused') return conflict();
        job.scope = this.authorization(viewer,state.settings.employeeId);
        this.quota.take(key(viewer));
        job.failures = 0;
        state.phase = 'queued';
        state.issue = null;
        state.nextCheckAt = null;
      }
    }
    this.save(job);
    this.cp.store.audit('exploration.' + command.action, key(viewer), { employeeId: state.settings?.employeeId ?? null });
    if (state.phase === 'queued') this.tick(Date.now());
    return this.view(viewer);
  }

  tick(now: number) {
    if (this.pending || this.closing) return;
    const rows = this.db.all<Row>('SELECT * FROM project_explorations WHERE due>=0 AND due<=? ORDER BY due,rowid LIMIT 6',now);
    if (!rows.length) return;
    const run = async () => {
      for (const row of rows) {
        if (this.closing) break;
        const job = this.unpack(row);
        if (!this.current(job)) continue;
        await this.check(job,now);
      }
    };
    this.pending = run().catch(() => {
      this.cp.store.audit('exploration.interrupted','探索检查中断，请核对服务状态。',{});
    }).finally(() => { this.pending = undefined; });
  }

  async close() {
    this.closing = true;
    for (const controller of this.abort.values()) controller.abort();
    await this.pending;
  }

  private async check(job: Job, now: number) {
    const { owner, state } = job;
    const settings = state.settings;
    if (!settings) return;
    const controller = new AbortController();
    const id = job.id;
    this.abort.set(id,controller);
    const { projectId } = owner;
    const active = () => {
      try {
        return !controller.signal.aborted && this.cp.store.getSetting('kill_switch') !== true &&
          job.scope === this.authorization(owner, settings.employeeId);
      } catch { return false; }
    };
    const update = (phase: ExplorationState['phase']) => {
      if (!active()) throw Error('revoked');
      state.phase = phase;
      this.save(job);
    };
    // Keep a bounded cheap baseline poll separate from scheduled web refreshes.
    const trigger = state.phase === 'queued' ? 'user' : state.nextCheckAt && now >= Date.parse(state.nextCheckAt) ? 'schedule' : 'revision';
    try {
      if (!active()) throw Error('revoked');
      const store = this.cp.store;
      const project = store.mustProject(projectId);
      const paths = await this.cp.explorationScope(projectId,settings.employeeId,Boolean(this.access));
      if (!active()) throw Error('revoked');
      const reader = new ProjectReader(project,this.home,paths,controller.signal);
      const base = await reader.baseline();
      job.probe = now + checkpoint;
      if (trigger === 'revision' && state.reports[0]?.base === base) {
        this.db.run('UPDATE project_explorations SET probe=?,due=? WHERE id=? AND version=?',
          job.probe, Math.min(job.probe,Date.parse(state.nextCheckAt!)),id,state.version);
        return;
      }
      update('collecting');
      const feeds = this.feeds.get(projectId)!;
      const sources = this.snapshotFile
        ? await snapshotSources(this.snapshotFile,projectId,feeds,controller.signal)
        : await collectSources(feeds,controller.signal);
      if (!active()) throw Error('revoked');
      const work = projectOutcomes(store,projectId);
      const digest = requestHash({ scope:job.scope, goal:settings.goal, base, work, sources:sources.map(s => s.digest) }).slice(7);
      if (digest !== state.reports[0]?.digest) {
        const inventory = await reader.inventory(base,work);
        update('reading');
        const actor = this.employee(projectId,settings.employeeId) ?? denied();
        const report = await analyze({ settings, inventory, sources, digest, actor, branch:project.base_branch,
          feedback: previousDecisions(state.reports), triggeredBy: trigger },projectId,reader,this.rounds,active,update);
        if (!active()) throw Error('revoked');
        state.reports = [report, ...state.reports].slice(0,5);
        state.phase = 'completed';
      } else state.phase = 'unchanged';
      job.failures = 0;
      state.issue = null;
      state.lastCheckedAt = iso(now);
      state.nextCheckAt = next(settings.cadence, now);
      update(state.phase);
      store.audit('exploration.' + state.phase, digest, { employeeId: settings.employeeId });
    } catch (e) {
      if (!this.current(job)) return;
      const phase = state.phase;
      job.failures++;
      const allowed = active();
      state.phase = !allowed || job.failures >= 3 ? 'paused' : 'failed';
      state.nextCheckAt = state.phase === 'paused' ? null : next(settings.cadence,now);
      job.probe = state.nextCheckAt ? Date.parse(state.nextCheckAt) : now + checkpoint;
      state.issue = !allowed ? '授权、员工或运行环境有变化，已停止。请核对后再启用。' :
        e instanceof ExplorationFailure ? e.message :
          phase === 'reading' || phase === 'reviewing' || phase === 'checking' ? '模型未完成本轮核对，请检查模型连接。' :
            '项目检查未完成，请检查仓库、岗位、模型及读取授权。';
      if (job.failures >= 3) state.issue += ' 连续三次未完成，已暂停。';
      state.lastCheckedAt = iso(now);
      this.save(job);
    } finally { this.abort.delete(id); }
  }
}
