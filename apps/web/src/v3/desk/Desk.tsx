import { hasReadyProject, readyForProject } from '../employee/assignments';
import { useRef, useState } from 'react';
import { analysisThenBuild, inferWorkKind, matchesReviewRepository, registeredReviewRepository, requestsDiffOnly, suggestsCodeAnalysis, type HandoffInboxItem, type ReviewTarget, type TaskCard } from '@starmeta-ai/contracts/rd/browser';
import { chatApi } from '../chat/transport';
import { cardApi } from '../shell/TaskCard';
import { api } from '../api';
import { shellMode } from '../shell/route';
import { MetricsLine, MetricsPanel } from '../MetricsPanel';
import { projectReady, ReadinessChecklist } from './ReadinessChecklist';
import { changeRequestTerm, copy, LONG_WAIT_MS, v3Link, withTerm } from '../copy';
import type { Overview, Project, V3Employee, V3SessionCard } from '../types';
import { toneOf, userStateLabelOf, attentionText } from '../status';
import { Avatar, Button, Chip, Dialog, Dot, InlineError, ListShell, Status, Time, useAction, useNow, waitText } from '../ui';
import { PublishedDeliveryStatus } from '../work/DeliveryReview';
import { HandoffInboxAction, pendingHandoffs } from '../work/PendingHandoff';

interface DeskProps {
  initialGoal?: string;
  initialProjectId?: string;
  onDispatched?: () => void;
  refreshKey: number;
  overview: Overview | null;
  state: 'loading' | 'failed' | 'ready';
  onRetry: () => void;
  onChanged: () => void;
  notify: (message: string) => void;
  onNewProject?: (() => void) | undefined;
  onNewEmployee?: (() => void) | undefined;
}

