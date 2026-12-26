import { randomUUID } from 'node:crypto';
import {
  DiscoveryView, ErrorCodes, RdError, requestHash,
  type CallerContext, type DiscoveryCommand,
} from '@starmeta-ai/contracts/rd';
import type { ReadOnlyRounds } from '../chat/discussion';
import type { CardActor } from '../chat/task-start';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { ProjectReader } from '../exploration/project';
import { MinuteLimit } from '../limits';
import type { P1HttpOptions } from '../p1/http';
import { employeeProjectPermission } from '../p1/employee-project-permissions';
import { assertPersonalTextSafe } from '../personal/discovery';
import type { ProjectRow } from '../store';
import { runDiscovery } from './analyst';
import { galaxyReady, internalScopeStamp, internalSignals, type SignalInput } from './internal';
import { prepareMaterials, scrub, type DiscoveryProject } from './materials';
import type { publicResearch } from './public';

type Row = { id:string; actor:string; scope:string; data:string; version:number; failures:number; due:number|null };
type Target = { project:ProjectRow; readers:string[]; galaxyReady:boolean };
type Mandate = { actor:CardActor; id:string; scope:string; targets:Target[] };
type Job = Mandate & { state:DiscoveryView; failures:number };
type Outcomes = (actor:CardActor, project:string)=>SignalInput[];
const iso = (now:number) => new Date(now).toISOString();
const busy = (view:DiscoveryView) => ['queued','collecting','researching'].includes(view.phase);
const conflict = ():never => {throw new RdError(ErrorCodes.version_conflict,'探索已更新，请刷新后重试。');};
const denied = ():never => {throw new RdError(ErrorCodes.forbidden,'请核对可探索项目和当前授权。');};

/** One private mandate per principal. A change in the authorized inputs invalidates the whole cross-project report. */
export class GlobalDiscovery {
  private readonly quota = new MinuteLimit(4);
  private current?: {id:string; controller:AbortController};
  private pending?: Promise<void>;
  private closing = false;
  private outcomes?:Outcomes;

  connectOutcomes(read:Outcomes) {
    this.outcomes=read;
    return ()=>{if (this.outcomes===read) this.outcomes=undefined;};
  }

  constructor(private db:Db, private cp:ControlPlane, private rounds:Pick<ReadOnlyRounds,'run'|'simulated'>,
    private home:string, private access?:P1HttpOptions['access'], private research?:typeof publicResearch) {
    db.exec(`CREATE TABLE IF NOT EXISTS global_discovery (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL,
      version INTEGER NOT NULL, failures INTEGER NOT NULL, due INTEGER);
      CREATE INDEX IF NOT EXISTS global_discovery_due ON global_discovery(due) WHERE due IS NOT NULL;
      CREATE TABLE IF NOT EXISTS discovery_journal (
      owner TEXT NOT NULL, run TEXT NOT NULL, event TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS discovery_runs ON discovery_journal(owner,run);`);
    // A queued command may start after restart. Never replay an interrupted billable model invocation.
    db.run(`UPDATE global_discovery SET due=NULL,version=version+1,
      data=json_set(data,'$.version',version+1,'$.phase','paused','$.nextCheckAt',NULL,'$.team',json('[]'),
      '$.issue','上次探索因服务中断已暂停，请确认后恢复。') WHERE due=-1`);
  }

  private owners(actor:CardActor) {
    const store=this.cp.store;
    if (!this.access) return actor.kind==='local' ? store.listProjects() : [];
    if (actor.kind!=='user') return [];
    const caller:CallerContext={...actor,traceId:randomUUID()};
    const access=this.access;
    return store.listProjects(access.visibleProjectIds(caller)).filter(project=>
      access.allows(caller,'manage_project',{kind:'project',projectId:project.id}));
  }

  available(actor:CardActor) { return !this.rounds.simulated && this.owners(actor).length>0; }

