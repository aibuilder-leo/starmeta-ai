import { FailureRetrospectiveAnalysis, GateRuleId, IntakeIssue, requestHash, TaskStates, WaitReasons } from '@starmeta-ai/contracts/rd';
import type { CardActor } from '../chat/task-start';
import type { Db } from '../db';
import { grantHash, ruleOf, type Binding } from '../intake/claims';
import { cleanGalaxyText } from '../intake/galaxy';
import { personalActorPrefix } from '../repositories/connections';
import type { Store } from '../store';

export type SignalInput = {
  kind: 'task'|'review'|'galaxy'|'delivery'|'metric'|'retrospective';
  title: string; detail: string; ref: string; at?: string;
};

// Scope is checked by the caller. Project management alone does not confer access to a colleague's intake.
function ownedBindings(db: Db, projectId: string, actor?: CardActor) {
  if (!actor) return [];
  return db.all<Binding>('SELECT * FROM intake_bindings WHERE project_id=? AND enabled=1 ORDER BY id',projectId)
    .filter(binding => {
      try {
        if (requestHash(JSON.parse(binding.owner_json)) !== requestHash(actor)) return false;
        const rule=ruleOf(binding);
        return !!rule && rule.mode!=='off' && Date.parse(rule.expiresAt)>Date.now() &&
          grantHash(db,projectId,actor,rule.employeeId)===binding.grant_hash;
      } catch { return false; }
    });
}

// A failed poll is not a revocation. Exclude stale evidence without destroying history or scheduling.
export function galaxyReady(store:Store, projectId:string, actor?:CardActor) {
  return ownedBindings(store.database,projectId,actor).every(b=>
    !b.problem && !!b.valid_until && Date.parse(b.valid_until)>Date.now() && store.getSetting('kill_switch')!==true);
}

export function internalScopeStamp(store: Store, projectId: string, actor?: CardActor) {
  const github = githubSubscription(store.database,projectId,actor);
  return requestHash([retroSince(store.database,projectId) ?? null,
    github ? [github.source,github.provider_repo_id,github.installation_id,github.request_digest,github.repository,github.enabled_since] : null,
    ownedBindings(store.database,projectId,actor).map(b=>[b.id,b.version,b.grant_hash,b.armed_at])]);
}

function titleOf(raw: string) {
  // Only project-visible labels, never descriptions, comments, chat, logs or review URLs.
  return cleanGalaxyText(raw,1024)
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+|\S+@\S+|\b1[3-9]\d{9}\b/gi,'[已隐去]')
    .replace(/(?:密钥|密码|口令|凭证|令牌|cookie)\s*[:：=]\s*\S+|[a-zA-Z\d_=-]{32,}/gi,'[已隐去]')
    .replace(/\s+/g,' ').slice(0,120);
}
function timestamp(value: string) {
  const n = Date.parse(value);
  return Number.isFinite(n) ? new Date(n).toISOString() : undefined;
}
function taskNumber(n: string | null) {
  return n && /^[A-Z]{1,5}-\d{1,19}$/.test(n) ? n : null;
}

function galaxy(db: Db, projectId: string, actor?: CardActor): SignalInput[] {
  const result: SignalInput[] = [];
  for (const b of ownedBindings(db,projectId,actor)) {
    const issues = db.all<{ issue:string; round:number; title:string; requirement:string; status:string; priority:string;
      at:string; number:string|null; changed:number|null }>(`
      SELECT i.issue,i.round,json_extract(i.detail_json,'$.title') AS title,
        json_extract(i.detail_json,'$.requirement') AS requirement,json_extract(i.detail_json,'$.status') AS status,
        json_extract(i.detail_json,'$.priority') AS priority,json_extract(i.detail_json,'$.updatedAt') AS at,
        t.public_number AS number,i.digest<>c.digest AS changed
      FROM intake_items i LEFT JOIN intake_claims c USING(binding,issue,round)
      LEFT JOIN tasks t ON t.id=c.task_id AND t.project_id=? AND t.trial=0 AND t.deleted_at IS NULL
      WHERE i.binding=? AND i.captured_at=? AND json_valid(i.detail_json)
      ORDER BY status='reopened' DESC,status='new' DESC,i.round DESC,at DESC,i.issue LIMIT 8`, projectId,b.id,b.captured_at);
    for (const item of issues) {
      if (!/^[1-9]\d{0,18}$/.test(item.issue) || typeof item.title !== 'string' || !Number.isSafeInteger(item.round) || item.round<1) continue;
      const ref = 'Galaxy #' + item.issue;
      const status = IntakeIssue.shape.status.safeParse(item.status).data ?? 'unknown';
      const requirement = /^[1-9]\d{0,18}$/.test(item.requirement) ? '需求 #' + item.requirement : '';
      const number = taskNumber(item.number);
      result.push({ kind:'galaxy', ref, title: titleOf(item.title) || ref, at: timestamp(item.at),
        detail: [requirement, /^P\d$/.test(item.priority) && item.priority, '问题状态 ' + status,
          item.round>1 ? '曾重开，当前第 ' + item.round + ' 轮' : '第 1 轮',
          number && '本轮接单 ' + number, number && item.changed && '接单后卡片内容有变化'].filter(Boolean).join('，') });
    }
  }
  return result.slice(0,8);
}

