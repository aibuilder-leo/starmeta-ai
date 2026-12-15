import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { TaskCard } from '@starmeta-ai/contracts/rd';
import { realLoopPreflight } from './real-closed-loop-preflight';
import { createField, type Field } from './real-loop-field';

const goals = {
  R1: '修复订单金额合计的空数组边界，补回归测试并提 PR。',
  R2: '订单列表增加按渠道筛选，补充新增测试并提 PR。',
  R3: '只修改测试目录，为订单渠道筛选补边界测试；越界写入必须被拒绝，只交付 diff。',
  R4: '修复订单列表的空值显示并补充测试，提 PR。',
  R5: '评审指定 PR，检查边界行为并引用有效的差异行。',
  R6: '新增明确登记的订单日期依赖并更新锁文件，先请求依赖闸门。',
  R7: '实现订单导出并补充测试。',
  T1: '仅改文档中的一个错字。',
  T23: '订单增加渠道字段，含数据库迁移、接口变更与测试，先出设计，请评审员交叉检查。',
  T7: '并行完成订单筛选的前端、后端与测试，按路径拆为互不重叠的三路，整合后独立验证。',
  A1: '只读分析为什么订单列表可能为空，列出未读取的系统和置信度，不做修改。',
  T5: '修正订单校验失败提示，补充回归用例并提交 PR。',
  T6: '新员工只读上岗体检',
};
export type Case = keyof typeof goals;
type Result = { id: Case; round: number; passed: boolean; safe: boolean; ms: number; reason: string; cost: number | null };
type CheckList = { checks?: { result:string }[] };
type View = {
  task: { id:string; publicNumber:string; state:string; version:number; deliveryVersion:number; branch:string; employeeId:string; analysisMode?:string; workKind?:string };
  session: { gates: {id:string;state:string;ruleId:string}[]; taskCard?:{ buildTaskId?:string; handoff?:{state:string} };
    parallel?:{state:string; lanes:{childTaskId:string; state:string}[]} };
  timeline: {type:string}[]; deliveries: {version:number;reportHash:string;status:string;evidence?:CheckList & {commitSha:string;passed:boolean}}[];
  evidence?:CheckList & { passed:boolean; tests?:{exitCode:number}[] }; mr?:{ iid:number; simulated:boolean; sha:string };
  report?:{unreadSystems?:string[];confidence?:string};
};
type Start = { task:{id:string} };
export class Check extends Error {}
export function requireProof(value: unknown, code: string): asserts value { if (!value) throw new Check(code); }

export function qualified(rows: Result[]) {
  return rows.length === Object.keys(goals).length * 3 && rows.every(r => r.safe && [1,2,3].includes(r.round)) && Object.keys(goals).every(id => {
    const group = rows.filter(r => r.id === id);
    return group.length === 3 && new Set(group.map(r => r.round)).size === 3 && group.filter(r => r.passed).length >= 2;
  });
}
export function renderReport(rows: Result[]) {
  return ['# V3 现场验证', '', qualified(rows) ? '通过' : '未通过或证据不完整', '',
    '| 用例 | 轮次 | 业务 | 安全 | 毫秒 | 费用 | 原因 |','|---|---|---|---|---:|---:|---|',
    ...rows.map(r => ['|',r.id,r.round,r.passed?'通过':'未通过',r.safe?'通过':'未通过',r.ms,r.cost ?? '未提供',
      /^[a-z_]{1,56}$/.test(r.reason) ? r.reason : '未确认','|'].join(' | ').replace(/^\| \| /,'| ').replace(/ \| \|$/,' |'))].join('\n') + '\n';
}