/** 工作台：概况一行、派活输入框、等你处理、员工现在在做什么、最近成果。 */
export function Desk({ overview, refreshKey, state, onRetry, onChanged, notify, onNewProject, onNewEmployee, initialGoal, initialProjectId, onDispatched }: DeskProps) {
  const handoffs = pendingHandoffs(overview);
  const inbox = (overview?.inbox ?? []).filter(task=>!handoffs.some(item=>item.taskId===task.id));
  const waiting = handoffs.length + inbox.filter(task=>task.handling?.actionableByMe!==false).length;
  const active = overview?.active ?? [];
  const recent = overview?.recent ?? [];
  const preview = overview?.preview;
  const recentResults = preview?.recentResults;
  const employees = overview?.employees ?? [];
  const projects = overview?.projects ?? [];
  const requireProject = overview?.dispatchableProjectIds !== undefined || overview?.projectRegistration !== undefined;
  const dispatchProjects = requireProject ? projects.filter((project) => overview?.dispatchableProjectIds?.includes(project.id)) : projects;
  const loading = state === 'loading';
  const online = employees.filter((employee) => employee.state === 'ready').length;
  const killSwitch = overview?.killSwitch ?? overview?.connections?.killSwitch;
  const canPrepare = !preview && state === 'ready' && !killSwitch && (!requireProject || (overview?.manageableProjectIds?.length ?? 0) > 0 || overview?.projectRegistration?.allowed === true);
  const anyReady = dispatchProjects.some((project) => projectReady(project, employees));
  const checklistProject = dispatchProjects.find((project) => overview?.manageableProjectIds?.includes(project.id) ?? true) ?? dispatchProjects[0];
  // 本地模式可以派只读评审与分析，只有完全没有项目或没有检出确认时才用清单替换派活框；缺验证命令等只提示。
  const reviewOnlyReady = !requireProject && dispatchProjects.some((project) => project.cloudAllowed &&
    employees.some((employee) => readyForProject(employee, project.id)));
  const showChecklist = canPrepare && !anyReady && !reviewOnlyReady && (!requireProject || dispatchProjects.length > 0 || projects.length === 0);
  const showReadinessHint = canPrepare && !anyReady && reviewOnlyReady;
  const dispatchHint = loading ? '正在读取工作台…' : state === 'failed' ? '工作台读取失败，重试后可以派活。' : killSwitch ? '紧急停用中，不能派新工作。' : undefined;

  return (
    <div className="v3-page v3-desk">
      <header className="v3-page-head">
        <h1>工作台</h1>
        {state === 'ready' && <span className="v3-muted" data-testid="desk-summary">
          {overview?.employeesFailed || preview ? '' : `${online} 名在线 · `}{active.length} 件进行中 · {waiting} 件等你
        </span>}
        {state === 'ready' && !preview && shellMode() === 'opt-in' &&
          <a className="v3-btn v3-try-workspace" href="#/v3?shell=3" target="_blank" rel="noopener"
            title="在新标签页打开，保留当前草稿">试用三栏工作台 <span aria-hidden="true">↗</span></a>}
      </header>
      {showChecklist && <ReadinessChecklist project={checklistProject} employees={employees} onNewProject={onNewProject} onNewEmployee={onNewEmployee} />}
      {showReadinessHint && checklistProject && <p className="v3-ask-hint" data-testid="readiness-hint">开发任务还需要配置必需的验证命令；现在可以先派评审或分析。 <a href={v3Link(`/p/${encodeURIComponent(checklistProject.id)}/run`)}>去配置</a></p>}
      {!preview && (!showChecklist || initialGoal !== undefined) && <AskBox initialGoal={initialGoal} initialProjectId={initialProjectId} projects={dispatchProjects} requireProject={requireProject} employees={employees} onChanged={() => { onDispatched?.(); onChanged(); }} notify={notify}
        disabledReason={dispatchHint ?? (requireProject && !dispatchProjects.length ? '当前没有可派活的项目。' : undefined)}
        preparationNeeded={showChecklist} />}
      {preview && <section className="v3-block" aria-label="指标">
        <div className="v3-block-head"><h3>指标</h3></div>
        <MetricsPanel refreshKey={refreshKey} preview />
      </section>}

      <InboxSections inbox={inbox} handoffs={handoffs} state={state} onRetry={onRetry} />

      <section className="v3-block">
        <div className="v3-block-head"><h3>员工现在在做什么</h3>{state === 'ready' && !overview?.employeesFailed && <span className="v3-muted">{employees.length} 名员工</span>}</div>
        <ListShell state={loading ? 'loading' : overview?.employeesFailed ? 'failed' : state === 'failed' ? 'failed' : employees.length ? 'ready' : 'empty'}
          error={overview?.employeesFailed ? '员工读取失败' : undefined} onRetry={onRetry} empty={<div className="v3-empty-guide"><p>{copy.empty.employees}。员工绑定项目后才能接活。</p>
            {onNewEmployee && <Button onClick={onNewEmployee}>新建员工</Button>}</div>} testId="desk-employees">
          <div className="v3-card-grid">
            {employees.map((employee) => (
              <EmployeeCard key={employee.id} employee={employee} sessions={active} inbox={inbox} recent={preview ? [] : recent} terminals={overview?.terminals} />
            ))}
          </div>
        </ListShell>
      </section>

      <section className="v3-block">
        <div className="v3-block-head"><h3>最近成果</h3></div>
        {preview ? <ListShell state={loading ? 'loading' : state === 'failed' ? 'failed' : recentResults?.length ? 'ready' : 'empty'}
          onRetry={onRetry} empty={recentResults === undefined ? '该预发快照未提供成果列表。' : '该预发快照暂无可查看的成果。'} testId="desk-recent">
          <ul className="v3-rows" data-testid="desk-preview-recent">
            {recentResults?.map((item) => {
              const projectName = projects.find((project) => project.id === item.projectId)?.name;
              return <li key={`${item.publicNumber}:${item.version}`}>
                <a className="v3-row" href={v3Link(`/w/${encodeURIComponent(item.publicNumber)}?delivery=${item.version}`)}>
                  <span className="v3-grow v3-ellipsis">
                    <span className="v3-row-title">{item.title}</span>
                    <span className="v3-subline">{item.publicNumber} · v{item.version} · {item.kind === 'coding' ? '开发成果' : '报告'}{projectName && ` · ${projectName}`}</span>
                  </span>
                  <PublishedDeliveryStatus status={item.status} />
                  <Time value={item.submittedAt} />
                </a>
              </li>;
            })}
          </ul>
        </ListShell> : <ListShell state={loading ? 'loading' : state === 'failed' ? 'failed' : recent.length ? 'ready' : 'empty'}
          onRetry={onRetry} empty={<div className="v3-empty-guide"><p>{copy.empty.recent}</p><p className="v3-tiny">成果通过审阅后出现在这里。</p></div>} testId="desk-recent">
          <ul className="v3-rows">
            {recent.slice(0, 8).map((item) => (
              <li key={item.id}>
                <a className="v3-row" href={v3Link(`/w/${encodeURIComponent(item.publicNumber)}`)}>
                  <Dot tone={toneOf(item.state, item.waitReason)} />
                  <span className="v3-grow v3-ellipsis">{item.title}</span>
                  <Chip tone={toneOf(item.state, item.waitReason) === 'ok' ? 'ok' : 'muted'}>{userStateLabelOf(item.state, item.waitReason)}</Chip>
                  <Time value={item.updatedAt} />
                </a>
              </li>
            ))}
          </ul>
        </ListShell>}
      </section>
      {!preview && <MetricsLine refreshKey={refreshKey} />}
    </div>
  );
}