  private mandate(actor:CardActor):Mandate {
    const store=this.cp.store;
    const stamps:unknown[]=[];
    const targets=this.owners(actor).map(project=>{
      const projectId=project.id;
      let membership='local';
      if (actor.kind==='user') {
        membership=store.database.get<{stamp:string}>(`SELECT version || ':' || COALESCE((
          SELECT MAX(rowid) FROM audit_log WHERE project_id=? AND target_type='member' AND target_id=?
          AND action='member.revoke'),0) AS stamp FROM p1_project_members
          WHERE project_id=? AND user_id=? AND role='owner'`,projectId,actor.subjectId,projectId,actor.subjectId)?.stamp ?? denied();
      }
      const readers=store.listEmployees([projectId]).filter(e=>
        e.state==='ready' && e.active_revision_id && store.readyEmployeeProjects(e.id).includes(projectId) &&
        (JSON.parse(e.skills_json) as string[]).some(s=>s==='observe'||s==='review') &&
        (actor.kind==='local'||(employeeProjectPermission(store.database,e.id,projectId).read &&
          this.access!.allows({...actor,traceId:randomUUID()},'dispatch',{kind:'employee',projectId,resourceId:e.id}))));
      const settings=JSON.parse(project.settings_json);
      const binding=store.database.get(`SELECT source,repository,remote,provider_repo_id,installation_id,request_digest
        FROM repository_connections WHERE project_id=?`,projectId);
      stamps.push([projectId,project.name,project.repo_path,project.base_branch,project.protected_paths_json,
        settings.cloudAllowed===true,settings.codeHostKind??null,settings.remoteProjectRef??null,project.gitlab_id,binding??null,
        membership,internalScopeStamp(store,projectId,actor),readers.map(e=>[e.id,e.active_revision_id,e.version])]);
      return {project,readers:readers.map(e=>e.id),galaxyReady:galaxyReady(store,projectId,actor)};
    });
    return {actor,id:requestHash(actor),targets,scope:requestHash([stamps,store.getSetting('environment_local')??null])};
  }

  private load(actor:CardActor):Job {
    const auth=this.mandate(actor);
    const row=this.db.get<Row>('SELECT * FROM global_discovery WHERE id=?',auth.id);
    if (row && auth.scope===row.scope) return {...auth,state:DiscoveryView.parse(JSON.parse(row.data)),failures:row.failures};
    if (row) this.invalidate(row);
    return {...auth,failures:0,state:{
      version:row ? row.version+(row.scope===''?0:1) : 0,phase:'idle',focus:'',cadence:'once',team:[],reports:[],
      projects:auth.targets.map(({project:p})=>({id:p.id,name:scrub(p.name,240)||'项目'})),
      issue:row ? '可探索范围已变化，请重新确认当前项目。' : null, nextCheckAt:null,lastCheckedAt:null,
    }};
  }

  private invalidate(row:Row) {
    if (this.current?.id===row.id) this.current.controller.abort();
    if (row.scope==='') return;
    this.db.tx(()=>{
      this.db.run("UPDATE global_discovery SET scope='',data='{}',due=NULL,version=version+1 WHERE id=? AND version=?",row.id,row.version);
      this.db.run('DELETE FROM discovery_journal WHERE owner=?',row.id);
    });
  }

  private save(job:Job) {
    const {id,actor,scope,state,failures}=job;
    const old=state.version++;
    const due=state.phase==='queued'?0:busy(state)?-1:state.nextCheckAt?Date.parse(state.nextCheckAt):null;
    const data=JSON.stringify(DiscoveryView.parse(state));
    const result=old===0
      ? this.db.run('INSERT OR IGNORE INTO global_discovery VALUES(?,?,?,?,?,?,?)',
        id,JSON.stringify(actor),scope,data,state.version,failures,due)
      : this.db.run('UPDATE global_discovery SET scope=?,data=?,version=?,failures=?,due=? WHERE id=? AND version=?',
        scope,data,state.version,failures,due,id,old);
    if (!result.changes) conflict();
  }