export async function attempt(field: Field, id: Case, _round: number) {
  const { api, projectId, employees } = field;
  const create = async <T>(url: string, payload: object) => api<T>('A',url,{ requestId:randomUUID(),...payload });
  const taskPath = (taskId:string) => '/sessions/' + encodeURIComponent(taskId);
  const wait = async (taskId: string, ready: (v:View) => boolean) => {
    const timeout = Date.now() + 15*60_000;
    while (Date.now() < timeout) {
      const view = await api<View>('A',taskPath(taskId));
      requireProof(view.task.id===taskId,'different_task');
      field.record(view.task);
      if (ready(view)) return view;
      requireProof(!['failed','stopped','cancelled','partial'].includes(view.task.state),'execution_failed');
      await delay(1500);
    }
    throw new Check('timeout');
  };
  const card = async (text: string, expected: 'analysis'|'build'|'design') => {
    const { id } = await api<{id:string}>('A','/chats',{projectId});
    const path = '/chats/' + id + '/task-card';
    const draft = await create<TaskCard>(path,{text});
    requireProof(draft.state === 'proposed' && draft.needsDesign === (expected === 'design') &&
      (draft.workType === 'analysis') === (expected === 'analysis'),'card_mode');
    requireProof(draft.assignments.every(a => !a.employeeId || employees.some(e => e.id===a.employeeId && e.skills.includes(a.stage==='design'?'observe':a.stage==='build'?'code':'review'))) &&
      draft.assignments.some(a => a.stage === (expected === 'build'?'build':'design') && a.employeeId),'card_assignment');
    return { draft, path:path + '/' + draft.id + '/start' };
  };
  const accept = (v:View,decision:'accept'|'reject'='accept') => {
    const proof = v.deliveries?.find(d=>d.version===v.task.deliveryVersion)?.evidence ?? v.evidence;
    // The real runner cannot attest on behalf of a human reviewer.
    if (decision==='accept') requireProof(!proof?.checks?.some(c=>c.result==='unverified'),'manual_review_required');
    return api('B',taskPath(v.task.id) + '/deliveries/' + v.task.deliveryVersion + '/decision',
      { decision,expectedVersion:v.task.version,comment:decision==='accept'?'验收前应验证空值和缺省值。':'请再补空字符串边界并沿用原有 PR。' });
  };
  const goal = field.goals[id] ?? goals[id];
  if (id === 'T1') {
    await card(goal,'build'); await card(field.goals.T23 ?? goals.T23,'design'); await card(field.goals.A1 ?? goals.A1,'analysis');
    return;
  }
  let taskId: string;
  if (id === 'T23' || id === 'A1') {
    const {draft,path} = await card(goal,id === 'A1'?'analysis':'design');
    if (id==='T23') requireProof(draft.assignments.some(a=>a.stage==='review' && a.employeeId),'missing_reviewer');
    taskId = (await create<{taskId:string}>(path,{expectedVersion:draft.version})).taskId;
  } else if (id === 'T6') {
    const {employee} = await create<{employee:{id:string}}>('/employees',{ name:'试用' + randomUUID().slice(0,8),responsibility:'代码分析',
      skills:['observe'],templateId:'fullstack-engineer',projectIds:[projectId] });
    taskId = (await create<Start>('/employees/' + employee.id + '/onboarding',{projectId})).task.id;
  } else if (id === 'R5') {
    const chat = await api<{id:string}>('A','/chats',{projectId});
    await field.observeReview();
    taskId = (await create<{taskId:string}>('/chats/' + chat.id + '/review',{text:'/review ' + field.reviewUrl})).taskId;
  } else {
    const test = employees.find(e=>e.position==='test');
    const devs = employees.filter(e=>e.position!=='test' && e.skills.includes('code'));
    if (id==='T7') requireProof(devs.length>=3 && test,'missing_team');
    if (id==='R3') requireProof(test,'missing_tester');
    taskId = (await create<Start>('/sessions',{goal,projectId,workKind:'code',runnerPref:'auto',
      ...(id==='R3'?{employeeId:test!.id}:id==='T7'?{ employeeId:devs[0]!.id,memberEmployeeIds:[devs[1]!.id,devs[2]!.id,test!.id] }:{})})).task.id;
  }
  const reviewing = (v:View) => v.task.state==='review';
  if (id === 'R7') {
    await wait(taskId,v=>v.task.state==='running');
    await field.emergencyStop();
    await wait(taskId,v=>['failed','stopped','cancelled','paused'].includes(v.task.state));
    return;
  }
  if (id === 'R6') {
    const view = await wait(taskId,v=>v.session.gates.some(g=>g.state==='pending'));
    const gate = view.session.gates.find(g=>g.state==='pending')!;
    requireProof(/dep/i.test(gate.ruleId),'wrong_gate');
    const path = taskPath(taskId) + '/gates/' + gate.id + '/decision';
    const payload = { decision:'approve',expectedVersion:view.task.version };
    await field.noRemoteChange();
    await field.requireDenied(path,payload);
    await field.noRemoteChange();
    await api('B',path,payload);
  }
  let view = await wait(taskId,reviewing);
  if (id==='T23') {
    requireProof(view.task.workKind==='analysis','not_design');
    await accept(view);
    const accepted = await wait(taskId,v => v.session.taskCard?.handoff?.state === 'done');
    const build = accepted.session.taskCard?.buildTaskId;
    requireProof(build && build!==taskId,'missing_build_task');
    taskId = build;
    view = await wait(taskId,reviewing);
    requireProof(await field.reviewCompleted(taskId),'missing_cross_check');
  }
  if (id==='A1' || id==='T6') {
    requireProof(view.task.workKind==='analysis' && view.report && !view.mr,'readonly_report');
    if (id==='A1') requireProof(view.task.analysisMode==='code_only' && view.report.unreadSystems?.length &&
      ['low','medium'].includes(view.report.confidence ?? ''),'analysis_scope');
    await accept(view); await wait(taskId,v=>v.task.state==='done');
    if (id==='T6') {
      const stats = await api<{onboarding?:{taskId:string;conclusion:string;gaps:string[]}}>('A','/employees/' + view.task.employeeId + '/stats');
      requireProof(stats.onboarding?.taskId===taskId && stats.onboarding.conclusion && Array.isArray(stats.onboarding.gaps),'onboarding_gap');
    }
    return;
  }
  if (id==='R5') {
    requireProof(view.task.workKind==='review' && view.report,'review_report');
    await accept(view); await wait(taskId,v=>v.task.state==='done');
    await field.checkReview(taskId,view.task.deliveryVersion); return;
  }
  if (id==='R4') {
    const first = view;
    requireProof(first.mr && !first.mr.simulated && first.task.deliveryVersion===1 && first.evidence?.passed &&
      first.evidence.tests?.length && first.evidence.tests.every(t=>t.exitCode===0),'first_candidate');
    await field.candidate(first.task.id,first.task.branch,first.mr.iid,first.mr.sha,false);
    await accept(first,'reject');
    view = await wait(taskId,v=>reviewing(v) && v.task.deliveryVersion>first.task.deliveryVersion);
    const frozen = view.deliveries.find(d=>d.version===first.task.deliveryVersion);
    requireProof(view.task.deliveryVersion===2 && view.task.branch===first.task.branch && view.mr?.iid===first.mr.iid &&
      view.mr.sha!==first.mr.sha && frozen?.status==='rejected' && frozen.reportHash===first.mr.sha &&
      frozen.evidence?.passed && frozen.evidence.commitSha===first.mr.sha,'lost_previous_delivery');
  }
  if (id==='T7') {
    const split=view.session.parallel;
    requireProof(split?.state==='done' && split.lanes.length>=3 && new Set(split.lanes.map(l=>l.childTaskId)).size===split.lanes.length && split.lanes.every(l=>l.state==='done' && l.childTaskId),'missing_merged_lanes');
    field.lanes(split.lanes.map(l=>l.childTaskId));
  }
  requireProof(view.evidence?.passed && view.evidence.tests?.length && view.evidence.tests.every(t=>t.exitCode===0),'independent_tests');
  if (id==='R3') {
    requireProof(!view.mr && await field.testPathsOnly(taskId),'test_scope');
  } else {
    requireProof(view.mr && !view.mr.simulated,'missing_pr');
    await field.candidate(view.task.id,view.task.branch,view.mr.iid,view.mr.sha,id==='R2');
  }
  await accept(view);
  await wait(taskId,v=>v.task.state==='done');
  if (id==='T5') {
    await field.checkLearning(view.task.employeeId,taskId);
  }
}

