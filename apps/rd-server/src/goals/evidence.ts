import { GitCommitSha, optionalAcceptanceFailures, requestHash, type DelegatedGoal, type GoalWork } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';
import { autoSwitch } from '../intake/claims';
import type { Detail } from '../intake/galaxy';
import type { ProjectIntake } from '../intake/service';
import { personalEvidence } from '../personal/evidence';
import { VERIFIED_SANDBOX_PAIR } from '../verified-inputs';
import { inGoalScope } from './guard';

type Candidate = {
  evidence: string; sha: string; tests: string; checks: string; sandbox: number; delivery: number;
  commands:string|null; mappings:string; acceptance:string; authorization:string|null;
};
const testRecords = z.array(z.object({
  commandId:z.string().min(1), simulated:z.boolean().optional(),status:z.string(),exitCode:z.number().nullable(),
  failed:z.number(),notRun:z.number(),unknown:z.number(),
}));
const checks = z.array(z.object({text:z.string().optional(),result:z.enum(['pass','unverified','fail'])}));
const commands = z.array(z.object({id:z.string(),kind:z.string(),required:z.boolean()}));
const mappings = z.array(z.object({text:z.string(),required:z.boolean(),commandIds:z.array(z.string())}));
const authorized = z.object({commands:z.array(z.string())});
const parse = (text:string):unknown => {try { return JSON.parse(text); } catch {return null;}};

// Verification runs against the task snapshot narrowed by its plan. An unrelated optional
// failure is not a required failure, and it never increases the number of commands passed.
function commandEvidence(proof:Candidate, tests:z.infer<typeof testRecords>, result:z.infer<typeof checks>) {
  const passed = new Set(tests.filter(t=>t.status==='pass' && t.exitCode===0 &&
    !t.failed && !t.unknown && !t.notRun).map(t=>t.commandId));
  if (!passed.size || new Set(tests.map(t=>t.commandId)).size!==tests.length) return 0;
  const links=mappings.safeParse(parse(proof.mappings)).data;
  if (!links || links.some(m=>m.required && (!m.commandIds.length || !m.commandIds.every(id=>passed.has(id))))) return 0;
  const allowed=proof.authorization===null ? null : authorized.safeParse(parse(proof.authorization)).data?.commands;
  if (allowed===undefined) return 0;
  const frozen=proof.commands===null ? [] :
    commands.safeParse(parse(proof.commands)).data?.filter(c=>!allowed || allowed.includes(c.id));
  if (!frozen) return 0;
  if (proof.commands===null) {
    // Older local receipts without a command snapshot cannot establish optionality.
    if (tests.length!==passed.size) return 0;
  } else {
    if (!frozen.some(c=>c.required && c.kind==='test') || frozen.some(c=>c.required && !passed.has(c.id)) ||
      tests.some(t=>!frozen.some(c=>c.id===t.commandId))) return 0;
  }
  const acceptance=z.array(z.string()).safeParse(parse(proof.acceptance)).data;
  if (!acceptance) return 0;
  const failedChecks=optionalAcceptanceFailures(acceptance,links,frozen,tests,result);
  if (result.some((c,i)=>c.result==='fail' && !failedChecks.has(i))) return 0;
  const covering=(text:string)=>{
    // A passing suite alone does not prove it includes the new check.
    const index=acceptance.indexOf(text);
    if (index<0 || index!==acceptance.lastIndexOf(text) || result[index]?.text!==text || result[index].result!=='pass') return;
    const matches=links.filter(m=>m.text===text);
    const ids=matches[0]?.commandIds;
    if (matches.length!==1 || !ids?.length || !ids.every(id=>passed.has(id) &&
        frozen.some(c=>c.id===id && c.kind==='test'))) return;
    return [...new Set(ids)];
  };
  return {count:passed.size,failedChecks,covering};
}