  private visibleReports(job:Job) {
    const current=new Map<string,Set<string>>();
    return job.state.reports.filter(report=>!report.signals.some(s=>{
      if (s.kind==='galaxy') return job.targets.some(t=>t.project.id===s.projectId && !t.galaxyReady);
      if (s.kind!=='retrospective'||!s.projectId||!s.ref.startsWith('目标复盘 · ')) return false;
      if (!current.has(s.projectId)) current.set(s.projectId,
        new Set(this.outcomes?.(job.actor,s.projectId).map(r=>r.ref)));
      return !current.get(s.projectId)!.has(s.ref);
    }));
  }

  private actionable(job:Job, reports:DiscoveryView['reports']) {
    const latest=job.state.reports[0];
    return latest && job.state.phase!=='paused' && !busy(job.state) && reports[0]===latest
      ? latest : undefined;
  }

  currentReport(actor:CardActor) {
    const job=this.load(actor);
    return this.actionable(job,this.visibleReports(job));
  }

  view(actor:CardActor) {
    const job=this.load(actor);
    const reports=this.visibleReports(job);
    return {...job.state,reports,actionableReportId:this.actionable(job,reports)?.id ?? null};
  }

  command(actor:CardActor,command:DiscoveryCommand) {
    const job=this.load(actor);
    const {state,id}=job;
    if (this.closing || !job.targets.length || this.rounds.simulated) return denied();
    if (state.version!==command.expectedVersion) return conflict();
    if (command.action==='pause') {
      if (state.phase==='idle') return conflict();
      if (this.current?.id===id) this.current.controller.abort();
      state.phase='paused';
      state.nextCheckAt=null;
      state.issue=null;
      state.team=[];
    } else {
      if (busy(state) || this.cp.store.getSetting('kill_switch')===true) return conflict();
      if (command.action==='decide') {
        const latest=this.actionable(job,this.visibleReports(job));
        if (!latest || latest.id!==command.reportId) return conflict();
        const idea=latest.ideas.find(i=>i.id===command.ideaId)??conflict();
        if (command.reason) assertPersonalTextSafe(command.reason);
        idea.decision={verdict:command.verdict,reason:command.reason,at:iso(Date.now())};
      } else {
        if (command.action==='start') {
          assertPersonalTextSafe(command.focus);
          state.focus=command.focus;
          state.cadence=command.cadence;
        } else if (state.phase==='idle' || (command.action==='resume')!==(state.phase==='paused')) return conflict();
        this.quota.take(id);
        job.failures=0;
        state.phase='queued';
        state.team=[];
        state.issue=null;
        state.nextCheckAt=null;
      }
    }
    this.save(job);
    this.cp.store.audit('discovery.'+command.action,id,{});
    if (state.phase==='queued') this.tick(Date.now());
    return this.view(actor);
  }

  tick(now:number) {
    if (this.pending || this.closing) return;
    const run=async()=>{
      const rows=this.db.all<Row>('SELECT * FROM global_discovery WHERE due BETWEEN 0 AND ? ORDER BY due,rowid LIMIT 6',now);
      for (const row of rows) {
        if (this.closing) return;
        if (!this.db.get('SELECT 1 FROM global_discovery WHERE id=? AND version=?',row.id,row.version)) continue;
        const job=this.load(JSON.parse(row.actor));
        if (job.scope!==row.scope || !job.targets.length) continue;
        await this.execute(job,now);
      }
    };
    this.pending=run().catch(()=>{
      this.cp.store.audit('discovery.interrupted','全局探索中断，请核对服务状态。',{});
    }).finally(()=>{this.pending=undefined;});
  }

  async close() {
    this.closing=true;
    this.current?.controller.abort();
    await this.pending;
  }

