import { useRef, useState, type FormEvent } from 'react';
import { GoalBrief, stagedGoal, type GoalCenter, type GoalCommand, type GoalMetric } from '@starmeta-ai/contracts/rd/browser';
import { browserRequestId } from '../../browser-request-id';
import { adminLink } from '../shell/route';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import type { Seed } from './Entry';
import { goalIntent } from './intent';

export const modes={analysis:'只读分析',delivery:'开发交付',galaxy:'Galaxy 缺陷治理'};
const reports={changes:'有变化时',daily:'每天',weekly:'每周'};
const weekdays='日一二三四五六';
export function reportLabel(brief:GoalBrief) {
  if (brief.report==='changes') return reports.changes;
  const cycle=brief.report==='weekly'?'每周'+weekdays[brief.reportWeekday??5]:reports.daily;
  return cycle+' '+(brief.reportTime??'17:00')+'（北京时间）';
}
const criteria={
  analysis:'提交可复核的分析报告，列出代码依据、反例和待验证项，经人工验收。',
  delivery:'交付修复差异和覆盖原问题的回归测试，本版验证通过并经人工验收。',
  galaxy:'范围内每个问题的最新一轮均有通过独立验证的可提测修复，重开后重新核验。',
};
const examples=[
  {label:'分析代码',text:'周五前分析订单重复导入的原因，列出关键代码、复现步骤和修复建议。'},
  {label:'交付修复',text:'一周内修复订单重复导入，同一文件再次导入应新增 0 行，每天同步进展。'},
  {label:'跟进缺陷',text:'周五前跟进 Galaxy 本需求下所有 P0、P1 缺陷，全部达到可提测状态，新增和重开都要跟进。'},
];
type Priority='P0'|'P1';

