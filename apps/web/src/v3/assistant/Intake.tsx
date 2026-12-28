import { useEffect, useState, type RefObject } from 'react';
import type { PersonalCreate, PersonalItem, PersonalSource, PersonalTask } from '@starmeta-ai/contracts/rd/browser';
import { rd } from '../http';
import type { Overview } from '../types';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { assistantApi, assistantLink, localTime, type TaskRef } from './route';

export type Projects = NonNullable<Overview['projects']>;
export type NewItem = Omit<PersonalCreate, 'requestId'>;
const sample: PersonalSource & { title: string } = {
  title: '周五能演示批量导入吗？',
  text: [
    '小陈：重复导入已经修好了，自动检查都通过了。',
    '我：我周四 16 点前给出演示结论。',
    '小陈：我来补第二次导入的复测记录。',
    '产品：能否调研一下同类产品如何处理重复导入？',
  ].join('\n'),
  previous: '只有同一文件第二次导入新增 0 行，才可以演示。',
  goal: '本季度全量用户批量导入成功率从 97% 提至 99%。',
};

export function TaskPicker({ projects, initial, onPick, onSelection }: {
  projects: Projects; initial?: TaskRef; onPick: (task: TaskRef | undefined) => void;
  onSelection?: (task: TaskRef | undefined) => void;
}) {
  const [project, setProject] = useState(initial?.projectId ?? '');
  const [id, setId] = useState(initial?.id ?? '');
  const [tasks, setTasks] = useState<PersonalTask[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const available = projects.some(p => p.id === project);
  const preset = project === initial?.projectId ? initial?.id : undefined;
  const selected = available && tasks?.find(row => row.projectId === project && row.id === id);
  // Keep the choice across navigation, but only allow a freshly verified task in a submission.
  useEffect(() => {
    onSelection?.(project && id ? { projectId: project, id } : undefined);
  }, [project, id, onSelection]);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    setFailed(false);
    setTasks(undefined);
    const query = new URLSearchParams({ projectId: project });
    if (preset) query.set('taskId', preset);
    void rd<{ tasks: PersonalTask[] }>(assistantApi + '/tasks?' + query, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setTasks(preset ? value.tasks : value.tasks.slice(0, 60)); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [project, available, retry, preset]);
  useEffect(() => {
    onPick(selected ? { id: selected.id, projectId: selected.projectId } : undefined);
  }, [selected, onPick]);

  return <div className="pa-grid">
    <label>项目
      <select value={project} onChange={e => { setId(''); setTasks(undefined); setProject(e.target.value); }}>
        <option value="">不关联项目</option>
        {!available && project && <option value={project}>原项目不可见</option>}
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
    <label>工作项
      <select disabled={!available || !tasks?.length} value={selected ? id : ''} onChange={e => setId(e.target.value)}>
        <option value="">{!project ? '请先选择项目' : !available || failed ? '暂不可用' : !tasks ? '正在加载…' : tasks.length ? '请选择工作项' : '没有可选工作项'}</option>
        {available && tasks?.map(t => <option key={t.id} value={t.id}>{t.publicNumber} · {t.title}</option>)}
      </select>
    </label>
    {available && failed && <p className="pa-span" role="alert">读取工作项失败。<button type="button" className="pa-text" onClick={() => setRetry(n => n + 1)}>重新加载</button></p>}
    {available && !preset && !!tasks?.length && <p className="pa-span pa-small">这里最多显示最近 60 项。更早的工作项可从工作详情或回放点「帮我盯住」。</p>}
    {project && (!available || (tasks && id && !selected)) && <p className="pa-span" role="alert">原工作项不可见，请重新选择。</p>}
    {selected && <p className="pa-span pa-small">只读核对 {selected.publicNumber}，不会给项目发消息或修改工作项。</p>}
  </div>;
}

const blank = { title: '', text: '', previous: '', goal: '' };

export type DiscoveryDraft = Pick<typeof blank, 'title' | 'text'>;
export type FollowupDraft = { source: typeof blank; selection?: TaskRef };
export type FollowupMemory = RefObject<FollowupDraft | null>;

export function Intake({ projects, initial, existing, submit, resume, busy, error, draft, memory }: {
  draft?: DiscoveryDraft;
  memory?: FollowupMemory;
  resume: (item:PersonalItem,dueAt:string) => void;
  projects: Projects; initial?: TaskRef; existing: PersonalItem[]; submit: (value: NewItem) => void; busy: boolean; error: string;
}) {
  const [saved] = useState(() => memory?.current);
  const [source, setSource] = useState(() => saved?.source ?? { ...blank, ...draft });
  const [selection, select] = useState(saved?.selection);
  useEffect(() => {
    if (memory) memory.current = selection || Object.values(source).some(Boolean) ? { source, selection } : null;
  }, [source, selection, memory]);
  const [task, pick] = useState<TaskRef>();
  const [confirmed, setConfirmed] = useState<string>();
  const [due,setDue]=useState(()=>localTime(Date.now()+86_400_000));
  const field = (name: keyof typeof blank) => ({
    value: source[name],
    onChange: (e: { target: { value: string } }) => setSource(s => ({ ...s, [name]: e.target.value })),
  });
  const text = source.text.trim();
  const title = source.title.trim() || text.split('\n')[0]?.slice(0, 60);
  const useTask = task && projects.some(p => p.id === task.projectId);
  const matches = existing.filter(item =>
    (title && item.title === title) || (useTask && item.task?.projectId === task.projectId && item.task.id === task.id));
  const matchKey = JSON.stringify([task?.projectId, task?.id, matches.map(item => item.id).sort()]);
  const needsChoice = matches.length > 0 && confirmed !== matchKey;
  // Let people fix oversized pasted notes. Native maxlength silently loses the end of a transcript.
  const tooLong = source.text.length > 32000 || source.previous.length > 4000 || source.goal.length > 1000;
  const ready = !!(text || useTask) && (!selection || useTask) && !tooLong && !needsChoice;
  const quick=initial && useTask;
  const linked=useTask ? matches.filter(item=>item.task?.id===task.id && item.task.projectId===task.projectId) : [];
  const watching=linked.find(item=>item.state==='watching');
  const reuse=needsChoice && linked.length===1 && !Object.values(source).some(Boolean) ? linked[0] : undefined;
  const end=Date.parse(due);
  const validEnd=Number.isFinite(end) && end>Date.now() && end<=Date.now()+366*86_400_000 && localTime(end)===due;
  const create = (watch=false) => {
    if (busy || (watch && (!validEnd || !quick || watching))) return;
    if (watch && reuse) return resume(reuse,new Date(end).toISOString());
    if (!ready) return;
    submit({
      title: title || (watch?'跟进工作项交付情况':'核对工作项交付情况'),
      text,
      ...(watch?{watch:{dueAt:new Date(end).toISOString()}}:{}),
      previous: source.previous.trim() || undefined,
      goal: source.goal.trim() || undefined,
      task: useTask ? task : undefined,
    });
  };

  return <form className="pa-intake" onSubmit={e=>{e.preventDefault();create();}}>
    <fieldset disabled={busy}>
      <div className="pa-row pa-between">
        <h2>想让我核对什么？</h2>
        {!initial && !Object.values(source).some(Boolean) && <button type="button" className="pa-text" onClick={() => setSource({ ...blank, ...sample })}>
          <WorkspaceIcon name="write" size={15}/>填入示例</button>}
      </div>
      <p className="pa-muted">{draft ? '这是主动探索的建议草稿。请先核对内容，点击「核对一次」后才会提交给助理。' :
        '贴一段讨论，或选一个工作项。我会找出待核实的说法，准备下一步和答复草稿。'}</p>
      {initial && <TaskPicker projects={projects} initial={initial} onPick={pick}/>}
      {quick && <section className="pa-draft pa-quick-watch" aria-label="核对方式">
        {watching ? <a className="pa-text" href={assistantLink(watching.id)}>已在跟进，查看原事项或改期</a> : <>
          <label>持续跟进至（本地时间）
            <input type="datetime-local" value={due} onChange={e=>setDue(e.target.value)}/>
          </label>
          {!validEnd && <span role="alert">请选择未来一年内的有效时间。</span>}
          <p className="pa-small">确认后立即核对，交付版本或验收依据变化时在「我的助理」提醒你。约每 30 分钟复查，随时可停。</p>
          {reuse && <p>将继续已有事项「{reuse.title}」，保留原材料。</p>}
        </>}
        <div className="pa-row pa-submit">
          <button type="submit" className="pa-btn" disabled={!ready}>核对一次</button>
          {!watching && <button type="button" className="pa-btn pa-primary" disabled={(!ready&&!reuse)||!validEnd}
            onClick={()=>create(true)}>{busy?'正在核对…':reuse?'继续跟进已有事项':'确认持续跟进'}</button>}
        </div>
        <p className="pa-small">「核对一次」只看当前内容，不会开启跟进。</p>
        {error && <p role="alert">{error}</p>}
      </section>}
      <label>事项标题
        <input {...field('title')} maxLength={120} placeholder="例如，周五能否演示批量导入？"/>
      </label>
      <label><span className="pa-row pa-between">{draft ? '探索建议' : '会议摘录'}<small>{source.text.length.toLocaleString()} / 32,000</small></span>
        <textarea {...field('text')} aria-label={draft ? '探索建议' : '会议摘录'} rows={6}
          placeholder={task ? '选好工作项即可核对，也可以补上会议中的说法。' : '粘贴获准使用的内容。建议标明说话人，用“我”标出自己的发言。'}/>
      </label>
      <div className="pa-grid">
        <label>上次结论（选填）<textarea {...field('previous')} rows={2} placeholder="上次约定的前提、验收条件…"/></label>
        <label>关联目标 KR（选填）<textarea {...field('goal')} rows={2} placeholder="目标值、周期、统计范围…"/></label>
      </div>
      {!initial && projects.length > 0 && <details className="pa-pick" open={saved?.selection ? true : undefined}>
        <summary>关联工作项（选填）</summary>
        <TaskPicker projects={projects} initial={saved?.selection} onSelection={select} onPick={pick}/>
      </details>}
      {needsChoice && <section className="pa-draft">
        <div className="pa-row pa-between">
          <h3 role="status">找到 {matches.length} 条同名或关联同一工作项的未结束事项</h3>
          <button className="pa-btn" type="button" onClick={() => setConfirmed(matchKey)}>仍要另建</button>
        </div>
        <p className="pa-small">如果是同一件事，请先复制新摘录，再打开已有事项点「补充材料」。本次填写的内容不会自动合并。</p>
        {matches.map(item => <div key={item.id} className="pa-row pa-between">
          <span>{item.title} <small>{item.task && item.task.publicNumber + ' · '}{new Date(item.updatedAt).toLocaleString('zh-CN')}</small></span>
          <a className="pa-text" href={assistantLink(item.id)}>继续补充已有事项</a>
        </div>)}
      </section>}
      {tooLong && <p role="alert">请缩短材料。会议摘录最多 32,000 字，上次结论最多 4,000 字，目标最多 1,000 字。</p>}
      {error && !quick && <p role="alert">{error}</p>}
      {!quick && <div className="pa-row pa-between pa-submit">
        <p className="pa-small">{task ? '只核对本次材料和已选工作项。' : '只核对本次材料。'}持续跟进需要另行开启。</p>
        <button type="submit" className="pa-btn pa-primary" disabled={!ready}>{busy ? '正在核对…' : '核对一次'}</button>
      </div>}
    </fieldset>
  </form>;
}