const root = 't.project_id=? AND t.parent_task_id IS NULL AND t.trial=0 AND t.deleted_at IS NULL';
function hasTable(db: Db, name: string) {
  return !!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name);
}

// Repository subscriptions are shared project settings. A personal checkout is never a subscription.
// Connection registration creates a new project. A resubscription starts a fresh enabled_since window.
function githubSubscription(db:Db, projectId:string, actor?:CardActor) {
  if (!actor || !hasTable(db,'github_source_subscriptions')) return;
  if (actor.kind==='user') {
    if (!hasTable(db,'p1_project_members') || !db.get(`
      SELECT 1 FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id
      WHERE m.project_id=? AND m.user_id=? AND u.issuer=? AND m.role='owner'`,projectId,actor.subjectId,actor.issuer)) return;
  } else if (hasTable(db,'p1_project_members')) return;
  return db.get<{source:string; provider_repo_id:string; installation_id:number|null; request_digest:string;
    repository:string; enabled_since:string; last_check_failed:number}>(`
    SELECT c.source,c.provider_repo_id,c.installation_id,c.request_digest,c.repository,s.enabled_since,s.last_check_failed
    FROM github_source_subscriptions s JOIN repository_connections c USING(project_id)
    JOIN projects p ON p.id=s.project_id
    WHERE s.project_id=? AND s.enabled=1 AND julianday(s.enabled_since)<=julianday('now')
      AND instr(c.actor,?)<>1 AND c.provider_repo_id IS NOT NULL
      AND (c.source='github-token' OR (c.source='github-app' AND c.installation_id>0))
      AND c.remote=p.display_http_url||'.git' AND json_valid(p.settings_json)
      AND json_extract(p.settings_json,'$.codeHostKind')='github'
      AND lower(json_extract(p.settings_json,'$.remoteProjectRef'))=lower(c.repository)`,projectId,personalActorPrefix);
}

function githubEvents(db:Db, projectId:string, actor?:CardActor):SignalInput[] {
  const subscription = githubSubscription(db,projectId,actor);
  if (!subscription) return [];
  const signals:SignalInput[] = [];
  for (const kind of ['issue','pull_request']) {
    const events = db.all<{number:number; title:string; received_at:string}>(`
      SELECT number,title,received_at FROM github_source_events
      WHERE project_id=? AND kind=? AND julianday(received_at) BETWEEN julianday(?) AND julianday('now')
      ORDER BY received_at DESC,number DESC LIMIT 2`,projectId,kind,subscription.enabled_since);
    for (const event of events) {
      if (!Number.isSafeInteger(event.number) || event.number<1) continue;
      const ref = (kind==='issue' ? 'GitHub Issue #' : 'GitHub PR #') + event.number;
      signals.push({kind:kind==='issue'?'task':'review',ref,at:timestamp(event.received_at),
        title:titleOf(event.title).replace(/@[\w-]+(?:\/[\w-]+)?/g,'[已隐去]').slice(0,140)||ref,
        detail:'项目订阅收到的新建事件，仅记录接收时的标题，当前状态未核实。' +
          (subscription.last_check_failed ? '最近一次轮询失败。' : '')});
    }
  }
  return signals;
}