// The report, plan and candidate must belong to the current delivery. A previous green run cannot stand in.
function candidate(db:Db, g:DelegatedGoal, task:string, kind:GoalWork['kind']) {
  return db.get<Candidate>(`SELECT e.id evidence,e.commit_sha sha,e.tests_json tests,e.checks_json checks,
    e.delivery_version delivery,json_extract(t.runtime_binding_json,'$.workspaceBackend')='sandbox' sandbox,
    json_extract(t.project_snapshot_json,'$.commands_json') commands,p.acceptance_checks_json mappings,p.acceptance_json acceptance,
    CASE WHEN t.autonomy_policy='v2_publish' THEN p.authorization_json END authorization
    FROM tasks t JOIN artifacts a ON a.task_id=t.id AND a.delivery_version=t.delivery_version AND a.base_sha=t.base_sha
    JOIN evidence e ON e.id=a.evidence_id AND e.task_id=t.id AND e.delivery_version=t.delivery_version
      AND e.base_sha=t.base_sha AND e.plan_version_id=t.plan_version_id AND e.stale=0 AND e.passed=1 AND e.range_check='pass'
    JOIN plan_versions p ON p.id=t.plan_version_id AND p.task_id=t.id
    WHERE t.project_id=? AND t.employee_id=? AND t.revision_id=? AND t.work_kind=? AND t.id=?
      AND t.delivery_version>0 AND t.parent_task_id IS NULL AND t.trial=0
      AND a.rowid=(SELECT MAX(rowid) FROM artifacts WHERE task_id=t.id AND delivery_version=t.delivery_version
        AND kind IN ('coding_delivery','report'))
      AND ((t.work_kind='analysis' AND a.kind='report' AND e.commit_sha=t.base_sha AND p.delivery='analysis_report')
        OR (t.work_kind='code' AND a.kind='coding_delivery' AND a.sha256=e.commit_sha AND e.commit_sha<>e.base_sha))
    ORDER BY a.rowid DESC LIMIT 1`,g.brief.projectId,g.brief.employeeId,g.employeeRevision,kind,task);
}

// Match the same verify.finished event and immediately preceding verifier as P1's start receipt,
// including after rework. The verifier must be released. The work sandbox stays available for
// rework during review. Once accepted, require its release receipt as well.
function verifiedRun(db:Db, task:string, proof:Candidate, requireSandbox:boolean) {
  return db.get<{verdict:'verified'|'releasing'|null}>(`SELECT CASE WHEN ?=0 THEN 'verified' ELSE (
        SELECT CASE
          WHEN w.state='released' AND w.released_at>=w.created_at THEN 'verified'
          WHEN w.state='ready' AND w.released_at IS NULL
            AND (t.state='review' OR (t.state='waiting' AND t.wait_reason='review')) THEN 'verified'
          WHEN t.state='done' AND w.state IN ('releasing','ready') AND w.released_at IS NULL THEN 'releasing'
        END FROM run_events q
        JOIN sandboxes s ON s.id=json_extract(q.payload_json,'$.sandboxId') AND s.task_id=t.id AND s.purpose='verify'
          AND s.provider<>'fake' AND s.employee_id=t.employee_id AND s.base_sha=t.base_sha
          AND s.state='released' AND s.released_at>=s.created_at
        JOIN sandboxes w ON w.id=(SELECT id FROM sandboxes WHERE task_id=t.id AND employee_id=t.employee_id
          AND purpose='work' AND base_sha=t.base_sha AND created_at<=s.created_at ORDER BY created_at DESC LIMIT 1)
          AND w.remote_ref<>s.remote_ref AND length(w.remote_ref)>0 AND length(s.remote_ref)>0
          AND ${VERIFIED_SANDBOX_PAIR}
        WHERE q.id=(SELECT MAX(id) FROM run_events WHERE task_id=t.id AND run_id=v.run_id AND id<v.id
          AND type IN ('verify.finished','sandbox.verified')) AND q.type='sandbox.verified'
          AND q.at<=v.at AND json_extract(q.payload_json,'$.passed')=1) END verdict
    FROM run_events v JOIN tasks t ON t.id=v.task_id
    JOIN runs r ON r.task_id=t.id AND r.id=v.run_id AND r.started_at<=v.at
    WHERE v.task_id=? AND v.type='verify.finished' AND json_extract(v.payload_json,'$.evidenceId')=?
      AND json_extract(v.payload_json,'$.sha')=? AND json_extract(v.payload_json,'$.passed')=1
    ORDER BY v.id DESC LIMIT 1`,Number(requireSandbox),task,proof.evidence,proof.sha)?.verdict;
}

