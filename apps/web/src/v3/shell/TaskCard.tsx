import { Question } from './ChatComposer';
import { TaskText, markdownText } from '../Markdown';
import type { ReportReference } from '@starmeta-ai/contracts/rd/browser';
import { readyForProject, projectStatus } from '../employee/assignments';
import { useLayoutEffect, useRef, useState } from 'react';
import { CardAcceptance } from './CardAcceptance';
import { requestsDiffOnly, requestsReadOnly, TASK_CARD_CRITERION_LENGTH, TASK_CARD_MAX_CRITERIA, type ChatTurn, type DeliveryBaselineRef, type TaskCard, type TaskCardAdjust, type TaskCardStage } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';
import { adminLink, shellLink } from './route';
import { AssistantMark, EmpAv, employeeRole } from './parts';
import type { Project, V3Employee } from '../types';
import { Dialog } from '../ui';

const path = (id: string) => '/api/chats/' + encodeURIComponent(id) + '/task-card';
const action = (card: TaskCard, verb: string) => path(card.chatId) + '/' + encodeURIComponent(card.id) + '/' + verb;
export const cardApi = {
  review: (id: string, text: string) => post<{ taskId: string }>('/api/chats/' + encodeURIComponent(id) + '/review', { text }, true),
  latest: (id: string, signal: AbortSignal) => rd<TaskCard>(path(id), { signal }),
  generate: (id: string, text?: string, options: { designFirst?: boolean | undefined; repositoryAnalysis?: boolean | undefined;
    report?: ReportReference | undefined; meetingActionId?: string | undefined; preferredEmployeeId?: string | undefined } = {}) => post<TaskCard>(path(id), {
      ...(options.report ? {report:options.report} : {}),
      ...(text ? { text } : {}), ...(options.meetingActionId ? { meetingActionId: options.meetingActionId } : {}),
      ...(options.designFirst ? { designFirst: true } : {}), ...(options.repositoryAnalysis ? { repositoryAnalysis: true } : {}),
      ...(options.preferredEmployeeId ? { preferredEmployeeId: options.preferredEmployeeId } : {}),
    }, true),
  continueFrom: (chatId: string, text: string, baseline: DeliveryBaselineRef) => post<TaskCard>(path(chatId), { text, baseline }, true),
  adjust: (card: TaskCard, needsDesign: boolean, assignments: Array<{ stage: TaskCardStage; employeeId: string }>) =>
    post<TaskCard>(action(card, 'adjust'), { expectedVersion: card.version, needsDesign, assignments }),
  updateAcceptance: (card: TaskCard, acceptance: string[], diffOnly?: boolean) =>
    post<TaskCard>(action(card, 'adjust'), { expectedVersion: card.version, acceptance, diffOnly }),
  followUp: (card: TaskCard, followUp: TaskCardAdjust['followUp']) =>
    post<TaskCard>(action(card, 'adjust'), { expectedVersion: card.version, followUp }),
  start: (card: TaskCard) => post<{ card: TaskCard; taskId: string }>(action(card, 'start'), { expectedVersion: card.version }, true),
};
const workLabels = { feature: '新功能', bugfix: '缺陷修复', test: '测试补全', analysis: '分析', refactor: '重构' };
const pausedText = {
  invalid_output: '任务卡格式有误，尚未派活。可以重新整理这条需求。',
  runtime_timeout: '整理任务超时，尚未派活。请稍后重试。',
  runtime_failed: '模型暂时不可用，尚未派活。请稍后重试。',
};
const labels = { design: '方案设计', build: '开发', review: '交叉检查' };

