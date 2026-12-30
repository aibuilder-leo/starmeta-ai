import { markdownText } from '../../Markdown';
import { useContext, useEffect, useState } from 'react';
import { GoalHandoff } from '../../goals/Entry';
import type { IntakeCommand, IntakeIssue, IntakeRule, IntakeView } from '@starmeta-ai/contracts/rd/browser';
import { post, rd, RdApiError } from '../../http';
import { userStateLabelOf } from '../../status';
import { shellLink } from '../route';
import { Confirm, Toggle } from './parts';
import './intake.css';

// The stored reason participates in intake revision checks. Reword it only for display.
const reasonText = new Map([
  ['已解决或已关闭，保留为上下文', '这张卡已解决或关闭，只作参考。'],
  ['经办人不匹配', '这张卡没分给接单规则里指定的经办人。'],
  ['暂不支持此问题状态', '按当前规则，这个状态的卡片暂时不接。'],
  ['仅观察，未派活', '目前只同步卡片，不派活。'],
  ['启用前的问题，需逐条确认', '这张卡在开启自动接单前就有了。请先确认要不要接。'],
  ['等待已确认且范围相符的目标', '还没找到涵盖这张卡的目标。请先确认目标和范围。'],
  ['接单后问题已变化，保留原任务，不再派发', '卡片有更新，继续跟进原任务，不重复派活。'],
  ['本次快照不含此问题，暂停接单', '这次同步没找到这张卡，已暂停接单。'],
  ['符合自动接单规则', '符合自动接单条件，等候接单。'],
]);

