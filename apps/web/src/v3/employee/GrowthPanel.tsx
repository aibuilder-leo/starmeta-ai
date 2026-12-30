import { lessonCount } from '../copy';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { decisionMessage, readGrowth, type ProjectHistory } from './growth-history';
import { CloudSync } from './CloudSync';
import { MemoryConflict } from './MemoryConflict';
import type { GrowthCloudSync, GrowthRecurrenceStats } from '@starmeta-ai/contracts/rd/browser';
import type { GrowthDecisionReceipt, GrowthRevisionContent, GrowthTimelineItem as GrowthItem } from '@starmeta-ai/contracts/rd/browser';
import { post, rd, RdApiError } from '../http';
import { changeRequestTerm, v3Link, withTerm, type CodeHostKind } from '../copy';
import { Button, Chip, InlineError, ListShell, Section, useAction } from '../ui';

export interface GrowthProject { id: string; name: string; codeHostKind?: CodeHostKind }
interface MemoryDetail {
  version: number; cloudSync?: GrowthCloudSync;
  id: string; text: string | null; state: GrowthItem['state']; revision: number;
  selectedRevision?: GrowthRevisionContent;
  scope: 'project' | 'employee'; purgePending: boolean; sourceTaskId: string | null; sourceDeliveryVersion: number | null;
  stats: Pick<GrowthRecurrenceStats, 'numerator' | 'denominator' | 'rate'> & Partial<GrowthRecurrenceStats> & { revision: number };
  canRequestWriteback: boolean; canReviewWriteback: boolean; currentActorId: string;
}
interface Proposal {
  id: string;
  status: 'generating' | 'awaiting_review' | 'rejected' | 'publishing' | 'published' | 'needs_review' | 'reconciliation_needed';
  version: number; memoryRevision: number; requestedBy: string; externalRef: string | null;
  previewAvailable: boolean; patchDigest: string | null; reasonCode: string | null;
}

const activityLabels: Record<string, string> = {
  'memory.proposed': '负责人提出项目约定',
  'lesson.proposed': '从审阅提取经验', 'lesson.retrospective': '员工复盘提出经验', 'memory.confirm': '经验已确认', 'memory.used': '任务附带了这条经验',
  'memory.correct': '经验已纠正', 'memory.forget': '经验已遗忘', 'lesson.recurred': '因相同原因再次返工',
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
  memory_changed: '这条经验已修改或不再生效', external_unknown: '还没确认仓库是否收到改动', receipt_mismatch: '仓库里的改动和确认过的内容不一致',
};
const memoryStates = { proposed: '待确认', active: '已生效', forgotten: '已遗忘', purged: '已清除' };
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败';
const memoryPath = (memoryId: string) => `/api/memories/${encodeURIComponent(memoryId)}`;
const taskLink = (taskId: string, version?: number | null) =>
  v3Link(`/w/${encodeURIComponent(taskId)}${version ? `?delivery=${version}` : ''}`);

interface GrowthProps { employeeId: string; projects: readonly GrowthProject[]; notify: (message: string) => void }

export function GrowthPanel(props: GrowthProps) {
  if (!props.projects.length) return <Section title="成长"><p className="v3-muted">没有可查看成长记录的项目。</p></Section>;
  // A membership change discards the paginated data and open details for the previous scope.
  const scope = JSON.stringify([props.employeeId, ...props.projects.map((project) => project.id).sort()]);
  return <EmployeeGrowth key={scope} {...props} />;
}