function FollowUp({card,turn,busy,decide}:{
  card:TaskCard;turn:ChatTurn;busy:boolean;decide:(value:NonNullable<TaskCardAdjust['followUp']>)=>void;
}) {
  const [value,setValue]=useState(turn.text);
  const criterion=value.trim();
  const full=card.acceptance.length >= TASK_CARD_MAX_CRITERIA;
  const limit=turn.text+'\n'+criterion;
  const read=card.workType!=='analysis' && requestsReadOnly(limit);
  return <section className="card-criteria card-followup" aria-label="待确认的补充">
    <b>这条补充还没有写进任务卡</b>
    <p>只把下方确认的文字加入验收条件。{read ? '同时改为只读分析。' :
      card.workType!=='analysis' && requestsDiffOnly(limit) ? '同时限制为仅交付代码差异。' : ''}</p>
    <textarea aria-label="补充验收条件" rows={2} value={value} disabled={busy} onChange={e=>setValue(e.target.value)} />
    {full ? <p>已有六条验收条件，请先通过修改验收合并已有条目。</p> :
      criterion.length>TASK_CARD_CRITERION_LENGTH && <p>请将补充缩短至 {TASK_CARD_CRITERION_LENGTH} 字以内。</p>}
    <div className="acts">
      <button type="button" className="btn ink" disabled={busy || full || !criterion || criterion.length>TASK_CARD_CRITERION_LENGTH}
        onClick={()=>decide({turnId:turn.id,action:'apply',criterion})}>更新这张卡</button>
      <button type="button" className="btn" disabled={busy} onClick={()=>decide({turnId:turn.id,action:'discuss'})}>只讨论，不修改任务</button>
    </div>
  </section>;
}

