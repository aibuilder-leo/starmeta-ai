import { useEffect, useRef, useState } from 'react';
import { reportAdviceExcerpt, reportFollowUpText, requestsReadOnly, TASK_CARD_QUESTION_LIMIT, TaskCardGenerate, type ReportReference } from '@starmeta-ai/contracts/rd/browser';
import { chatApi } from '../chat/transport';
import type { DeliveryView, Project, V3Employee, V3Session } from '../types';
import { readyForProject } from '../employee/assignments';
import { Dialog, useAction } from '../ui';
import { cardApi } from './TaskCard';
import { shellLink } from './route';
import { draftSource } from '../exploration/next';
import { WorkspaceIcon } from './WorkspaceIcon';
import { DraftProgress, useDrafts } from './DraftActivity';

type DiscoveryTask = { sourceId: string; text: string; requireChoice: boolean; verify: (projectId:string) => Promise<void> };
type Source = { discovery: DiscoveryTask } | { employee: V3Employee; draft: string; previous?: string | undefined };

export function ProjectDraft({ source, projects, disabled, refresh }: {
  source: Source; projects: Project[]; disabled?: boolean; refresh: () => void;
}) {
  const [initial, open] = useState<string>();
  const discovery = 'discovery' in source ? source.discovery : undefined;
  const employee = 'employee' in source ? source.employee : undefined;
  const eligible = employee ? projects.filter(p => readyForProject(employee,p.id)) : projects;
  const analyze = !!employee && (employee.templateId === 'architect' || !!employee.skills?.includes('observe'));
  const develop = !employee || !!employee.skills?.includes('code');
  if (!eligible.length || (!analyze && !develop)) return null;
  const begin = () => open('discovery' in source ? source.discovery.text : source.draft.trim() || source.previous || '');
  return <>
    {employee && <span>回车只发送私聊</span>}
    <button type="button" className="btn sm project-draft-button" disabled={disabled} onClick={begin} aria-haspopup="dialog">
      <WorkspaceIcon name="task" size={15}/>{discovery ? '创建任务卡' : '交给这位员工'}</button>
    {initial !== undefined && <DraftDialog discovery={discovery} projects={eligible} employee={employee} initial={initial}
      analyze={analyze} develop={develop} close={() => open(undefined)} refresh={refresh}/>}
  </>;
}

export function ReportFollowUp({session,delivery,project,refresh}:{
  session:V3Session;delivery:DeliveryView|undefined;project:Project|undefined;refresh:()=>void;
}) {
  const [action,open]=useState<ReportReference['action']>();
  const report=delivery?.report;
  if (!project || session.p1Features?.readOnlyPreview || project.id!==session.task.projectId ||
      session.task.workKind!=='analysis' || session.task.state!=='done' || session.task.deletedAt || session.task.archivedAt ||
      !delivery || delivery.status!=='accepted' || delivery.version!==session.task.deliveryVersion ||
      !report || !('conclusion' in report)) return null;
  if (!delivery.reportHash) return <span>缺少报告版本凭据，请重新打开最新报告。</span>;
  const verify=action==='verify';
  const source=session.task.publicNumber+' · v'+delivery.version+(delivery.baseSha?' · '+delivery.baseSha.slice(0,12):'');
  const brief=verify?'请先核实报告 '+source+' 的证据，只读分析，不修改代码。\n'+reportFollowUpText(report)
    :'请按报告 '+source+' 核实并修复问题，补充回归测试。只交付代码差异。';
  return <>
    <button type="button" className="btn sm" aria-haspopup="dialog" onClick={()=>open('verify')}>先核实证据</button>
    {report.recommendation.trim() && <button type="button" className="btn sm" aria-haspopup="dialog" onClick={()=>open('repair')}>按建议修复</button>}
    {action && <DraftDialog projects={[project]} employee={undefined} initial={brief} analyze={verify} develop={!verify}
      report={{taskId:session.task.id,deliveryVersion:delivery.version,reportHash:delivery.reportHash,action}}
      advice={verify?undefined:reportAdviceExcerpt(report)}
      close={()=>open(undefined)} refresh={refresh}/>}
  </>;
}