const waitingSince = (item: V3SessionCard) => item.handling?.since ?? item.updatedAt;

/** 等我 / 等别人（T12）：按等待时长降序；超过阈值加琥珀标记。非企业模式没有处理人信息，全部算“等我”。 */
function InboxSections({ inbox, handoffs, state, onRetry }: {
  inbox: V3SessionCard[]; handoffs: HandoffInboxItem[]; state: DeskProps['state']; onRetry: () => void;
}) {
  const [othersOpen, setOthersOpen] = useState(false);
  const now = useNow();
  const sorted = [...inbox].sort((a, b) => Date.parse(waitingSince(a) ?? '') - Date.parse(waitingSince(b) ?? ''));
  const mine = sorted.filter((item) => item.handling?.actionableByMe !== false);
  const others = sorted.filter((item) => item.handling?.actionableByMe === false);
  const loading = state === 'loading';
  const row = (item: V3SessionCard) => {
    const since = waitingSince(item);
    const long = since ? now - Date.parse(since) > LONG_WAIT_MS : false;
    const handlers = item.handling && !item.handling.actionableByMe ? item.handling.handlers.map((handler) => handler.displayName).filter(Boolean).join('、') : '';
    return <li key={item.id}>
      <a className="v3-row" href={v3Link(`/w/${encodeURIComponent(item.publicNumber)}`)} data-testid={`inbox-${item.publicNumber}`}>
        <Dot tone={toneOf(item.state, item.waitReason)} />
        <span className="v3-grow v3-ellipsis">
          <span className="v3-row-title">{item.title}</span>
          <span className="v3-subline">{item.publicNumber} · {attentionText(item.attention ?? undefined, item.state, item.waitReason) ?? userStateLabelOf(item.state, item.waitReason)} · {item.employee.name}{handlers && ` · 等 ${handlers}`}</span>
        </span>
        {since ? <span className={long ? 'v3-wait v3-wait-long' : 'v3-wait'} data-testid={`inbox-wait-${item.publicNumber}`}>{waitText(since, now)}</span> : <Time value={item.updatedAt} />}
      </a>
    </li>;
  };
  const waitingForMe = mine.length + handoffs.length;
  return <>
    <section className="v3-block">
      <div className="v3-block-head"><h3>{others.length ? '等我' : '等你处理'}</h3>{state === 'ready' && <span className="v3-muted">{waitingForMe} 项</span>}</div>
      <ListShell state={loading ? 'loading' : state === 'failed' ? 'failed' : waitingForMe ? 'ready' : 'empty'}
        error={undefined} onRetry={onRetry} empty={copy.empty.inbox} testId="desk-inbox">
        <ul className="v3-rows" data-testid="desk-inbox-mine">
          {handoffs.map(item => <li key={'handoff-' + (item.handoffId??item.taskId)}>
            <a className="v3-row" href={v3Link('/w/' + encodeURIComponent(item.publicNumber) + '?handoff=1')}>
              <Dot tone="warn" />
              <span className="v3-grow v3-ellipsis">
                <span className="v3-row-title">{item.title}</span>
                <span className="v3-subline">{item.publicNumber} · 待接手 · {item.sender.displayName}</span>
              </span>
              <Time value={item.createdAt} />
            </a>
            <HandoffInboxAction item={item} reload={onRetry}/>
          </li>)}
          {mine.map(row)}
        </ul>
      </ListShell>
    </section>
    {state === 'ready' && others.length > 0 && <section className="v3-block" data-testid="desk-inbox-others">
      <div className="v3-block-head">
        <button type="button" className="v3-disclosure" aria-expanded={othersOpen} onClick={() => setOthersOpen(!othersOpen)}>
          <span aria-hidden="true">{othersOpen ? '▾' : '▸'}</span><h3>等别人</h3><span className="v3-muted">{others.length} 项</span>
        </button>
      </div>
      {othersOpen && <ul className="v3-rows">{others.map(row)}</ul>}
    </section>}
  </>;
}