export function TaskCardMessage({ card, project, projectName, employees, repeated, canAssign, refreshEmployees, onHire, onUpdate, onRetry, limitSource, followUp, waiting }: {
  limitSource?: string | undefined; followUp?: ChatTurn | undefined; waiting?: boolean;
  project: Project | undefined;
  card: TaskCard; projectName: string | undefined; employees: V3Employee[]; repeated:boolean; canAssign:boolean;
  refreshEmployees: () => Promise<boolean>;
  onHire:(()=>void)|undefined; onUpdate: (value: TaskCard) => void; onRetry: () => void;
}) {
  const [editing, edit] = useState<TaskCard | null>(null);
  const lookup = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => lookup.current?.abort(), []);
  const [editingCriteria, setCriteria] = useState<TaskCard | null>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [authorize, setAuthorize] = useState(false);
  const checkout = project?.id === card.projectId && project.cloudAllowed === false && card.state === 'proposed';
  const returning = useRef(false);
  const closeCriteria = () => { returning.current = true; setCriteria(null); setError(''); };
  useLayoutEffect(() => {
    if (returning.current && !editingCriteria && !busy) {
      returning.current = false;
      editButton.current?.focus();
    }
  }, [editingCriteria, busy]);
  const [needsDesign, setDesign] = useState(card.needsDesign);
  const [selected, select] = useState<Partial<Record<TaskCardStage,string>>>({});
  const [error, setError] = useState('');
  const analysis = card.workType === 'analysis';
  const label = (stage: TaskCardStage) => analysis ? '只读分析' : labels[stage];
  const stages: TaskCardStage[] = analysis ? ['design'] : (editing ? needsDesign : card.needsDesign) ? ['design','build','review'] : ['build','review'];
  const update = async (fn: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (problem) { setError(problem instanceof Error ? problem.message : '操作失败'); } finally { setBusy(false); }
  };
  const assigned = (stage: TaskCardStage) => card.assignments.find(a => a.stage === stage)?.employeeId ?? '';
  const refreshTeam = () => void update(async () => {
    const controller = new AbortController();
    lookup.current = controller;
    const [current, loaded] = await Promise.all([cardApi.latest(card.chatId, controller.signal), refreshEmployees()]);
    if (controller.signal.aborted) return;
    if (!loaded) throw new Error('读取项目员工失败，请重试');
    if (current.id !== card.id || current.version !== card.version || current.state !== 'proposed' ||
        current.projectId !== card.projectId || current.chatId !== card.chatId) {
      throw new Error('任务卡已更新，请刷新页面后重新核对分工');
    }
    if (!editing) {
      setDesign(current.needsDesign);
      select(Object.fromEntries(current.assignments.map(a => [a.stage, a.employeeId ?? ''])));
    }
    edit(current);
  });
  const valid = (e: V3Employee, stage: TaskCardStage) => readyForProject(e, card.projectId) &&
    (editing?.eligibleEmployeeIds ? editing.eligibleEmployeeIds[stage].includes(e.id) :
      stage === 'design' ? e.templateId === 'architect' || e.skills?.includes('observe') : e.skills?.includes(stage === 'build' ? 'code' : 'review')) &&
    (stage !== 'review' || e.id !== selected.build);
  const unavailable = (stage: TaskCardStage) => selected[stage] && !employees.some(e => e.id === selected[stage] && valid(e,stage));
  const stale = (stage: TaskCardStage) => {
    const employee = employees.find(e => e.id === assigned(stage));
    return employee?.projectReadiness !== undefined && !readyForProject(employee, card.projectId);
  };
  const checkRoles = stages.some(stage => {
    const id = assigned(stage);
    if (card.assignments.some(a => a.stage === stage && a.problem)) return true;
    return id ? !employees.some(e => e.id === id) || stale(stage) : stage !== 'review';
  });
  const noAnalyst = analysis && card.state==='proposed' && !assigned('design') && !card.eligibleEmployeeIds?.design.length;
  const available = employees.filter(e => readyForProject(e, card.projectId) && (e.templateId==='architect' || e.skills?.includes('observe')));
  const pending = employees.find(e => e.projectIds?.includes(card.projectId) && (e.state==='needs_setup' || projectStatus(e, card.projectId)?.status === 'needs_setup'));
  return <>{card.requestText && !repeated && <div className="m me"><Question text={card.requestText}/></div>}
    <div className="m"><AssistantMark/><div className="body"><div className="who">SkyCoder<small>助手</small></div>
      {card.state === 'paused' ? <><div role="status">{pausedText[card.paused?.reason ?? 'runtime_failed']}</div><div className="quick"><button onClick={onRetry}>重新整理</button></div></> :
        <><div>{card.state === 'started' ? '任务已开始。' : analysis ? '确认后，SkyCoder 只读代码，交付一份分析报告。' : '请先看验收条件和交付方式。你确认后我再开工。'}</div><div className="card blue task-proposal"><h2>{analysis && card.title === card.requestText ? '代码库分析报告' : markdownText(card.title)}</h2>
          {card.latestBranch && <p>启动时核对 GitHub 最新主分支 {project?.baseBranch}，无法确认时暂停，不使用旧版本代替。</p>}
          {limitSource && <details><summary>{analysis ? '沿用本次对话的分析范围' : '沿用本次对话中「不要推送」的要求'}</summary><TaskText text={limitSource} /></details>}
          {!followUp && card.lastFollowUp && <p role="status">{card.lastFollowUp==='apply' ? '已将补充加入验收条件。' : '上一条仅用于讨论，任务要求未变。'}</p>}
          <dl>{card.baseline && <><dt>开发基线</dt><dd>{card.baseline.taskNumber} · v{card.baseline.deliveryVersion} · <code>{card.baseline.commitSha.slice(0,12)}</code></dd></>}
            {analysis ? <><dt>范围</dt><dd>{projectName} · <b>只读分析，不修改代码</b></dd></> : <><dt>项目</dt><dd>{projectName}</dd>
              <dt>安排</dt><dd>{workLabels[card.workType]} · <b>{card.needsDesign ? '建议先出设计方案' : '直接开发'}</b>
              {card.needsDesign ? '，你确认方案后再开发' : ''}</dd></>}
            {!editingCriteria && <><dt>验收</dt><dd><ol className="criteria-list">{card.acceptance.map((t, i) => <li key={i}><TaskText text={t}/></li>)}</ol></dd>
              {!analysis && <><dt>交付</dt><dd>{card.diffOnly ? <span className="scope-note">仅交付代码差异</span> :
                '按项目权限和执行计划，可能推送分支或创建合并请求。'}</dd></>}</>}</dl>
          {card.reportSource && <p className="tiny">来源报告 <a href={shellLink('/brief/'+encodeURIComponent(card.reportSource.taskId))}>
            {card.reportSource.publicNumber} · v{card.reportSource.deliveryVersion} · {card.reportSource.baseSha.slice(0,12)}</a>
            {card.reportSource.attachAdvice && ' · 已附上原建议与依据，仅供参考'}</p>}
          {editingCriteria ? <CardAcceptance initial={editingCriteria} busy={busy} onCancel={closeCriteria}
            stale={editingCriteria.version !== card.version || card.state !== 'proposed'}
            onSave={(criteria, diffOnly) => void update(async () => {
              onUpdate(await cardApi.updateAcceptance(editingCriteria, criteria, diffOnly)); closeCriteria();
            })} /> : <>
          {noAnalyst ? <div className="setup-reason" role="status">
            <b>{available.length ? '请选择员工，系统会核对能否接手' : '还没有能分析这个项目的在线员工'}</b>
            <p>{pending && pending.name+' 待配置。'+(projectStatus(pending, card.projectId)?.message ?? pending.setup?.message ?? '')}
              {onHire ? '请选择具备问题分析能力的员工。' : '请项目负责人配置具备问题分析能力的员工。'}</p>
            {onHire && <div className="acts"><a className="btn" href={adminLink('project','run',card.projectId)}>检查项目配置</a>
              <button type="button" className="btn" onClick={onHire}>新建员工</button></div>}
          </div> : <details className="task-roles" open={!!editing || checkRoles}>
            <summary>{editing ? '调整执行岗位' : checkRoles ? '分工需要确认' : '查看 SkyCoder 的分工'}
              {!analysis && !editing && !checkRoles && <span> · {assigned('review') ? '含交叉检查' : '未安排交叉检查'}</span>}
            </summary>
            <div className="assign">{stages.map(stage => {
            const e = employees.find(e => e.id === assigned(stage));
            const role = e && employeeRole(e);
            const problem = card.assignments.find(a => a.stage === stage)?.problem;
            const optional = stage === 'review' && !assigned(stage) && !problem;
            return <div className="row" key={stage}>{e && <EmpAv employee={e} />}<span className="grow"><b>{label(stage)}</b>
              {editing ? <select aria-label={label(stage)} disabled={busy} value={selected[stage] ?? ''} onChange={event => select({ ...selected, [stage]: event.target.value })}>
                <option value="">{stage === 'review' ? '不安排交叉检查' : '选择员工'}</option>
                {unavailable(stage) && <option disabled value={selected[stage]}>原员工不可选，请重新选择</option>}
                {employees.filter(e => valid(e, stage)).map(e => <option value={e.id} key={e.id}>{e.name}</option>)}</select>
                : e ? ' · ' + e.name + (role && role !== e.name ? '（' + role + '）' : '') : optional ? ' · 未安排，可选' : ' · 待分配'}</span>
              {!editing && !optional && (!e || stale(stage) ? <span className="chip warn">{problem ?? '请重新选择员工'}</span> : !analysis && stage === 'design' && <span className="chip">先做</span>)}</div>;
          })}</div></details>}
          {editing && !analysis && !employees.some(e => valid(e,'review')) &&
            <p className="tiny" role="status">还没人能复核。请先给项目添加评审员工，再点「刷新名单」。</p>}
          {editing && !analysis && !card.baseline && !card.reportSource && <div className="set-r"><span className="grow">先出设计方案</span><button className={'switch2' + (needsDesign ? ' on' : '')} role="switch" aria-label="先出设计方案" aria-checked={needsDesign} aria-pressed={needsDesign} onClick={() => setDesign(!needsDesign)} /></div>}
          {card.state === 'proposed' && !noAnalyst && <div className="task-disclosure">开工时会建任务群。你和参与任务的员工能看到需求和项目资料，私聊只有你能看。</div>}
          {followUp && !editing && !editingCriteria && <FollowUp key={followUp.id} card={card} turn={followUp}
            busy={busy || !!waiting || followUp.state==='running'} decide={value=>void update(async()=>{
              onUpdate(await cardApi.followUp(card,value));
            })}/>}
          {checkout && canAssign && !editing && !noAnalyst && <div className="setup-reason">
            <b>需要项目负责人允许 SkyCoder 把代码复制到云端沙箱</b>
            <p>草稿已保存。授权后，点「开始任务」才会开工。</p>
            {onHire && <button type="button" className="btn sm" disabled={busy} onClick={() => setAuthorize(true)}>确认检出</button>}
            {authorize && onHire && <div className="project-draft"><Dialog open title="确认代码检出到云端沙箱" onClose={() => { if (!busy) setAuthorize(false); }}>
              <p>本次和以后的任务都可以把「{project.name}」的代码复制到云端沙箱。SkyCoder 会把读取的代码发给已配置的模型服务。你可以在项目运行设置里撤销授权。</p>
              <div className="acts">
                <button type="button" className="btn" disabled={busy} onClick={() => setAuthorize(false)}>取消</button>
                <button type="button" className="btn ink" disabled={busy} onClick={() => void update(async () => {
                  setAuthorize(false);
                  const {changeCloudAccess} = await import('../project/ProjectPage');
                  await changeCloudAccess(project, true);
                  if (!await refreshEmployees()) throw new Error('已提交检出授权，请刷新后核对项目状态。');
                })}>确认授权</button>
              </div>
            </Dialog></div>}
          </div>}
          <div className="acts">{card.state === 'started' && card.startedTaskId ? <a className="btn" href={shellLink('/g/' + card.startedTaskId)}>进入任务群</a>
            : !canAssign ? <span>你能查看草稿。请让有派活权限的项目成员发起任务。</span>
            : noAnalyst ? available.map(e=><button key={e.id} disabled={busy} className="btn" onClick={() => void update(async () => {
                const updated = await cardApi.adjust(card,false,[{stage:'design', employeeId:e.id}]);
                onUpdate(updated);
                if (!updated.assignments.some(a=>a.employeeId===e.id)) setError('这名员工还不能接手。请检查岗位和项目权限。');
              })}>选择{e.name}</button>)
            : editing ? <><button className="btn ink" disabled={busy || stages.some(unavailable) || editing.version !== card.version}
              onClick={() => void update(async () => { onUpdate(await cardApi.adjust(editing, needsDesign, stages.flatMap(stage => selected[stage] ? [{ stage, employeeId: selected[stage]! }] : []))); edit(null); })}>确认分工</button>
              <button className="btn" disabled={busy} onClick={refreshTeam}>刷新名单</button>
              <button className="btn" disabled={busy} onClick={() => { edit(null); setError(''); }}>取消</button></> : <><button className="btn ink" disabled={busy || waiting || !!followUp || checkout || stages.some(stale) || (!analysis && !assigned('build')) || ((analysis || card.needsDesign) && !assigned('design'))} onClick={() => void update(async () => { const result = await cardApi.start(card); onUpdate(result.card); location.hash = shellLink('/g/' + result.taskId); })}>{analysis ? '开始只读分析' : '开始任务'}</button>
              <button ref={editButton} className="btn" disabled={busy} onClick={() => { setError(''); setCriteria(card); }}>{analysis ? '修改验收' : '修改验收与交付'}</button>
              <button className="btn" disabled={busy} onClick={refreshTeam}>调整分工</button></>}</div></>}</div></>}
      {error && <div role="alert" className="tiny">{error}</div>}</div></div></>;
}
