import { useEffect, useId, useRef, useState } from 'react';
import { post, rd, RdApiError } from '../../studio/api';
import { changeRequestTerm, v3Link, type CodeHostKind } from '../copy';
import { Button, Chip, InlineError, ListShell, Section, useAction } from '../ui';

export interface GrowthProject { id: string; name: string; codeHostKind?: CodeHostKind }
interface GrowthItem { id: string; at: string; kind: string; memoryId: string; revision: number; taskId: string | null }
interface GrowthPage { items: GrowthItem[]; nextBefore: string | null }
interface MemoryDetail {
  id: string; text: string | null; state: 'proposed' | 'active' | 'forgotten' | 'purged'; version: number; revision: number;
  scope: 'project' | 'employee'; purgePending: boolean; sourceTaskId: string | null; sourceDeliveryVersion: number | null;
  stats: { numerator: number; denominator: number; rate: number | null; revision: number };
  canConfirm: boolean; canForget: boolean; canRequestWriteback: boolean; canReviewWriteback: boolean; currentActorId: string;
}
interface Proposal {
  id: string;
  status: 'generating' | 'awaiting_review' | 'rejected' | 'publishing' | 'published' | 'needs_review' | 'reconciliation_needed';
  version: number; memoryRevision: number; requestedBy: string; externalRef: string | null;
  previewAvailable: boolean; patchDigest: string | null; reasonCode: string | null;
}

const activityLabels: Record<string, string> = {
  'lesson.proposed': '从审阅提取经验', 'memory.confirm': '经验已确认', 'memory.used': '工作项引用经验',
  'memory.correct': '经验已纠正', 'memory.forget': '经验已遗忘', 'lesson.recurred': '登记同类返工',
  'proposal.requested': '发起仓库写回', 'proposal.awaiting_review': '写回待审阅',
  'proposal.rejected': '写回已退回', 'proposal.publishing': '写回发布中', 'proposal.published': '写回已发布',
  'proposal.needs_review': '写回需重新审阅', 'proposal.reconciliation_needed': '写回待对账',
};
const proposalLabels: Record<Proposal['status'], string> = {
  generating: '待生成预览', awaiting_review: '待审阅', rejected: '已退回', publishing: '发布中',
  published: '已发布', needs_review: '需重新审阅', reconciliation_needed: '待对账',
};
const reasons: Record<string, string> = {
  baseline_changed: '项目基线已变化', binding_changed: '仓库绑定已变化', authorization_revoked: '项目授权已变化',
  memory_changed: '经验修订或有效状态已变化', external_unknown: '远端回执待确认', receipt_mismatch: '远端回执与冻结内容不一致',
};
const memoryStates = { proposed: '待确认', active: '已生效', forgotten: '已遗忘', purged: '已清除' };
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败';
const memoryPath = (memoryId: string) => `/api/memories/${encodeURIComponent(memoryId)}`;
const taskLink = (taskId: string, version?: number | null) =>
  v3Link(`/w/${encodeURIComponent(taskId)}${version ? `?delivery=${version}` : ''}`);