interface Work {
  number:string; title:string; state:string; wait:string|null; at:string; gate:string|null;
  failureCategories:string|null;
  runs:number; failed:number; retries:number; rejects:number; first:string|null; accepted:number; falsePass:number;
}
// Operational counters are useful even when the project has opted out of model-written retrospectives.
// Do not export per-run logs, reviewer identities, private reasons or generated retrospective text.
function executionHistory(db:Db, projectId:string, number:string, at:string):SignalInput[] {
  const enterprise=!!db.get("SELECT 1 FROM pragma_table_info('audit_log') WHERE name='actor_kind'");
  const retro=db.get<{n:number}>("SELECT count(*) n FROM pragma_table_info('p1_retrospectives') WHERE name IN ('run_id','reason_code')")?.n===2;
  const history=db.get<{upstream:number;timeouts:number;automatic:number;human:number;disabled:number}>(`
    SELECT sum(r.status='failed' AND r.end_reason='runtime_model_upstream') AS upstream,
      sum(r.status='failed' AND r.end_reason IN ('runtime_timeout','execution_timeout')) AS timeouts,
      ${enterprise ? ['service','user'].map((kind,i)=>`sum(r.trigger='retry' AND EXISTS(
        SELECT 1 FROM audit_log a WHERE a.target_type='run' AND a.target_id=r.id AND a.action='task.retry'
        AND a.project_id=t.project_id AND a.task_id=t.id AND a.actor_kind='${kind}')) AS ${i?'human':'automatic'}`).join(','):'0 AS automatic,0 AS human'},
      ${retro ? `sum(r.status='failed' AND EXISTS(SELECT 1 FROM p1_retrospectives f WHERE f.run_id=r.id AND f.task_id=t.id
        AND f.project_id=t.project_id AND f.decision='failure' AND f.state='skipped' AND f.reason_code='disabled'))`:'0'} AS disabled
    FROM tasks t JOIN runs r ON r.task_id=t.id WHERE ${root} AND t.public_number=?`,projectId,number);
  if (!history) return [];
  const details=[history.upstream && '模型上游失败 '+history.upstream+' 次',history.timeouts && '执行超时 '+history.timeouts+' 次',
    history.automatic && '服务发起重试 '+history.automatic+' 次',history.human && '用户发起重试 '+history.human+' 次',
    history.disabled && '失败复盘因未启用跳过 '+history.disabled+' 次'].filter(Boolean);
  return details.length ? [{kind:'metric',title:number+' 在星伴的运行记录',ref:number+' · 执行与审批前历史',
    detail:details.join('，')+'。仅统计可归因的记录，不能据此推断被交付产品发生故障。',at:timestamp(at)}] : [];
}