function DraftDialog({ projects, employee, initial, analyze, develop, close, refresh, discovery, report, advice }: {
  report?: ReportReference;
  advice?: string | undefined;
  discovery?: DiscoveryTask;
  projects: Project[]; employee: V3Employee | undefined; initial: string; analyze: boolean; develop: boolean;
  close: () => void; refresh: () => void;
}) {
  const [selected, select] = useState(!discovery?.requireChoice && projects.length === 1 ? projects[0]!.id : '');
  const project = projects.find(p => p.id === selected);
  const [readOnly, setReadOnly] = useState(!develop);
  const [value, change] = useState(initial);
  const [attach, setAttach] = useState(!!advice);
  const {busy, run, error, clear} = useAction('未能生成任务卡，请稍后重试。');
  const text = value.trim();
  const limit = readOnly || report ? TASK_CARD_QUESTION_LIMIT : TaskCardGenerate.shape.text.unwrap().maxLength!;
  const conflict=report?.action==='repair' && requestsReadOnly(text);
  const valid = !!project && !!text && !conflict && text.length <= limit && (readOnly ? analyze : develop);
  const active = useRef<string | undefined>(undefined);
  const chat = useRef<{projectId:string; id:string} | null>(null);
  const activity = useDrafts();
  const preparing = activity.items.find(row => row.chatId === chat.current?.id && row.state === 'preparing');
  const leave = () => {
    if (busy && !preparing) return;
    active.current = undefined;
    close();
  };
  useEffect(() => {
    active.current = project?.id;
    return () => { active.current = undefined; };
  }, [project?.id]);
  const submit = () => {
    if (!valid || !project || busy) return;
    void run(async () => {
      if (discovery) {
        await discovery.verify(project.id);
        if (active.current !== project.id) return;
      }
      if (chat.current?.projectId !== project.id) {
        const created=discovery?await chatApi.fromDiscovery(project.id,draftSource(discovery.sourceId)):await chatApi.create(project.id);
        chat.current={projectId:project.id,id:created.id};
      }
      if (active.current !== project.id) return;
      const id = chat.current.id;
      const source=report && advice && attach ? {...report,attachAdvice:true as const}:report;
      await activity.track(id,project.id,() => cardApi.generate(id, text, { repositoryAnalysis:readOnly, report:source, preferredEmployeeId:employee?.id }),
        () => active.current === project.id, discovery?.sourceId);
      refresh();
      if (active.current !== project.id) return;
      location.hash = shellLink('/chat/' + encodeURIComponent(id));
    });
  };
  return <div className="project-draft" onKeyDown={event => event.stopPropagation()}>
    <Dialog open title={discovery ? '从探索建议创建任务卡' : employee ? '交给' + employee.name : readOnly?'先核实证据':'按建议修复'} onClose={leave}>
      <p>{discovery ? '请核对建议和目标项目，删去无关内容。生成后只在新对话中整理任务卡，不发送群消息。' :
        employee ? '只把下方文字带入项目。私聊历史和员工回复不会附上。' : readOnly?'只读核对证据，交付分析报告。请保留需要核实的条目。':'请写明本次要修复的范围。原报告仅供参考，不会推送或创建合并请求。'}确认任务卡后才会开工。</p>
      <label>目标项目
        <select value={project ? selected : ''} disabled={busy || (!discovery?.requireChoice && projects.length === 1 && !!project)}
          onChange={e => { select(e.target.value); clear(); }}>
          <option value="" disabled>请选择项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      {analyze && develop && <div className="draft-modes"><div role="group" aria-label="交办方式">
        <button type="button" disabled={busy} aria-pressed={!readOnly} onClick={() => {setReadOnly(false); clear();}}>安排开发</button>
        <button type="button" disabled={busy} aria-pressed={readOnly} onClick={() => {setReadOnly(true); clear();}}>只读分析</button>
      </div></div>}
      <label>{readOnly ? '只读分析问题' : advice ? '本次修复要求' : '任务内容'}
        <textarea rows={5} value={value} readOnly={busy} onChange={e => { change(e.target.value); clear(); }}
          placeholder="写清需要解决的问题和验收条件" />
      </label>
      {text.length > limit && <p role="alert">超出 {text.length - limit} 字，请精简后再提交。</p>}
      {conflict && <p role="alert">本次要求中包含只读限制。请返回选择「先核实证据」，或修改本次要求。</p>}
      {advice && <div className="report-advice">
        <label><input type="checkbox" disabled={busy} checked={attach} onChange={e=>setAttach(e.target.checked)} />附上原报告建议与依据</label>
        {attach && <div tabIndex={0} role="region" aria-label="原报告摘录">{advice}</div>}
      </div>}
      {error && <p role="alert">{error}</p>}
      {preparing && <DraftProgress since={preparing.since}/>}
      <div className="acts">
        <button type="button" className="btn" disabled={busy && !preparing} onClick={leave}>{preparing ? '先做别的' : '取消'}</button>
        <button type="button" className="btn ink" disabled={!valid || busy} onClick={submit}>{busy ? '正在整理…' : '生成任务卡'}</button>
      </div>
    </Dialog>
  </div>;
}