export function GrowthPanel({ employeeId, projects, notify }: {
  employeeId: string; projects: readonly GrowthProject[]; notify: (message: string) => void;
}) {
  const projectSelect = useId();
  const [chosen, setChosen] = useState('');
  const project = projects.find(({ id }) => id === chosen) ?? projects[0];
  if (!project) return <Section title="成长"><p className="v3-muted">没有可查看成长记录的项目。</p></Section>;
  return (
    <Section title="成长" actions={projects.length > 1 && (
      <label htmlFor={projectSelect}>项目 <select id={projectSelect} value={project.id} onChange={(event) => setChosen(event.target.value)}>
        {projects.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select></label>
    )}>
      <ProjectGrowth key={employeeId + '/' + project.id} employeeId={employeeId} project={project} notify={notify} />
    </Section>
  );
}

function ProjectGrowth({ employeeId, project, notify }: { employeeId: string; project: GrowthProject; notify: (message: string) => void }) {
  const projectId = project.id;
  const [page, setPage] = useState<GrowthPage | 'loading' | 'failed'>('loading');
  const [selected, setSelected] = useState<GrowthItem | null>(null);
  const [reload, setReload] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  function query(before?: string) {
    const params = new URLSearchParams({ projectId });
    if (before) params.set('before', before);
    return `/api/employees/${encodeURIComponent(employeeId)}/growth?${params}`;
  }

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setPage('loading');
    setLoadingMore(false);
    setMoreError(null);
    rd<GrowthPage>(`/api/employees/${encodeURIComponent(employeeId)}/growth?${new URLSearchParams({ projectId })}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setPage(result); })
      .catch(() => { if (!controller.signal.aborted) setPage('failed'); });
    return () => controller.abort();
  }, [employeeId, projectId, reload]);

  async function next() {
    if (typeof page === 'string' || !page.nextBefore || loadingMore) return;
    const signal = request.current?.signal;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const nextPage = await rd<GrowthPage>(query(page.nextBefore), { signal });
      if (!signal?.aborted) setPage({ items: [...page.items, ...nextPage.items], nextBefore: nextPage.nextBefore });
    } catch (error) {
      if (!signal?.aborted) {
        if (error instanceof RdApiError && [401, 403, 404].includes(error.status)) {
          setPage('failed');
          setSelected(null);
        } else {
          setMoreError(message(error));
        }
      }
    } finally { if (!signal?.aborted) setLoadingMore(false); }
  }

  const refresh = () => setReload((value) => value + 1);
  if (typeof page === 'string') return <ListShell state={page === 'failed' ? 'failed' : 'loading'} onRetry={refresh}>{null}</ListShell>;
  return (
    <div className="v3-stack">
      {page.items.length === 0 ? <p className="v3-muted">这个项目还没有成长记录。</p> : (
        <ol className="v3-rows" aria-label="成长时间线">
          {page.items.map((item) => (
            <li className="v3-row" key={item.id}>
              <div className="v3-grow"><div>{activityLabels[item.kind] ?? '经验记录已更新'}</div>
                <time className="v3-tiny" dateTime={item.at}>{date.format(new Date(item.at))}</time></div>
              <Button kind={selected?.id === item.id ? 'primary' : 'ghost'} onClick={() => setSelected(item)}>查看经验</Button>
              {item.taskId && <a href={taskLink(item.taskId)}>来源工作项</a>}
            </li>
          ))}
        </ol>
      )}
      {moreError && <p role="alert" className="v3-error">{moreError}</p>}
      {page.nextBefore && <Button disabled={loadingMore} onClick={() => void next()}>{loadingMore ? '加载中…' : '加载较早记录'}</Button>}
      {selected && <GrowthMemory key={selected.id} item={selected} project={project} notify={notify} onChanged={refresh} />}
    </div>
  );
}

function GrowthMemory({ item, project, notify, onChanged }: { item: GrowthItem; project: GrowthProject; notify: (message: string) => void; onChanged: () => void }) {
  const projectId = project.id;
  const [record, setRecord] = useState<{ memory: MemoryDetail; writebackAvailable: boolean } | 'loading' | 'failed'>('loading');
  const confirm = useAction();
  const forget = useAction();
  const busy = confirm.busy || forget.busy;
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setRecord('loading');
    const params = new URLSearchParams({ projectId, revision: String(item.revision) });
    rd<{ memory: MemoryDetail; writebackAvailable: boolean }>(memoryPath(item.memoryId) + '/growth?' + params, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setRecord(result); })
      .catch(() => { if (!controller.signal.aborted) setRecord('failed'); });
    return () => controller.abort();
  }, [item.memoryId, item.revision, projectId, reload]);

  const refresh = () => setReload((value) => value + 1);
  if (typeof record === 'string') return <ListShell state={record === 'failed' ? 'failed' : 'loading'} onRetry={refresh}>{null}</ListShell>;
  const { memory } = record;
  const change = async (action: 'confirm' | 'forget') => {
    try {
      await post(memoryPath(memory.id) + '/growth/decision', { projectId, action, expectedVersion: memory.version });
      notify(action === 'confirm' ? '项目经验已生效' : '项目经验已遗忘');
      refresh();
      onChanged();
    } catch (error) {
      if (error instanceof RdApiError && [401, 403, 404, 409].includes(error.status)) refresh();
      throw error;
    }
  };
  const confirmMemory = () => { void confirm.run(() => change('confirm')); };
  const forgetMemory = () => { void forget.run(() => change('forget')); };
  const { numerator, denominator, rate, revision } = memory.stats;
  return (
    <Section title="经验详情" actions={<Chip tone={memory.state === 'active' ? 'ok' : 'muted'}>{memory.purgePending ? '正在清除' : memoryStates[memory.state]}</Chip>}>
      <div className="v3-stack">
        {memory.text && <p className="v3-wrap">{memory.text}</p>}
        {memory.sourceTaskId && <a href={taskLink(memory.sourceTaskId, memory.sourceDeliveryVersion)}>
          查看最初的{memory.sourceDeliveryVersion ? ` v${memory.sourceDeliveryVersion} 成果` : '工作项'}
        </a>}
        <p>修订 v{revision} 的同类返工 {numerator}/{denominator}
          {rate === null ? ' · 少于 5 个已审阅工作项，暂不显示比例' : ` · ${new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 }).format(rate)}`}
        </p>
        {(memory.canConfirm || memory.canForget) && <div className="v3-work-actions">
          {memory.canConfirm && <>
            <Button kind="primary" disabled={busy} onClick={confirmMemory}>确认生效</Button>
            <InlineError message={confirm.error} onRetry={busy ? undefined : confirmMemory} onDismiss={confirm.clear} />
          </>}
          {memory.canForget && <>
            <Button kind="ghost" disabled={busy} onClick={forgetMemory}>{memory.state === 'proposed' ? '不采用' : '遗忘'}</Button>
            <InlineError message={forget.error} onRetry={busy ? undefined : forgetMemory} onDismiss={forget.clear} />
          </>}
        </div>}
        {record.writebackAvailable && memory.scope === 'project' && (
          <GrowthProposals memory={memory} project={project} notify={notify} onChanged={onChanged} />
        )}
      </div>
    </Section>
  );
}

function GrowthProposals({ memory, project, notify, onChanged }: {
  memory: MemoryDetail; project: GrowthProject; notify: (message: string) => void; onChanged: () => void;
}) {
  const projectId = project.id;
  const [items, setItems] = useState<Proposal[] | 'loading' | 'failed'>('loading');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ id: string; patch: string; patchDigest: string } | null>(null);
  const path = memoryPath(memory.id) + '/repository-proposals';
  const query = new URLSearchParams({ projectId }).toString();
  const refresh = () => setReload((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setItems('loading');
    setPreview(null);
    rd<{ proposals: Proposal[] }>(path + '?' + query, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setItems(value.proposals); })
      .catch(() => { if (!controller.signal.aborted) setItems('failed'); });
    return () => controller.abort();
  }, [path, query, reload]);

  function clearError(key: string) {
    setErrors((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }

  async function run(key: string, operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await operation();
      clearError(key);
    } catch (error) {
      setErrors((previous) => ({ ...previous, [key]: message(error) }));
      if (error instanceof RdApiError && [401, 403, 404, 409].includes(error.status)) refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  // 权限或版本变化会重新读取列表，错误按提案和操作保留到用户关闭或重试成功。
  function actionButton(key: string, label: string, operation: () => Promise<void>, kind: 'default' | 'ghost' | 'primary' = 'default') {
    const execute = () => { void run(key, operation); };
    return <>
      <Button kind={kind} disabled={busy} onClick={execute}>{label}</Button>
      <InlineError message={errors[key] ?? null} onRetry={busy ? undefined : execute} onDismiss={() => clearError(key)} />
    </>;
  }

  async function write(operation: () => Promise<unknown>, success: string) {
    await operation();
    notify(success);
    refresh();
    onChanged();
  }

  async function readPreview(item: Proposal) {
    if (preview?.id === item.id) { setPreview(null); return; }
    try {
      const result = await rd<{ patch: string; patchDigest: string }>(path + '/' + encodeURIComponent(item.id) + '/preview?' + query);
      setPreview({ ...result, id: item.id });
    } catch (error) {
      setPreview(null);
      throw error;
    }
  }

  return <Section title="仓库写回" actions={<Button kind="ghost" disabled={busy} onClick={refresh}>刷新提案</Button>}>
    <div className="v3-stack">
      {memory.canRequestWriteback && actionButton('request', '申请写回', () => write(
        () => post(path, { projectId, memoryRevision: memory.revision }), '已请求生成写回预览',
      ))}
      {typeof items === 'string' ? <ListShell state={items === 'failed' ? 'failed' : 'loading'} onRetry={refresh}>{null}</ListShell> : (
        items.length === 0 ? <p className="v3-muted">这条经验还没有写回提案。</p> : (
          <ul className="v3-rows">{items.map((item) => {
            const visible = preview?.id === item.id && preview.patchDigest === item.patchDigest ? preview : null;
            const review = memory.canReviewWriteback && item.requestedBy !== memory.currentActorId && item.status === 'awaiting_review';
            const decide = (decision: 'approve' | 'reject') => write(
              () => post(path + '/' + encodeURIComponent(item.id) + '/decision', { projectId, decision, expectedVersion: item.version }),
              decision === 'approve' ? '写回决定已提交' : '写回提案已退回',
            );
            return <li key={item.id} className="v3-stack">
              <div className="v3-row">
                <div className="v3-grow"><Chip tone={item.status === 'published' ? 'ok' : 'muted'}>{proposalLabels[item.status]}</Chip>
                  <span className="v3-tiny"> 经验修订 v{item.memoryRevision}</span>
                  {review && !item.previewAvailable && <p className="v3-tiny">预览待核验，暂不可批准。</p>}
                  {item.reasonCode && <p className="v3-tiny">{reasons[item.reasonCode] ?? '需检查写回回执'}</p>}
                  {item.status === 'published' && item.externalRef && <div className="v3-wrap">已确认的 {changeRequestTerm(project.codeHostKind)} 编号 {item.externalRef}</div>}
                </div>
                <div className="v3-work-actions">
                  {item.previewAvailable && actionButton(item.id + ':preview', visible ? '收起差异' : '查看冻结差异', () => readPreview(item), 'ghost')}
                  {review && visible && actionButton(item.id + ':approve', '批准写回', () => decide('approve'), 'primary')}
                  {review && !visible && <InlineError message={errors[item.id + ':approve'] ?? null} onDismiss={() => clearError(item.id + ':approve')} />}
                  {review && actionButton(item.id + ':reject', '退回提案', () => decide('reject'), 'ghost')}
                </div>
              </div>
              {visible && <pre tabIndex={0} aria-label="冻结写回差异" className="v3-code-line"><code>{visible.patch}</code></pre>}
            </li>;
          })}</ul>
        )
      )}
    </div>
  </Section>;
}