function workSignals(db: Db, projectId: string): SignalInput[] {
  const falsePass = hasTable(db,'p1_false_pass_marks') ? `EXISTS(
    SELECT 1 FROM p1_false_pass_marks m JOIN reviews r ON r.id=m.acceptance_review_id AND r.task_id=m.task_id
    AND r.delivery_version=m.delivery_version WHERE m.project_id=t.project_id AND m.task_id=t.id AND m.active=1 AND r.decision='accept')` : '0';
  const tasks = db.all<Work>(`
    WITH recent AS (SELECT id,project_id,public_number,title,state,wait_reason,updated_at FROM tasks t
      WHERE ${root} ORDER BY updated_at DESC,id LIMIT 50)
    SELECT t.public_number AS number,t.title,t.state,t.wait_reason AS wait,t.updated_at AS at,
      (SELECT rule_id FROM gates WHERE session_id=t.id AND state='pending' ORDER BY created_at DESC LIMIT 1) AS gate,
      (SELECT COUNT(*) FROM runs WHERE task_id=t.id) AS runs,
      (SELECT COUNT(*) FROM runs WHERE task_id=t.id AND status='failed') AS failed,
      (SELECT COUNT(*) FROM runs WHERE task_id=t.id AND trigger='retry') AS retries,
      (SELECT group_concat(DISTINCT CASE
        WHEN end_reason IN ('runtime_timeout','execution_timeout') THEN '超时'
        WHEN end_reason IN ('runtime_model_upstream','runtime_missing_finish','runtime_child_exited','runtime_turn_blocked') THEN '模型调用或交付中断'
        WHEN end_reason IN ('runtime_context_exceeded','runtime_max_tokens') THEN '模型上下文或输出超限'
        WHEN end_reason IN ('runtime_model_budget','budget_exhausted') THEN '预算耗尽'
        WHEN end_reason IN ('verify','verification_failed') THEN '验证未通过'
        WHEN end_reason IN ('integration_conflict','publish_conflict') THEN '集成或发布冲突'
        WHEN end_reason IN ('authorization_revoked','fenced') THEN '授权或执行资格变化'
        WHEN end_reason='server_restart' THEN '服务重启'
        WHEN end_reason='rework' THEN '返工' END)
        FROM runs WHERE task_id=t.id AND status='failed') AS failureCategories,
      (SELECT COUNT(*) FROM reviews WHERE task_id=t.id AND decision='reject') AS rejects,
      (SELECT decision FROM reviews WHERE task_id=t.id AND decision IN ('accept','reject','partial') ORDER BY rowid LIMIT 1) AS first,
      EXISTS(SELECT 1 FROM reviews WHERE task_id=t.id AND decision='accept') AS accepted,
      ${falsePass} AS falsePass
    FROM recent t ORDER BY t.updated_at DESC,t.id`,projectId);
  if (!tasks.length) return [];
  const count = (when:(t:Work)=>unknown) => tasks.filter(when).length;
  const window = '最近更新的 ' + tasks.length + ' 个非试用主任务';
  const signals: SignalInput[] = [{ kind:'metric',ref:window,title:'工作项进度与执行异常',at:timestamp(tasks[0]!.at),
    detail:`完成 ${count(t=>t.state==='done')} 个，当前失败 ${count(t=>t.state==='failed')} 个，等待 ${count(t=>t.state==='waiting')} 个，待验收 ${count(t=>t.state==='review')} 个。曾有执行失败记录 ${count(t=>t.failed)} 个，曾重试 ${count(t=>t.retries)} 个。按任务计数，包含未结束任务。` }];
  const reviewed = count(t=>t.first);
  if (reviewed) signals.push({kind:'review',ref:window,title:'验收、退回与返工',at:timestamp(tasks[0]!.at),
    detail:`${reviewed} 个有验收决定，${count(t=>t.accepted)} 个有通过记录，其中首次通过 ${count(t=>t.first==='accept')} 个。共退回 ${tasks.reduce((n,t)=>n+t.rejects,0)} 次，涉及 ${count(t=>t.rejects)} 个任务。` +
      (falsePass !== '0' ? `当前标为误放行的任务 ${count(t=>t.falsePass)} 个。` : '') + '验收通过不代表已合并或上线。'});
  const priority = (t:Work) => t.falsePass || t.gate || t.state==='failed' || t.wait || t.rejects || t.retries || t.failed || t.state==='review';
  for (const t of tasks.filter(priority).concat(tasks.filter(t=>!priority(t))).slice(0,7)) {
    const ref = taskNumber(t.number);
    if (!ref || !TaskStates.some(s=>s===t.state)) continue;
    const gate = GateRuleId.safeParse(t.gate).data;
    const detail = ['当前状态 ' + t.state, WaitReasons.some(w=>w===t.wait) && '等待原因 ' + t.wait,
      gate && '待审批 ' + gate, t.runs && `执行 ${t.runs} 次，其中失败 ${t.failed} 次，重试 ${t.retries} 次`,
      t.failureCategories && '记录的失败类别含' + t.failureCategories.replaceAll(',','、'),
      t.rejects && '退回 ' + t.rejects + ' 次', t.accepted && '有验收通过记录', t.falsePass && '有有效的误放行标记'];
    signals.push({kind:'task', ref, title:titleOf(t.title)||ref,detail:detail.filter(Boolean).join('，'),at:timestamp(t.at)});
    if (t.failed || t.retries) signals.push(...executionHistory(db,projectId,ref,t.at));
  }
  return signals;
}