function EmployeeGrowth({ employeeId, projects, notify }: GrowthProps) {
  const [projectIds] = useState(() => projects.map((project) => project.id));
  const [excluded, setExcluded] = useState<string[]>([]);
  const [pages, setPages] = useState<Record<string, ProjectHistory>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const requests = useRef(new Map<string, AbortController>());
  const mounted = useRef(false);

  const loadProject = useCallback(async (id: string, previous?: ProjectHistory) => {
    const active = requests.current.get(id);
    if (!mounted.current || (previous && active)) return;
    active?.abort();
    const controller = new AbortController();
    requests.current.set(id, controller);
    setPages(pages => ({ ...pages, [id]: { items: previous?.items ?? [], nextBefore: previous?.nextBefore ?? null, loading: true } }));
    const result = await readGrowth(employeeId, id, controller.signal, previous);
    if (!controller.signal.aborted) {
      requests.current.delete(id);
      setPages(pages => ({ ...pages, [id]: result }));
    }
  }, [employeeId]);

  useEffect(() => {
    let current = true;
    mounted.current = true;
    const active = requests.current;
    void Promise.all(projectIds.map(id => loadProject(id))).then(() => {
      if (current) setLoading(false);
    });
    return () => {
      current = false;
      mounted.current = false;
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
  }, [loadProject, projectIds]);

  const visible = projects.filter((project) => !pages[project.id]?.denied);
  const selected = visible.filter((project) => !excluded.includes(project.id));
  const entries = selected.flatMap((project) => (pages[project.id]?.items ?? []).map((item) => ({ project, item })))
    .sort((a, b) => Date.parse(b.item.at) - Date.parse(a.item.at) || b.item.id.localeCompare(a.item.id) || a.project.id.localeCompare(b.project.id));
  const hasMore = selected.some(({ id }) => pages[id]?.nextBefore);
  const loadingMore = selected.some(({ id }) => pages[id]?.loading);
  const errors = selected.filter(({ id }) => pages[id]?.failed);

  function filter(id: string) {
    setExpanded(null);
    setExcluded((previous) => previous.includes(id) ? previous.filter((key) => key !== id) : [...previous, id]);
  }

  return <Section title="成长"><div className="v3-stack">
    {!loading && visible.length > 0 && <fieldset className="v3-growth-filter"><legend>筛选项目</legend>
      {visible.map((project) => <label key={project.id}>
        <input type="checkbox" checked={!excluded.includes(project.id)} onChange={() => filter(project.id)} /> {project.name}
      </label>)}
    </fieldset>}
    {loading ? <ListShell state="loading">{null}</ListShell> : <>
      {!visible.length && <p className="v3-muted">没有可查看成长记录的项目。</p>}
      {visible.length > 0 && !selected.length && <p className="v3-muted">勾选项目可查看其成长记录。</p>}
      {selected.length > 0 && !entries.length && !errors.length && !loadingMore && <p className="v3-muted">
        {selected.length === 1 ? '这个项目还没有成长记录。' : '所选项目还没有成长记录。'}
      </p>}
      {errors.map(({ id, name }) => <div role="alert" key={id} className="v3-error">
        {name}的成长记录读取失败。<Button kind="ghost" onClick={() => void loadProject(id, pages[id])}>重试</Button>
      </div>)}
      {entries.length > 0 && <ol className="v3-rows" aria-label="成长时间线">{entries.map(({ project, item }) => {
        const key = JSON.stringify([project.id, item.id]);
        return <GrowthRow key={key} item={item} project={project} employeeId={employeeId} expanded={expanded === key}
          toggle={() => setExpanded(expanded === key ? null : key)} notify={notify} onChanged={() => void loadProject(project.id)} />;
      })}</ol>}
      {hasMore && <Button disabled={loadingMore} onClick={() => {
        for (const { id } of selected) if (pages[id]?.nextBefore) void loadProject(id, pages[id]);
      }}>
        {loadingMore ? '加载中…' : '加载更多记录'}
      </Button>}
    </>}
  </div></Section>;
}

function GrowthRow({ item, project, employeeId, expanded, toggle, notify, onChanged }: {
  item: GrowthItem; project: GrowthProject; employeeId: string; expanded: boolean; toggle: () => void;
  notify: (message: string) => void; onChanged: () => void;
}) {
  const detailsId = useId();
  const action = useAction();
  const related = item.taskPublicNumber ?? item.taskId;
  function decide(decision: 'confirm' | 'forget') {
    void action.run(async () => {
      try {
        const result = await post<GrowthDecisionReceipt>(memoryPath(item.memoryId) + '/growth/decision',
          { projectId: project.id, action: decision, expectedVersion: item.version });
        notify(decisionMessage(decision === 'confirm' ? '项目经验已生效' : '项目经验已遗忘', result?.agentkit));
      } catch (error) {
        if (error instanceof RdApiError && [401, 403, 404, 409].includes(error.status)) onChanged();
        throw error;
      }
      onChanged();
    });
  }
  return <li className="v3-growth-entry">
    <button type="button" className="v3-growth-summary" aria-expanded={expanded} aria-controls={expanded ? detailsId : undefined} onClick={toggle}>
      <span className="v3-tiny"><time dateTime={item.at}>{date.format(new Date(item.at))}</time> · {project.name}</span>
      <span><strong>{activityLabels[item.kind] ?? '经验记录已更新'}</strong> <Chip tone={item.state === 'active' ? 'ok' : 'muted'}>{memoryStates[item.state]}</Chip></span>
      {item.summary && <span className="v3-wrap">{item.summary}</span>}
    </button>
    <div className="v3-work-actions v3-growth-meta">
      {item.sourceTaskPublicNumber && <a href={taskLink(item.sourceTaskPublicNumber)}>来源工作项 {item.sourceTaskPublicNumber}</a>}
      {related && related !== item.sourceTaskPublicNumber && related !== item.lastUsedTaskPublicNumber &&
        <a href={taskLink(related)}>关联工作项{item.taskPublicNumber ? ' ' + item.taskPublicNumber : ''}</a>}
      <span>{lessonCount(item.selectedRootCount ?? item.useCount, item.selectedRootCount === undefined ? undefined : 30)}</span>
      {item.lastUsedTaskPublicNumber && <a href={taskLink(item.lastUsedTaskPublicNumber)}>最近提供给 {item.lastUsedTaskPublicNumber}</a>}
      {item.canConfirm && <Button kind="primary" disabled={action.busy} onClick={() => decide('confirm')}>确认生效</Button>}
      {item.canForget && !item.conflict && <Button kind="ghost" disabled={action.busy} onClick={() => decide('forget')}>{item.state === 'proposed' ? '不采用' : '遗忘'}</Button>}
    </div>
    {item.conflict && <MemoryConflict projectId={project.id} memoryId={item.memoryId} version={item.version}
      conflict={item.conflict} notify={notify} onChanged={onChanged} disabled={action.busy} />}
    <InlineError message={action.error} onDismiss={action.clear} />
    {expanded && <div id={detailsId}><GrowthMemory item={item} project={project} employeeId={employeeId} notify={notify} onChanged={onChanged} /></div>}
  </li>;
}

function GrowthMemory({ item, project, employeeId, notify, onChanged }: { item: GrowthItem; project: GrowthProject; employeeId: string; notify: (message: string) => void; onChanged: () => void }) {
  const projectId = project.id;
  const [record, setRecord] = useState<{ memory: MemoryDetail; writebackAvailable: boolean } | 'loading' | 'failed'>('loading');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setRecord('loading');
    const params = new URLSearchParams({ projectId, employeeId, revision: String(item.revision) });
    rd<{ memory: MemoryDetail; writebackAvailable: boolean }>(memoryPath(item.memoryId) + '/growth?' + params, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setRecord(result); })
      .catch(() => { if (!controller.signal.aborted) setRecord('failed'); });
    return () => controller.abort();
  }, [employeeId, item.memoryId, item.revision, projectId, reload]);

  const refresh = () => setReload((value) => value + 1);
  if (typeof record === 'string') return <ListShell state={record === 'failed' ? 'failed' : 'loading'} onRetry={refresh}>{null}</ListShell>;
  const { memory } = record;
  const { numerator, denominator, rate, revision, windowDays, selected, executed, verified, reviewed, unknown, unrelated } = memory.stats;
  const displayed = memory.selectedRevision ?? { revision: memory.revision, text: memory.text };
  return (
    <Section title="经验详情" actions={<Chip tone={memory.state === 'active' ? 'ok' : 'muted'}>{memory.purgePending ? '正在清除' : memoryStates[memory.state]}</Chip>}>
      <div className="v3-stack">
        {!memory.purgePending && memory.state !== 'purged' && (displayed.revision === item.revision
          ? displayed.text && <p className="v3-wrap">{displayed.text}</p>
          : <p className="v3-muted">暂时读不到这版经验的全文。</p>)}
        {memory.sourceTaskId && <a href={taskLink(memory.sourceTaskId, memory.sourceDeliveryVersion)}>
          查看最初的{memory.sourceDeliveryVersion ? ` v${memory.sourceDeliveryVersion} 成果` : '工作项'}
        </a>}
        {memory.cloudSync && displayed.revision === memory.revision && <CloudSync key={memory.id + ':' + memory.version}
          sync={memory.cloudSync} projectId={projectId} memoryId={memory.id} version={memory.version} revision={memory.revision} />}
        {windowDays !== undefined && selected !== undefined && <>
          <p>{lessonCount(selected, windowDays)}。{executed !== undefined && verified !== undefined && `其中 ${executed} 项用过工具，${verified} 项通过了独立验证。`}</p>
          {reviewed !== undefined && unknown !== undefined && unrelated !== undefined &&
            <p>已审阅 {reviewed} 项。退回原因待确认 {unknown} 项，与经验无关 {unrelated} 项。</p>}
          <p className="v3-muted">这些数字只说明任务进展，不能判断员工有没有照着这条经验做。</p>
        </>}
        <p>第 {revision} 版经验 · 因相同原因返工 {numerator}/{denominator}
          {windowDays === undefined ? ' · 旧记录未单独统计原因不明的退回' : ' · 不计原因未确认的退回'}
          {rate === null ? ' · 有效样本不足 5 个，暂不显示比例' : ` · ${new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 }).format(rate)}`}
        </p>
        {record.writebackAvailable && memory.scope === 'project' && (
          <>{memory.revision !== item.revision && <p className="v3-muted">写入仓库时会用最新的第 {memory.revision} 版。</p>}
            <GrowthProposals memory={memory} project={project} notify={notify} onChanged={onChanged} /></>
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
              <div className="v3-hstack">
                <div className="v3-grow"><Chip tone={item.status === 'published' ? 'ok' : 'muted'}>{proposalLabels[item.status]}</Chip>
                  <span className="v3-tiny"> 经验修订 v{item.memoryRevision}</span>
                  {review && !item.previewAvailable && <p className="v3-tiny">预览待核验，暂不可批准。</p>}
                  {item.reasonCode && <p className="v3-tiny">{reasons[item.reasonCode] ?? '需检查写回回执'}</p>}
                  {item.status === 'published' && item.externalRef && <div className="v3-wrap">{withTerm(`已确认的 ${changeRequestTerm(project.codeHostKind)} 编号 ${item.externalRef}`)}</div>}
                </div>
                <div className="v3-work-actions">
                  {item.previewAvailable && actionButton(item.id + ':preview', visible ? '收起差异' : '查看冻结差异', () => readPreview(item), 'ghost')}
                  {review && visible && actionButton(item.id + ':approve', '批准写回', () => decide('approve'), 'primary')}
                  {review && !visible && <InlineError message={errors[item.id + ':approve'] ?? null} onDismiss={() => clearError(item.id + ':approve')} />}
                  {review && actionButton(item.id + ':reject', '退回提案', () => decide('reject'), 'ghost')}
                </div>
              </div>
              {visible && <pre tabIndex={0} aria-label="冻结写回差异" className="v3-diff-box v3-code-line"><code>{visible.patch}</code></pre>}
            </li>;
          })}</ul>
        )
      )}
    </div>
  </Section>;
}