const modeName = { off:'已撤销授权',observe:'仅观察',confirm:'逐条确认',auto:'自动接单' };
const stateName = { new:'新建',reopened:'重新打开',resolved:'已解决',closed:'已关闭',unknown:'待核验' };
const branchName = { preview:'待确认',pending:'正在核对',unknown:'结果未知',confirmed:'已确认分支',conflict:'基线不一致' };
const date = (value: string) => new Date(value).toLocaleString('zh-CN',{ year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit' });
type Send = (cmd: IntakeCommand) => Promise<boolean>;

function GoalEntry({view}:{view:IntakeView}) {
  const create=useContext(GoalHandoff);
  return <p>{view.rule?.goalOnly && '只自动接下符合已确认目标的任务。'}
    {create && <button type="button" className="btn sm" onClick={()=>create({projects:[view.projectId],
      objective:'持续跟进 Galaxy 需求 #'+view.requirement+' 下的 P0、P1 缺陷，包含新增和重开的问题。',
      criterion:'每个问题的最新修复都要通过独立验证，能交给测试复测。问题重开后重新验证。'})}>委托缺陷治理目标</button>}</p>;
}

function expiryFor(duration: string) {
  if (duration !== '6m') return new Date(Date.now()+Number(duration)*86400000).toISOString();
  // End-of-month grants expire on the last valid day if the target month is shorter.
  const at = new Date(), day = at.getDate();
  at.setMonth(at.getMonth()+7,0);
  at.setDate(Math.min(day,at.getDate()));
  return at.toISOString();
}

function RuleForm({ view,busy,send }: { view:IntakeView; busy:boolean; send:Send }) {
  const goals = useContext(GoalHandoff);
  const [existing,setExisting] = useState(false);
  const currentExpiry = view.rule && view.rule.mode!=='off' && Date.parse(view.rule.expiresAt)>Date.now() ? view.rule.expiresAt : null;
  const [unlimited,setUnlimited] = useState(!!currentExpiry && view.rule?.dailyLimit==='unlimited');
  const [repair,setRepair] = useState(view.rule?.mode !== 'off' && !!view.rule?.repairPaths);
  const [review,setReview] = useState(repair && view.rule?.repairTarget === 'ezone-review');
  const [goalOnly,setGoalOnly] = useState(!!view.rule?.goalOnly);
  const [mode,setMode] = useState<IntakeRule['mode']>(view.rule?.mode === 'off' ? 'observe' : view.rule?.mode ?? 'observe');
  const assigned = view.employees.find(e=>e.id===view.rule?.employeeId);
  const developer = assigned?.canRepair ? assigned : view.employees.find(e=>e.canRepair);
  const canRepair = mode !== 'observe' && !!view.repairPaths && !!developer;
  const handler = repair && canRepair ? developer : assigned ?? view.employees.find(e=>!e.canRepair) ?? view.employees[0];
  return <form className="gi-settings" onSubmit={event => {
    event.preventDefault();
    if (!handler || (repair && !canRepair)) return;
    const data = new FormData(event.currentTarget);
    const duration = String(data.get('days'));
    const rule: IntakeRule = { mode,...(repair && canRepair ? {repairPaths:view.repairPaths} : {}),employeeId:handler.id,
      ...(repair && canRepair && review && view.canRequestReview ? {repairTarget:'ezone-review' as const} : {}),
      ...(repair && canRepair && mode==='auto' && goalOnly ? {goalOnly:true as const} : {}),
      dailyLimit:unlimited ? 'unlimited' : Number(data.get('limit')),
      expiresAt:duration==='current' && currentExpiry ? currentExpiry : expiryFor(duration) };
    void send({ action:'configure',expectedVersion:view.version,rule,includeExisting:mode==='auto' && existing });
  }}>
    <label>接单方式<select value={mode} onChange={e => { setMode(e.target.value as IntakeRule['mode']); setExisting(false); setRepair(false); setReview(false); setUnlimited(false); }}>
      <option value="observe">仅观察</option><option value="confirm">逐条确认</option><option value="auto">自动接单</option>
    </select></label>
    {!unlimited && <label>24 小时上限<input required name="limit" type="number" min={1} max={30}
      defaultValue={typeof view.rule?.dailyLimit==='number' ? view.rule.dailyLimit : 1}/></label>}
    <label>授权时长<select name="days" defaultValue={currentExpiry ? 'current' : '1'}>
      {currentExpiry && <option value="current">保留至 {date(currentExpiry)}</option>}
      {[1,7,30].map(days => <option key={days} value={days}>{days} 天</option>)}
      <option value="6m">6 个月</option></select></label>
    {mode!=='observe' && <label className="gi-existing"><input type="checkbox" checked={unlimited}
      onChange={e=>setUnlimited(e.target.checked)}/>不限接单量，按实际使用消耗模型额度</label>}
    {canRepair && <label className="gi-existing"><input type="checkbox" checked={repair}
      onChange={e=>{setRepair(e.target.checked);setReview(false);setUnlimited(false);setGoalOnly(false);}}/>分析并生成修复补丁</label>}
    {canRepair && repair && view.canRequestReview && <label className="gi-existing"><input type="checkbox" checked={review}
      onChange={e=>setReview(e.target.checked)}/>独立验证通过后，推送修复分支并提交 EzOne 评审</label>}
    {canRepair && repair && <p className="gi-existing">允许修改 {view.repairPaths!.join('、')}。
      {review && view.canRequestReview ? '提交后等待人工评审，不合并、不更新 Galaxy。' : '仅在隔离工作区验证，不推送、不合并、不更新 Galaxy。'}</p>}
    {(goals||view.rule?.goalOnly) && mode==='auto' && canRepair && repair && <label className="gi-existing"><input type="checkbox" checked={goalOnly}
      onChange={e=>setGoalOnly(e.target.checked)}/>仅自动接手已确认目标范围内的问题。目标暂停、到期或未开启时不接新单。</label>}
    {mode==='auto' && <p className="gi-existing">默认接启用后新建的问题。旧问题需在启用后两次核验，确认转给 {view.assignee} 或从已解决、已关闭变为重开。</p>}
    {mode==='auto' && <label className="gi-existing"><input type="checkbox" checked={existing}
      onChange={e=>setExisting(e.target.checked)}/>同时接手启用前符合条件的问题</label>}
    {repair && !canRepair && <p role="alert">修复权限变了，请重新选择接单方式并检查授权。</p>}
    <div className="gi-bar"><span>{mode==='observe' ? '只登记问题，不创建任务。' : canRepair && repair
      ? '修复会用掉模型额度。完成后，打开任务可看改动。' : '只读分析会使用模型额度。创建分支需再次确认。'}</span>
      <button className="btn ink sm" disabled={busy || !handler || repair && !canRepair}>{mode==='auto' ? '授权自动接单' : '保存并检查'}</button></div>
  </form>;
}

function Card({ item,send,busy,view,active }: {item:IntakeIssue;send:Send;busy:boolean;view:IntakeView;active:boolean}) {
  const [review,setReview] = useState(false);
  const { branch,issue,version:expectedVersion } = item;
  const decision = { issue,expectedVersion };
  const eligible = item.verified && item.assigned && (item.status==='new' || item.status==='reopened') && active;
  const taskLink = item.taskId && shellLink('/g/'+encodeURIComponent(item.taskId));
  return <article aria-label={'Galaxy #'+issue}>
    <div className="gi-meta"><a href={item.url} target="_blank" rel="noreferrer">#{issue} ↗</a>
      {item.priority && <strong>{item.priority}</strong>}<span>{stateName[item.status]}</span>
      {item.round>1 && <span>第 {item.round} 轮</span>}
      {item.taskNumber && <span className="chip">已接单</span>}
      {item.decision==='transferred' && <span className="chip">迁移前已接单</span>}
      {item.taskState && <span>{userStateLabelOf(item.taskState,null)}</span>}</div>
    <h3>{markdownText(item.title)}</h3>
    <div className="gi-bar"><span>{markdownText(reasonText.get(item.reason) ?? item.reason)}</span>
      <div className="gi-actions">
        {taskLink && <a href={taskLink} className="btn sm">查看任务 {item.taskNumber}</a>}
        {eligible && item.decision==='pending' && <button className="btn sm ink" disabled={busy}
          onClick={()=>void send({...decision,action:'accept'})}>确认接单</button>}
        {active && ['pending','observed','waiting','blocked'].includes(item.decision) && <button className="btn sm"
          disabled={busy} onClick={()=>void send({...decision,action:'ignore'})}>忽略本轮</button>}
        {eligible && item.branchEligible && taskLink && view.repository && !branch && <button className="btn sm" disabled={busy}
          onClick={()=>void send({...decision,action:'prepare_branch'})}>核对 EzOne 基线</button>}
      </div>
    </div>
    {branch && <div className="gi-branch">
      <b>EzOne · {branchName[branch.state]}</b>
      <code>{branch.repository} · {branch.base} → {branch.branch}</code>
      <code>{branch.sha}</code>
      {branch.state==='preview' && view.canCreateBranch && item.branchEligible && eligible &&
        <button className="btn sm ink" disabled={busy} onClick={()=>setReview(true)}>创建验收分支</button>}
      {['pending','unknown'].includes(branch.state) && <button className="btn sm" disabled={busy}
        onClick={()=>void send({...decision,action:'reconcile'})}>仅回读核对</button>}
      {review && eligible && item.branchEligible && branch.state==='preview' && <Confirm title="确认创建 EzOne 验收分支" busy={busy}
        onClose={()=>setReview(false)} onConfirm={()=>{
          setReview(false);
          void send({...decision,action:'create_branch',branch:branch.branch,expectedSha:branch.sha});
        }}>在 {branch.repository} 从 {branch.base} 的提交 <code>{branch.sha}</code> 创建 <code>{branch.branch}</code>。
        只创建此分支，不提评审、不合入主分支。</Confirm>}
    </div>}
  </article>;
}

export function IntakePanel({ projectId,onHire,refresh }: {projectId:string;onHire:()=>void;refresh:()=>void}) {
  const path = '/api/projects/'+encodeURIComponent(projectId)+'/intake';
  const [view,setView] = useState<IntakeView>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [revoke,setRevoke] = useState<number>();
  const [text,setText] = useState('');
  useEffect(() => {
    if (busy) return;
    const abort = new AbortController();
    const read = async () => {
      try {
        const next = await rd<IntakeView>(path,{signal:abort.signal});
        if (!abort.signal.aborted) setView(next);
      } catch (e) {
        if (!abort.signal.aborted) { setView(undefined); setError((e as Error).message); }
      }
    };
    void read();
    const timer = window.setInterval(()=>{if (!document.hidden) void read();},30000);
    return () => { abort.abort(); window.clearInterval(timer); };
  },[busy,path]);
  const send: Send = async cmd => {
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      setView(await post<IntakeView>(path,cmd));
      refresh();
      return true;
    } catch (e) {
      if (e instanceof RdApiError && [401,403,404].includes(e.status)) setView(undefined);
      setError((e as Error).message);
      return false;
    } finally { setBusy(false); }
  };
  if (!view) return error ? <p role="alert">{error}</p> : <p role="status">正在读取接单规则…</p>;
  const { rule,items } = view;
  const expired = Boolean(rule && Date.parse(rule.expiresAt) <= Date.now());
  const active = Boolean(rule && rule.mode!=='off' && !expired);
  const pickup = active && rule?.mode==='auto' ? view.autoSwitch : undefined;
  const handler = view.employees.find(e => e.id===rule?.employeeId);
  const stale = active && view.validUntil && Date.parse(view.validUntil) <= Date.now();
  const direct = view.source === 'api';
  return <section className="galaxy-intake" aria-label="Galaxy 主动接单" aria-busy={busy}>
    <div className="gi-bar"><h2>Galaxy 问题</h2>
      <div className="gi-actions">{active && <button className="btn sm" disabled={busy}
        onClick={()=>setRevoke(view.version)}>撤销授权</button>}
        <button className="btn sm" disabled={busy || !active} onClick={()=>void send({action:'sync'})}>{busy ? '处理中…' : '立即检查'}</button></div>
    </div>
    {active && revoke===view.version && <Confirm title="撤销接单授权" busy={busy}
      onClose={()=>setRevoke(undefined)} onConfirm={()=>{
        setRevoke(undefined);
        void send({action:'pause',expectedVersion:view.version});
      }}>将停止同步，已接任务也不能继续使用此授权。{pickup && '只想停止接新单，请关闭自动接单开关。'}</Confirm>}
    <p>项目 #{view.galaxyProject} · 需求 #{view.requirement} · 经办人 {view.assignee}</p>
    <p>{direct ? 'SkyCoder 直连 Galaxy，启用后每分钟检查一次。无需打开卡片或保持浏览器登录。读取失败时暂停接单，恢复后自动继续。'
      : view.watch ? '采集器在浏览器登录期间后台检查项目列表，无需打开卡片。SkyCoder 每分钟核对一次，数据过期后暂停接单。'
      : '每分钟核对已采集的问题。WPS 链接只登记线索，打开对应的 Galaxy 详情页后由已配置的采集器核验。'}</p>
    <div className="gi-rule">
      <div className="gi-bar">{pickup ? <div className="gi-actions"><Toggle label="自动接单" checked={pickup.enabled}
        disabled={busy} description="只控制新单，已接任务继续处理" onClick={()=>void send({action:'set_auto',
          expectedVersion:view.version,expectedSwitch:pickup.revision,enabled:!pickup.enabled})}/>
        <b>自动接单已{pickup.enabled ? '开启' : '关闭'}</b></div> :
        <b>{!rule ? '未启用' : expired ? '授权已到期' : modeName[rule.mode]}</b>}
        {rule && active && <span>{handler ? 'SkyCoder' : '岗位不可用'} · {rule.mode!=='observe' && (rule.repairTarget ? '修复并提交 EzOne 评审，不合并 · ' : rule.repairPaths ? '生成修复补丁 · ' : '只读分析 · ')}
          {rule.dailyLimit==='unlimited' ? '不限接单量' : '每 24 小时最多 '+rule.dailyLimit+' 单'} · {date(rule.expiresAt)} 到期</span>}</div>
      {pickup && <p>{pickup.enabled ? '关闭后只停接新单。卡片照常同步，已接的任务继续做。' : '新卡还会同步，已接的任务继续做。重新开启后，会再检查这段时间收到的新卡。'}</p>}
      {pickup && rule?.repairPaths && <GoalEntry view={view}/>}
      {view.employees.length===0 ? <div className="gi-bar"><span>SkyCoder 还不能读取这个项目的代码或提交报告。</span>
        <button className="btn sm" onClick={onHire}>配置执行岗位</button></div> :
        <details key={view.version} open={!active}><summary>配置接单规则</summary>
          <RuleForm view={view} busy={busy} send={send}/></details>}
    </div>
    {(error || view.problem || stale) && <p role="alert">{error || view.problem ||
      (direct ? 'Galaxy 问题数据已过期，等待后台重新读取。' : 'Galaxy 快照已过期，等待重新采集。')}</p>}
    <div className="gi-bar"><h3>问题记录 · {items.length}</h3>
      <span>{direct ? view.capturedAt ? '上次读取 '+date(view.capturedAt) : '尚未读取问题列表'
        : view.capturedAt ? 'Galaxy 快照 '+date(view.capturedAt) : '还没有 Galaxy 快照'}</span></div>
    <details className="gi-links"><summary>从 WPS 消息提取链接</summary>
      <textarea value={text} maxLength={8000} aria-label="Galaxy 链接" placeholder="粘贴消息或链接，只登记匹配的问题号和需求号。"
        onChange={e=>setText(e.target.value)}/>
      <button className="btn sm" disabled={!text.trim() || busy} onClick={()=>void send({action:'links',text}).then(ok=>{if(ok) setText('');})}>识别链接</button>
    </details>
    {!items.length && <p>还没找到符合条件的 Galaxy 问题。选「仅观察」可以先看看会收到哪些卡片。</p>}
    {items.map(item=><Card key={item.issue+'-'+item.version} item={item} busy={busy} view={view} send={send} active={active && !stale}/>)}
  </section>;
}