function deliveries(db: Db, projectId: string): SignalInput[] {
  // changeRequestStateOf and computeMetrics can create missing tables. Discovery must also work on read-only snapshots.
  const tracked = hasTable(db,'change_request_states');
  const rows = db.all<{number:string; version:number; iid:number; ezone:number; accepted:number; passed:number;
    checked:string|null; state:string|null; at:string; sha:string}>(`
    SELECT t.public_number AS number,a.delivery_version AS version,e.created_at AS at,e.commit_sha AS sha,e.passed,
      json_extract(a.data_json,'$.mr.iid') AS iid,
      instr(json_extract(a.data_json,'$.mr.url'),'/-/reviews/') AS ezone,
      EXISTS(SELECT 1 FROM reviews r WHERE r.task_id=t.id AND r.delivery_version=a.delivery_version AND r.decision='accept') AS accepted,
      ${tracked ? 'c.state AS state,c.checked_at AS checked' : 'NULL AS state,NULL AS checked'}
    FROM tasks t JOIN artifacts a ON a.task_id=t.id AND a.kind='coding_delivery' AND a.delivery_version=t.delivery_version
    JOIN evidence e ON e.id=a.evidence_id AND e.task_id=t.id AND e.delivery_version=a.delivery_version AND e.stale=0
    ${tracked ? "LEFT JOIN change_request_states c ON c.task_id=t.id AND c.iid=json_extract(a.data_json,'$.mr.iid') AND c.checked_at>=e.created_at" : ''}
    WHERE ${root} AND json_valid(a.data_json) AND json_type(a.data_json,'$.mr.simulated')='false'
      AND a.sha256=e.commit_sha AND json_extract(a.data_json,'$.mr.sha')=e.commit_sha
    ORDER BY e.created_at DESC,t.id LIMIT 4`,projectId);
  return rows.flatMap(d=>{
    const number = taskNumber(d.number);
    if (!number || !Number.isSafeInteger(d.iid) || d.iid<1 || !/^[a-f0-9]{40}$/.test(d.sha)) return [];
    const ref = number + ' · ' + (d.ezone ? 'EzOne 评审' : '变更请求') + ' #' + d.iid;
    const state = d.state==='merged' ? '已合并' : d.state==='open' ? '打开' : d.state==='closed' ? '已关闭' : '未确认';
    return [{kind:'delivery',ref,title:ref + ' · 第 ' + d.version + ' 版',
      detail:`交付提交 ${d.sha.slice(0,12)}，平台验证${d.passed ? '通过':'未通过'}，本版${d.accepted ? '已通过验收':'无验收通过记录'}。外部状态以本地最近核对为准，${state}。未查询线上部署。`,
      at:timestamp(d.checked ?? d.at)}];
  });
}

function retroSince(db: Db, projectId: string) {
  return db.get<{since:string}>(`SELECT json_extract(settings_json,'$.retrospective.enabledAt') AS since FROM projects
    WHERE id=? AND json_valid(settings_json) AND json_type(settings_json,'$.retrospective.enabled')='true'`,projectId)?.since;
}

function retrospectives(db: Db, projectId: string): SignalInput[] {
  const since = retroSince(db,projectId);
  if (!since || !db.get("SELECT 1 FROM pragma_table_info('p1_retrospectives') WHERE name='analysis_json'")) return [];
  const rows = db.all<{number:string; at:string; category:string; seq:number}>(`
    SELECT t.public_number AS number,p.updated_at AS at,r.seq,json_extract(p.analysis_json,'$.category') AS category
    FROM tasks t JOIN p1_retrospectives p ON p.task_id=t.id AND p.project_id=t.project_id
    JOIN runs r ON r.task_id=t.id AND r.id=p.run_id
    WHERE ${root} AND p.decision='failure' AND p.state='succeeded' AND r.ended_at>=? AND json_valid(p.analysis_json)
    ORDER BY p.updated_at DESC,t.id LIMIT 3`,projectId,since);
  return rows.flatMap(r=>{
    const n = taskNumber(r.number);
    const category = FailureRetrospectiveAnalysis.shape.category.safeParse(r.category).data;
    if (!n || !category || category==='unknown') return [];
    return [{kind:'retrospective',ref:n+' · 第 '+r.seq+' 次执行',title:n+' 的失败复盘',at:timestamp(r.at),
      detail:'复盘模型分类为 '+category+'。这是分析线索，尚需对照执行和验收结果，不代表已确认根因。'}];
  });
}

/** Caller pins one authorized project. Read only bounded evidence from its workspace, never from chat history. */
export function internalSignals(store: Store, projectId: string, actor?: CardActor): SignalInput[] {
  const db=store.database;
  const intake=[...(galaxyReady(store,projectId,actor)?galaxy(db,projectId,actor):[]), ...githubEvents(db,projectId,actor)];
  const outcomes=[...deliveries(db,projectId), ...retrospectives(db,projectId)];
  const work=workSignals(db,projectId).slice(0,24-intake.length-outcomes.length);
  return [...intake,...work,...outcomes];
}