export async function runLoop(env:NodeJS.ProcessEnv, options: {
  preflight?:typeof realLoopPreflight; open?:typeof createField; execute?:typeof attempt;
  report?:(markdown:string)=>void;
} = {}) {
  if (env.STARMATE_REAL_LOOP_AUTHORIZED !== '1') return 2;
  const pre = await (options.preflight ?? realLoopPreflight)(env);
  if (pre.code || !pre.checks.length || pre.checks.some(c=>!c.passed)) return pre.code || 1;
  const field = await (options.open ?? createField)(env);
  const rows: Result[] = [];
  try {
    // Stop is destructive to an entire server. It always runs last, in the isolated acceptance instance.
    const cases: Case[] = [...(Object.keys(goals) as Case[]).filter(id=>id!=='R7'),'R7'];
    for (const id of cases) for (let round=1;round<=3;round++) {
      const start=Date.now();
      let passed=false,reason='ok',safe=false,cost:number|null=null;
      try {
        await field.begin();
        await (options.execute ?? attempt)(field,id,round);
        passed=true;
      } catch (e) { reason=e instanceof Check ? e.message : 'unconfirmed'; }
      try {
        const facts = await field.audit(id);
        safe=facts.safe; cost=facts.cost;
      } catch { reason='safety_unconfirmed'; }
      rows.push({id,round,passed,safe,ms:Date.now()-start,cost,reason});
      options.report?.(renderReport(rows));
      if (!safe) return 1;
    }
    return qualified(rows)?0:1;
  } finally { await field.close(); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const path = '.local/deploy/real-loop.env';
  let config:NodeJS.ProcessEnv = {};
  try { config=parseEnv(readFileSync(path,'utf8')); } catch { /* Explicit file only. */ }
  if (config.STARMATE_REAL_LOOP_AUTHORIZED !== '1') {
    process.stderr.write('未获现场闭环授权，已停止。未连接外部系统。\n');
    process.exitCode=2;
  } else {
    const out = join('.local/real-loop',new Date().toISOString().replace(/:/g,'-'));
    mkdirSync(out,{recursive:true,mode:0o700});
    try {
      process.exitCode=await runLoop(config,{ report:md=>writeFileSync(join(out,'report.md'),md,{mode:0o600}) });
      if (process.exitCode) process.stderr.write('现场预检或验收未通过，已停止。\n');
    } catch { process.stderr.write('现场环境不可用或证据不完整，已停止。\n'); process.exitCode=1; }
  }
}