export function workEvidence(db:Db, g:DelegatedGoal, item:GoalWork, task:string, enterprise:boolean):GoalWork {
  const proof = candidate(db,g,task,item.kind);
  const tests = proof && testRecords.safeParse(parse(proof.tests)).data;
  const result = proof && checks.safeParse(parse(proof.checks)).data;
  const commands = item.kind==='code' && proof && tests && result?.length ? commandEvidence(proof,tests,result) : 0;
  const optional = proof && commands && commands.failedChecks.size && !g.simulated && !tests?.some(t=>t.simulated)
    ? {evidenceId:proof.evidence,failedChecks:commands.failedChecks} : undefined;
  const current = personalEvidence(db,g.brief.projectId,task,optional);
  if (!current) return {...item,state:'unknown',reason:'当前项目找不到对应主任务。'};
  const status = current.status;
  const accepted = status==='accepted';
  const work:GoalWork = {...item,taskId:task,number:current.publicNumber,accepted,
    delivery:current.deliveryVersion ?? undefined,fingerprint:current.fingerprint,
    state:status==='in_progress' ? 'running' : status==='needs_review' ? 'review' : 'blocked',
    reason:current.summary.slice(0,580)};
  if (!accepted && status!=='needs_review') return work;
  if (!proof || !GitCommitSha.safeParse(proof.sha).success || proof.delivery!==current.deliveryVersion)
    return {...work,state:'unknown',reason:'本版计划、交付和验证记录不完整或已失效。'};
  work.evidenceId = proof.evidence;
  work.commit = proof.sha;
  if (g.simulated || tests?.some(t => t.simulated) ||
    db.get("SELECT 1 FROM sandboxes WHERE task_id=? AND provider='fake'",task))
    return {...work,state:'simulated',reason:'模拟运行，仅用于演练，不能证明实际达标。'};
  if (item.kind === 'code') {
    work.tests=commands ? commands.count : 0;
    const receipt=verifiedRun(db,task,proof,enterprise || !!proof.sandbox);
    if (work.tests && receipt==='releasing' && accepted && g.brief.galaxy && item.issue && item.round)
      return {...work,state:'releasing',reason:'原工作项已验收，等待工作沙箱回收回执。'};
    if (!work.tests || !result?.length || receipt!=='verified')
      return {...work,state:'unknown',reason:'缺少本候选真实通过的命令、验收依据或独立验证回执。'};
    if (commands && g.plan.recheck?.check) work.recheckCommands=commands.covering(g.plan.recheck.check);
    if (!accepted && result.some(r=>r.result!=='pass'))
      return {...work,state:'review',reason:'必需命令已通过，仍有验收条件需要人工复核。'};
  }
  if (!accepted && g.brief.mode!=='galaxy') return {...work,state:'review',reason:'交付已就绪，等待原工作项人工验收。'};
  return {...work,state:'verified',reason:item.kind==='analysis' ? '本版分析报告已验收，未执行代码测试。' :
    optional ? '必需命令已通过，存在未通过的可选检查，已人工验收。' :
    accepted ? '本版候选验证通过，且已人工验收。' : '本版修复已验证，可提测，尚未人工验收。'};
}

export function milestones(db:Db, g:DelegatedGoal, enterprise:boolean) {
  return g.plan.steps.map((step,index):GoalWork => {
    const task = db.get<{task:string}>('SELECT task FROM goal_tasks WHERE goal=? AND position=?',g.id,index);
    const item:GoalWork = {kind:step.kind,ref:String(index+1),title:step.title,state:'planned',
      reason:index===0 ? '等待派发' : '前序交付验收后继续'};
    return task ? workEvidence(db,g,item,task.task,enterprise) : item;
  });
}