export function NewGoal({center,seed,projectId,busy,send,shell}:{
  center:GoalCenter;seed?:Seed;projectId?:string;busy:boolean;send:(cmd:GoalCommand)=>Promise<boolean>;shell:boolean;
}) {
  const projects=center.projects.filter(p=>!seed||seed.projects.includes(p.projectId));
  const [selected,choose]=useState(seed && seed.projects.length>1?'':projects.find(p=>p.projectId===projectId)?.projectId??projects[0]?.projectId??'');
  const project=projects.find(p=>p.projectId===selected);
  const [text,write]=useState(seed?.objective??'');
  const [mode,setMode]=useState<GoalBrief['mode']>(seed && !seed.origin?'galaxy':'analysis');
  const [employee,setEmployee]=useState('');
  const [criterion,define]=useState(seed?.criterion??criteria[mode]);
  const [date,when]=useState('');
  const [report,frequency]=useState<GoalBrief['report']>('changes');
  const [weekday,setWeekday]=useState(5);
  const [clock,setClock]=useState('17:00');
  const [chooseReport,askReport]=useState(false);
  const [chooseDeadline,askDeadline]=useState(false);
  const [priorities,include]=useState<Priority[]>(['P0','P1']);
  const [track,metric]=useState(false);
  const [problem,error]=useState('');
  const [suggested,suggest]=useState(false);
  const [manual,touched]=useState(false);
  const last=useRef<{text:string;id:string}|null>(null);
  const galaxy=project?.galaxy;
  const staged=mode==='delivery' && stagedGoal(text);
  const staff=project?.employees.filter(e=>mode==='analysis'?e.analyze:e.code&&(!staged||e.analyze)&&(mode!=='galaxy'||galaxy?.employeeId===e.id))??[];
  const employeeId=staff.find(e=>e.id===employee)?.id??staff[0]?.id??'';
  function changeMode(next:GoalBrief['mode']) {
    if (criterion===criteria[mode] || !criterion.trim()) define(criteria[next]);
    setMode(next);
  }
  function infer(value:string) {
    if (!value.trim()) return;
    const hint=goalIntent(value);
    changeMode(hint.mode);
    include(hint.priorities);
    frequency(hint.report);
    setClock(hint.reportTime??'17:00');
    setWeekday(hint.reportWeekday??5);
    askReport(!!hint.chooseReport);
    askDeadline(!!hint.chooseDeadline);
    when(hint.deadline);
    suggest(true);
    error('');
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form=new FormData(event.currentTarget);
    let outcome:GoalMetric|undefined;
    if (track) outcome={label:String(form.get('label')),unit:String(form.get('unit')),direction:form.get('direction')==='gte'?'gte':'lte',
      baseline:Number(form.get('baseline')),target:Number(form.get('target'))};
    if (date && new Date(date).getTime()<=Date.now()) return error('请设置未来的截止时间，或清空后持续跟进。');
    const result=GoalBrief.safeParse({projectId:selected,employeeId,objective:text,mode,criterion,
      dueAt:date?new Date(date).toISOString():null,report,origin:seed?.origin,metric:outcome,
      reportTime:report==='changes'?undefined:clock,reportWeekday:report==='weekly'?weekday:undefined,
      galaxy:mode==='galaxy'&&galaxy ? {requirement:galaxy.requirement,grantVersion:galaxy.grantVersion,priorities}:undefined});
    if (!result.success) return error(criterion.length>200?'请将验收标准整理到 200 字以内。':
      text.length>1200?'请将目标整理到 1200 字以内。':track?'请核对指标、基线和改善方向。':'请补齐目标、验收条件和授权范围。');
    error('');
    const digest=JSON.stringify(result.data);
    if (!last.current || last.current.text!==digest) last.current={text:digest,id:browserRequestId()};
    await send({action:'draft',requestId:last.current.id,brief:result.data});
  }
  return <form onSubmit={submit} className="goal-form">
    <div className="goal-heading"><div><h1>委托目标</h1><p>{seed?.origin?'来自已采纳建议。请只保留适合目标项目的内容。':'写下要解决的问题和预期结果，先看工作计划。'}</p></div></div>
    {!projects.length&&<p role="status">暂无可委托的项目。请先确认项目的云端检出授权及本人派工权限。</p>}
    <fieldset disabled={busy||!projects.length}>
      <label>希望员工负责什么？
        <textarea value={text} rows={3} maxLength={1200} required autoFocus placeholder="例如，下周五前修复订单重复导入，每天同步进展。"
          onChange={e=>{write(e.target.value);suggest(false);}} onBlur={()=>{if(!manual&&!seed&&!suggested)infer(text);}}/>
      </label>
      <div className="goal-row">
        {text?<button type="button" className="goal-link" onClick={()=>infer(text)}>从描述识别类型和周期</button>:
          examples.map(x=><button type="button" key={x.label} onClick={()=>{write(x.text);infer(x.text);}}>{x.label}</button>)}
        {suggested&&<small>已预填建议，请核对范围和时间。</small>}
      </div>
      <div className="goal-grid">
        <label>负责项目<select required value={selected} onChange={e=>{choose(e.target.value);setEmployee('');}}>
          <option value="" disabled>选择一个项目</option>
          {projects.map(p=><option key={p.projectId} value={p.projectId}>{p.name}</option>)}
        </select></label>
        <label>工作类型<select value={mode} onChange={e=>{touched(true);changeMode(e.target.value as GoalBrief['mode']);}}>
          {Object.entries(modes).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>责任员工<select required value={employeeId} onChange={e=>setEmployee(e.target.value)}>
          {!staff.length&&<option value="">暂无符合条件的员工</option>}
          {staff.map(e=><option key={e.id} value={e.id}>{e.name}</option>)}
        </select></label>
        <label>进展汇报（北京时间）<select required value={chooseReport?'':report} onChange={e=>{touched(true);askReport(false);frequency(e.target.value as GoalBrief['report']);}}>
          {chooseReport&&<option disabled value="">请选择周期</option>}
          {Object.entries(reports).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></label>
        {!chooseReport&&report==='weekly'&&<label>汇报日<select value={weekday} onChange={e=>{touched(true);setWeekday(Number(e.target.value));}}>
          {[1,2,3,4,5,6,0].map(day=><option value={day} key={day}>星期{weekdays[day]}</option>)}
        </select></label>}
        {!chooseReport&&report!=='changes'&&<label>汇报时间（北京时间）<input type="time" required value={clock}
          onChange={e=>{touched(true);setClock(e.target.value);}}/></label>}
      </div>
      {chooseReport&&<p role="alert">暂时只能按变化、每天或每周固定一天汇报，请选择可用周期。</p>}
      {staged&&<p className="goal-note">先提交只读分析报告。报告验收通过后才修复并交付差异。{!staff.length&&'请安排同时有分析和开发能力的员工。'}</p>}
      {mode==='galaxy' ? <div className="goal-note">
        {galaxy?.enabled ? <><b>需求 #{galaxy.requirement} · 经办人 {galaxy.assignee}</b>
          <div className="goal-row">优先级 {(['P0','P1'] as const).map(p=><label key={p} className="goal-inline">
            <input type="checkbox" checked={priorities.includes(p)} onChange={e=>include(e.target.checked?[...priorities,p]:priorities.filter(x=>x!==p))}/>{p}</label>)}</div>
          <p>{galaxy.goalOnly?'目标生效后才自动接手对应问题。':'项目已有独立自动接单规则，目标不会缩小原授权。'}
            授权至 {new Date(galaxy.expiresAt).toLocaleString('zh-CN')}，历史问题沿用接单设置。</p></>
          : <p>请在已绑定的项目打开「主动接单」，授权员工自动生成修复补丁。可限定为仅接目标范围内的问题。</p>}
        {shell&&selected&&<a href={adminLink('project','intake',selected)}>查看接单授权</a>}
      </div> : selected&&!staff.length&&<p className="goal-note">请先为这个项目分配已就绪且有{mode==='analysis'?'代码读取和分析':'开发和测试'}权限的员工。</p>}
      <label>截止时间（本地时间，留空持续跟进）<input type="datetime-local" value={date} required={chooseDeadline}
        onChange={e=>{touched(true);when(e.target.value);askDeadline(false);}}/></label>
      {chooseDeadline&&<p role="alert">无法确定准确的截止时间，请手动填写或<button type="button" className="goal-link"
        onClick={()=>{touched(true);askDeadline(false);}}>改为持续跟进</button>。</p>}
      <label>验收标准<textarea value={criterion} required rows={2} maxLength={200} onChange={e=>define(e.target.value)}/></label>
      {criterion.length>200&&<small role="alert">建议中的标准超过 200 字，请精简后再生成计划。</small>}
      <label className="goal-inline"><input type="checkbox" checked={track} onChange={e=>metric(e.target.checked)}/>同时核对业务指标</label>
      {track&&<div className="goal-grid">
        <label>指标名称<input required name="label" maxLength={80} placeholder="重复导入客诉数"/></label>
        <label>单位<input required name="unit" maxLength={20} placeholder="次 / 周"/></label>
        <label>基线值<input required name="baseline" type="number" step="any"/></label>
        <label>达标条件<select name="direction"><option value="lte">降低到（≤）</option><option value="gte">提高到（≥）</option></select></label>
        <label>目标值<input required name="target" type="number" step="any"/></label><p>本版交付核实后，由你登记实际观测值和来源。</p>
      </div>}
      <div className="goal-footer">
        <p>计划仅本人可见。确认后，目标和验收条件随相关任务在项目内共享。{mode==='delivery'?'开发仅交付差异。':''}</p>
        <button className="goal-primary" disabled={!text.trim()||!criterion.trim()||!employeeId||
          (mode==='galaxy'&&(!galaxy?.enabled||!priorities.length))}><WorkspaceIcon name="tools"/>{busy?'正在规划…':'生成工作计划'}</button>
      </div>
      {problem&&<p role="alert">{problem}</p>}
    </fieldset>
  </form>;
}