function EmployeeCard({ employee, sessions, inbox, recent, terminals }: {
  employee: V3Employee; sessions: V3SessionCard[]; inbox: V3SessionCard[]; recent: V3SessionCard[]; terminals?: Overview['terminals'];
}) {
  const current = sessions.find((item) => item.employee.id === employee.id);
  const waiting = inbox.filter((item) => item.employee.id === employee.id).length;
  const lastDelivery = recent.find((item) => item.employee.id === employee.id);
  const terminal = terminals?.[employee.id];
  return (
    <div className="v3-card v3-employee-card" data-testid={`employee-card-${employee.id}`}>
      <div className="v3-employee-card-head">
        <Avatar name={employee.name} color={employee.color} id={employee.id} />
        <span className="v3-grow"><a className="v3-row-title v3-card-profile" href={v3Link(`/e/${encodeURIComponent(employee.id)}`)}>{employee.name}</a><span className="v3-subline">{employee.skillLabel || '未设定'}</span></span>
        {current && <Status tone={toneOf(current.state, current.waitReason)}>{userStateLabelOf(current.state, current.waitReason)}</Status>}
      </div>
      {current ? (
        <>
          <a className="v3-mini-terminal" href={v3Link(`/w/${encodeURIComponent(terminal?.sessionId ?? current.publicNumber)}`)} aria-label={`${employee.name} 的终端`}>
            {(terminal?.tail?.length ? terminal.tail.slice(-4) : ['等待最新输出…']).map((line, index) => (
              <span key={index} className="v3-term-line">{line.startsWith('$ ')
                ? <><span className="v3-term-prompt">$</span>{line.slice(1)}</>
                : line}</span>
            ))}
          </a>
          <div className="v3-subline">{current.publicNumber} · 沙箱按工作项拉取</div>
        </>
      ) : (
        <>
          <div className="v3-mini-idle">{employee.state === 'ready' ? hasReadyProject(employee) ? '空闲 · 值守中' : '暂不可派活' : employee.state === 'needs_setup' ? '工位未就绪' : '已停止'}</div>
          <div className="v3-subline" data-testid={`employee-waiting-${employee.id}`}>{waiting > 0 ? `有 ${waiting} 件在等你` : '现在没有等你处理的事'}</div>
          {lastDelivery && <div className="v3-subline v3-ellipsis" data-testid={`employee-last-${employee.id}`}>最近成果：{lastDelivery.title}</div>}
        </>
      )}
    </div>
  );
}