type Issue = { issue:string; round:number; detail_json:string; captured_at:string|null; reason:string; decision:string;
  digest:string; task_id:string|null; grant_version:number|null; claimed:string|null };
function matchesClaim(row:Issue, detail:Detail) {
  if (row.claimed === row.digest) return true;
  // Closing a card only changes its external state. It cannot replace or attest to the actual delivery.
  if (detail.status!=='closed' && detail.status!=='resolved') return false;
  const content = { requirement:detail.requirement, title:detail.title, priority:detail.priority,
    assigned:detail.assigned,createdAt:detail.createdAt,description:detail.description };
  return ['new','reopened'].some(status=>requestHash({...content,status})===row.claimed);
}

export function galaxyWork(agent:ProjectIntake, g:DelegatedGoal, now:number, enterprise:boolean) {
  const {db,id} = agent;
  const binding = agent.binding();
  const old = new Map(g.work.map(w=>[w.issue,w]));
  const current:GoalWork[] = [];
  const fresh = !binding.problem && binding.valid_until && Date.parse(binding.valid_until)>now;
  const stopped = !autoSwitch(db,id).enabled;
  const rows = db.all<Issue>(`SELECT i.*,c.task_id,c.grant_version,c.digest claimed
    FROM intake_items i LEFT JOIN intake_claims c ON c.binding=i.binding AND c.issue=i.issue AND c.round=i.round
    WHERE i.binding=? AND i.detail_json IS NOT NULL ORDER BY json_extract(i.detail_json,'$.priority'),i.updated_at,i.issue`,id);
  for (const row of rows) {
    const d:Detail = JSON.parse(row.detail_json);
    const previous = old.get(row.issue);
    if (!previous && (!inGoalScope(g.brief,d) || (!row.task_id && ['closed','resolved'].includes(d.status)))) continue;
    old.delete(row.issue);
    const item:GoalWork = {ref:row.issue+'-'+row.round,kind:'code',issue:row.issue,round:row.round,
      title:d.title||'Galaxy #'+row.issue,priority:d.priority==='P0'||d.priority==='P1'?d.priority:undefined,
      state:'planned',reason:row.reason||'等待接单'};
    const retained = previous && previous.taskId && row.task_id===previous.taskId && row.round===previous.round &&
      ['verified','releasing','refreshing'].includes(previous.state);
    if ((!fresh && !retained) || !row.captured_at || row.captured_at!==binding.captured_at) {
      current.push({...item,state:'unknown',reason:'快照缺失或过期，等待重新核对。'});
    } else if (!inGoalScope(g.brief,d) || d.status==='unknown') {
      current.push({...item,state:'unknown',reason:'经办人、优先级或状态已变化，需核对范围。'});
    } else if (row.task_id) {
      const checked:GoalWork=row.grant_version===binding.version && matchesClaim(row,d)
        ? workEvidence(db,g,item,row.task_id,enterprise)
        : {...item,state:'unknown',reason:'接单后授权或内容已变化，原交付不能证明本轮结果。'};
      current.push(!fresh && (checked.state==='verified' || checked.state==='releasing')
        ? {...checked,state:'refreshing',reason:'交付证据仍有效，等待同步 Galaxy 后核对范围和轮次。'} : checked);
    } else current.push({...item,state:row.decision==='ready' ? 'planned':'blocked'});
  }
  for (const w of old.values()) current.push({...w,state:'unknown',reason:'此问题未出现在最新核对结果中。'});
  const problem = !fresh ? 'Galaxy 快照缺失或过期，无法确认缺陷范围。' :
    stopped && current.some(w=>!w.taskId && (w.state==='planned' || w.state==='blocked'))
      ? '自动接单已暂停，请在项目中核对接单设置。' : null;
  return {current,problem};
}