  private async collect(job:Job,signal:AbortSignal,active:()=>boolean,used:Map<string,string[]>) {
    const projects:DiscoveryProject[]=[];
    for (const {project,readers,galaxyReady:includeGalaxy} of job.targets) {
      if (!active()) return denied();
      const records=internalSignals(this.cp.store,project.id,job.actor).filter(s=>includeGalaxy||s.kind!=='galaxy');
      const outcomes=this.outcomes?.(job.actor,project.id).slice(0,3);
      if (outcomes?.length) {
        used.set(project.id,outcomes.map(r=>r.ref));
        records.unshift(...outcomes);
        records.splice(24);
      }
      let reader:ProjectReader|undefined;
      for (const employee of readers) {
        try {
          const paths=await this.cp.explorationScope(project.id,employee,!!this.access,'global');
          reader=new ProjectReader(project,this.home,paths,signal);
          break;
        } catch { signal.throwIfAborted(); }
      }
      projects.push({id:project.id,name:project.name,records,reader});
    }
    if (!active()) return denied();
    return prepareMaterials(projects,signal);
  }

  private async execute(job:Job,now:number) {
    const {state,id,scope,actor}=job;
    const controller=new AbortController();
    const {signal}=controller;
    this.current={id,controller};
    const healthChanged=()=>job.targets.some(t=>t.galaxyReady&&!galaxyReady(this.cp.store,t.project.id,actor));
    const used=new Map<string,string[]>();
    const withdrawn=()=>Array.from(used).some(([project,refs])=>{
      const current=new Set(this.outcomes?.(actor,project).map(r=>r.ref));
      return refs.some(ref=>!current.has(ref));
    });
    const active=()=>{
      try {
        return !signal.aborted && this.cp.store.getSetting('kill_switch')!==true && this.mandate(actor).scope===scope &&
          !healthChanged() && !withdrawn();
      } catch {return false;}
    };
    const runId=randomUUID();
    const trigger=state.phase==='queued'?'manual':'schedule';
    const update=()=>{if (!active()) return denied(); this.save(job);};
    try {
      state.phase='collecting';
      state.team=[];
      state.nextCheckAt=null;
      state.issue=null;
      update();
      const material=await this.collect(job,signal,active,used);
      if (!material.sources.length) throw Error('empty');
      state.phase='researching';
      update();
      this.db.run('DELETE FROM discovery_journal WHERE owner=? AND run NOT IN (SELECT value FROM json_each(?))',
        id,JSON.stringify(state.reports.slice(0,4).map(r=>r.id)));
      const report=await runDiscovery({runId,trigger,focus:state.focus,previous:this.visibleReports(job),material,
        signal,active,rounds:this.rounds,research:this.research,
        persist:event=>{this.db.run('INSERT INTO discovery_journal VALUES(?,?,?)',id,runId,JSON.stringify(event));},
        update:team=>{state.team=team; update();}});
      if (!active()) return denied();
      state.reports=[report,...state.reports].slice(0,5);
      state.phase='completed';
      job.failures=0;
    } catch (error) {
      if (!this.db.get('SELECT 1 FROM global_discovery WHERE id=? AND version=?',id,state.version)) return;
      if (this.mandate(actor).scope!==scope) {this.load(actor);return;}
      const interrupted=signal.aborted || this.cp.store.getSetting('kill_switch')===true;
      const changed=healthChanged();
      state.phase=interrupted || (!changed && ++job.failures>=3) ? 'paused' : 'failed';
      state.issue=interrupted?'探索已中断，请核对平台开关后恢复。':
        changed?'Galaxy 资料的可用性已变化，本轮已停止。请重试或等待下轮检查。':
        error instanceof Error && error.message==='empty'?'当前没有可读的项目证据，请检查仓库或项目记录。':
        '未能完成本轮研究，请核对模型、资料和团队状态。之前的报告仍可查看。';
    } finally { this.current=undefined; }
    const end=Math.max(now,Date.now());
    state.lastCheckedAt=iso(end);
    state.nextCheckAt=state.phase==='paused'||state.cadence==='once'?null:
      iso(end+(state.cadence==='weekly'?7:1)*86_400_000);
    this.save(job);
    this.cp.store.audit('discovery.'+state.phase,runId+' '+trigger,{});
  }
}