interface ReviewReference { iid: number; link?: { origin: string; target: ReviewTarget } }

/** Collect every review target in the goal; the caller must reject ambiguous or unverifiable targets. */
function reviewReferences(goal: string): { targets: ReviewReference[]; instruction: string } {
  const urls = /https?:\/\/[^\s<>()，。；！？]+/giu;
  const targets: ReviewReference[] = [];
  let instruction = goal;
  for (const [raw] of goal.matchAll(urls)) {
    const link = raw.replace(/[.,;:!?'"\])}]+$/u, '');
    if (!URL.canParse(link)) continue;
    const url = new URL(link);
    const match = /^\/(.+?)\/(pull|(?:-\/)?merge_requests)\/([1-9]\d*)(?:\/|$)/u.exec(url.pathname);
    if (!match || !Number.isSafeInteger(Number(match[3]))) continue;
    const iid = Number(match[3]);
    const provider = match[2] === 'pull' ? 'github' : 'gitlab';
    targets.push({ iid, link: { origin: url.origin, target: { provider, repository: match[1]!, iid } } });
    instruction = instruction.replace(raw, '');
  }
  for (const match of goal.replace(urls, '').matchAll(/(?:\bPR\s*#?\s*|\bMR\s*!?\s*|合并请求\s*[#!]?\s*|!)([1-9]\d*)\b/giu)) {
    if (!Number.isSafeInteger(Number(match[1]))) continue;
    targets.push({ iid: Number(match[1]) });
    instruction = instruction.replace(match[0], '');
  }
  return { targets, instruction: instruction.trim() };
}

/** 派活输入框：自动指派 / 选人 / 项目 / ⌘+Enter 发送。 */
function AskBox({ initialGoal, initialProjectId, projects, requireProject, employees, onChanged, notify, disabledReason, preparationNeeded }: {
  initialGoal?: string;
  initialProjectId?: string;
  projects: Project[];
  requireProject: boolean;
  employees: V3Employee[];
  onChanged: () => void;
  notify: (message: string) => void;
  disabledReason?: string;
  preparationNeeded: boolean;
}) {
  const [goal, setGoal] = useState(initialGoal ?? '');
  const [proposal, setProposal] = useState<TaskCard>();
  const [selectedIds, setSelected] = useState<string[]>([]);
  const [chosenProject, setProject] = useState(initialProjectId ?? '');
  const { run, busy, error: actionError, clear } = useAction('派活失败');
  const textarea = useRef<HTMLTextAreaElement | null>(null);

  const projectId = projects.some((project) => project.id === chosenProject) ? chosenProject : projects.length === 1 ? projects[0]!.id : '';
  const project = projects.find((item) => item.id === projectId);
  const parsed = requireProject ? undefined : reviewReferences(goal);
  const iids = [...new Set(parsed?.targets.map((target) => target.iid) ?? [])];
  const reference = parsed && iids.length ? { iid: iids[0]!, instruction: parsed.instruction } : undefined;
  const instruction = reference?.instruction ?? goal.trim();
  const onlyRead = suggestsCodeAnalysis(instruction);
  const staged = analysisThenBuild(instruction);
  const draft = onlyRead || requestsDiffOnly(instruction) || staged;
  const workKind = onlyRead ? 'analysis' : requireProject ? 'code' : reference && !instruction ? 'review' : inferWorkKind(instruction);
  const term = changeRequestTerm(project?.codeHostKind);
  const links = parsed?.targets.flatMap(reference => reference.link ? [reference.link] : []) ?? [];
  const provider = project?.codeHostKind;
  const repository = project && (provider === 'github' || provider === 'gitlab') ? registeredReviewRepository(project, provider) : undefined;
  const reviewProblem = workKind !== 'review' ? undefined
    : !reference ? withTerm(`请填写 ${term} 链接或编号。`)
      : iids.length > 1 ? `识别到多个评审目标（${iids.join('、')}），请只保留一个。`
        : links.length && !repository ? withTerm(`无法核对链接所属仓库，请改用编号写法，例如 ${term} ${reference.iid}。`)
          : repository && links.some(link => link.target.provider !== provider || (repository.origin && link.origin !== repository.origin) ||
            !matchesReviewRepository(link.target, repository.repository)) ? withTerm(`请使用所选项目的 ${term} 链接。`)
            : undefined;
  const ready = employees.filter((employee) => projectId ? readyForProject(employee, projectId) : !requireProject && hasReadyProject(employee));
  const selected = selectedIds.filter((id) => ready.some((employee) => employee.id === id));
  const disabled = Boolean(disabledReason);
  const needsCheckoutConfirmation = project?.cloudAllowed === false && (draft || requireProject || workKind === 'code' || workKind === 'review');
  const reviewReady = workKind !== 'review' || !reviewProblem;
  const incompatible = draft && (selected.length>1 || (staged && !onlyRead && selected.length>0));
  const canSend = goal.trim().length > 0 && !busy && !disabled && !preparationNeeded && !needsCheckoutConfirmation && reviewReady && (!(requireProject || draft) || Boolean(projectId)) && !incompatible;

  const send = async () => {
    if (!canSend) return;
    await run(async () => {
      if (draft) {
        const { id } = await chatApi.create(projectId);
        const card = await cardApi.generate(id, goal.trim(), { repositoryAnalysis: onlyRead, designFirst: staged && !onlyRead, preferredEmployeeId: selected[0] });
        if (card.state !== 'proposed') throw new Error('暂时没有整理好任务卡，请稍后重试。未启动任务。');
        setProposal(card);
        return;
      }
      const mergeRequestIid = workKind === 'review' ? reference?.iid : undefined;
      const result = await api.createSession({
        goal: goal.trim(), ...(projectId ? { projectId } : {}),
        workKind,
        ...(selected.length >= 1 ? { employeeId: selected[0] } : {}),
        ...(selected.length > 1 ? { memberEmployeeIds: selected.slice(1) } : {}),
        ...(mergeRequestIid ? { mergeRequestIid } : {}),
        ...(workKind === 'review' && links[0] ? { reviewTarget: links[0].target } : {}),
      });
      setGoal('');
      setSelected([]);
      notify('已派活');
      location.hash = v3Link(`/w/${encodeURIComponent(result.task.publicNumber ?? result.task.id)}`);
      onChanged();
    });
  };

  const start = async (card:TaskCard) => run(async()=>{
    const result = await cardApi.start(card);
    setProposal(undefined); setGoal(''); setSelected([]);
    location.hash = v3Link('/w/' + encodeURIComponent(result.taskId));
    onChanged();
  });

  return (
    <div className={`v3-ask${disabled ? ' v3-ask-disabled' : ''}`} data-testid="ask-box">
      <textarea ref={textarea} value={goal} disabled={disabled} placeholder={requireProject ? '描述要交付的开发任务' : '一句话说清要做什么；⌘/Ctrl + Enter 发送'} rows={2}
        onChange={(event) => setGoal(event.target.value)}
        onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void send(); } }} />
      <div className="v3-ask-row">
        <div className="v3-ask-people" role="group" aria-label="指派给">
          <button type="button" className={`v3-person${selected.length === 0 ? ' v3-person-active' : ''}`}
            aria-pressed={selected.length === 0} data-testid="assignee-auto" onClick={() => setSelected([])}>
            自动指派
          </button>
          {ready.map((employee) => (
            <button key={employee.id} type="button" className={`v3-person${selected.includes(employee.id) ? ' v3-person-active' : ''}`}
              aria-pressed={selected.includes(employee.id)}
              onClick={() => setSelected(selected.includes(employee.id) ? selected.filter((id) => id !== employee.id) : requireProject ? [employee.id] : [...selected, employee.id])}>
              <Avatar name={employee.name} color={employee.color} id={employee.id} />
              {employee.name}
            </button>
          ))}
        </div>
        <select className="v3-select" aria-label="项目" value={projectId} onChange={(event) => { setProject(event.target.value); setSelected([]); }}>
          {projects.length !== 1 && <option value="">选择项目</option>}
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <Button kind="primary" onClick={() => void send()} disabled={!canSend}>{draft ? onlyRead ? '起草只读分析' : '生成任务卡' : selected.length > 1 ? '交给他们' : '发送'}</Button>
        {!proposal && <InlineError message={actionError} onRetry={canSend ? send : undefined} onDismiss={clear} />}
      </div>
      {proposal && <Dialog open size="md" title="确认任务范围" onClose={()=>{ if (!busy) {setProposal(undefined); clear();} }}>
        <p>{project?.name} · <strong>{proposal.workType==='analysis' ? '只读分析，不修改代码' :
          proposal.diffOnly ? '仅交付代码差异，不推送' : '按项目权限和执行计划，可能推送分支或创建合并请求'}</strong></p>
        {proposal.latestBranch && <p>开工时核对 GitHub 最新主分支 {project?.baseBranch}。无法确认时暂停。</p>}
        <p>{proposal.requestText}</p>
        <ol>{proposal.acceptance.map((item,i)=><li key={i}>{item}</li>)}</ol>
        {proposal.assignments.filter(a=>a.employeeId || a.problem).map(a=><p key={a.stage}>
          {a.stage==='design' ? proposal.workType==='analysis'?'分析':'先出方案' : a.stage==='build'?'开发':'交叉检查'} · {a.problem ?? employees.find(e=>e.id===a.employeeId)?.name}</p>)}
        <InlineError message={actionError} onDismiss={clear}/>
        <div className="v3-hstack">
          <Button disabled={busy} onClick={()=>{setProposal(undefined);clear();}}>返回修改</Button>
          <Button kind="primary" disabled={busy || proposal.projectId!==project?.id || proposal.assignments.some(a=>!!a.problem)}
            onClick={()=>void start(proposal)}>{proposal.workType==='analysis'?'开始只读分析':'开始任务'}</Button>
        </div>
      </Dialog>}
      {workKind === 'review' && <div className="v3-ask-hint" role="status">{reviewProblem ?? withTerm(`已识别 ${term} 编号 ${reference!.iid}`)}</div>}
      <div className="v3-ask-hint">{disabledReason ?? (draft && !needsCheckoutConfirmation ? !projectId ? '请先选择项目' : incompatible ? '请切换到自动指派，在任务卡里核对分工。' :
        onlyRead ? '只读分析，不修改代码。确认任务卡后才会查看代码。' : '先核对任务范围与交付方式，确认后才会开工。'
        : needsCheckoutConfirmation ? <a href={v3Link(`/p/${encodeURIComponent(projectId)}/run`)}>派活前，请由项目负责人确认代码检出</a>
        : requireProject ? '选择项目后，可自动指派或指定一名员工完成开发任务。' : selected.length > 1 ? `多选组队协作（${selected.length} 名成员：主责 ${ready.find((e) => e.id === selected[0])?.name ?? ''}，各自独立沙箱）。` : selected.length === 1 ? `交给 ${ready.find((employee) => employee.id === selected[0])?.name ?? ''}；继续点选其他员工可组队协作。` : '不选人时由平台按能力、项目和在线状态自动指派；多选可组队协作。')}</div>
    </div>
  );
}
