import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type {
  P1CodeHostBindingInput, P1IntegrationBindingView, P1IntegrationCatalogItem, P1IntegrationCatalogView,
  P1IntegrationDeleteInput, P1WpsBindingInput, P1WpsMemberBindingInput,
} from '@starmeta-ai/contracts/rd';
import { RdApiError, rd } from '../../studio/api';
import { Button, Chip, Dialog, ListShell, Section, Time } from '../ui';
import type { MemberProject } from './ProjectMembersPanel';

interface MemberOption { userId: string; displayName: string }
type BindingKind = 'code-host' | 'wps' | 'member';
type BindingInput = P1CodeHostBindingInput | P1WpsBindingInput | P1WpsMemberBindingInput | P1IntegrationDeleteInput;
type Read<T> = { status: 'loading' | 'failed' | 'hidden' } | { status: 'ready'; data: T };

export interface ProjectIntegrationsPanelProps {
  projects: readonly MemberProject[];
  notify: (message: string) => void;
}

const title: Record<BindingKind, string> = { 'code-host': '代码仓库', wps: 'WPS 卡片', member: '成员收件身份' };
const idLimit = 160;

function useIntegrationRead<T>(path: string) {
  const [view, setView] = useState<Read<T>>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  function refresh() {
    setView({ status: 'loading' });
    setRevision((value) => value + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    rd<T>(path, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setView({ status: 'ready', data });
    }).catch((problem: unknown) => {
      if (controller.signal.aborted) return;
      setView({ status: problem instanceof RdApiError && [401, 403, 404].includes(problem.status) ? 'hidden' : 'failed' });
    });
    return () => controller.abort();
  }, [path, revision]);
  return { view, refresh };
}

export function ProjectIntegrationsPanel({ projects, notify }: ProjectIntegrationsPanelProps) {
  const selector = useId();
  const [projectId, setProjectId] = useState('');
  const project = projects.find(({ id }) => id === projectId) ?? projects[0];
  if (!project) return <Section title="项目连接"><p className="v3-muted">没有可管理的项目。</p></Section>;
  return <Section title="项目连接" actions={projects.length > 1 ? <div className="v3-work-actions">
    <label htmlFor={selector}>连接所属项目</label>
    <select id={selector} className="v3-select" value={project.id} onChange={(event) => setProjectId(event.target.value)}>
      {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  </div> : <span className="v3-muted">{project.name}</span>}>
    <ProjectIntegrationSettings key={project.id} projectId={project.id} notify={notify} />
  </Section>;
}

function ProjectIntegrationSettings({ projectId, notify }: { projectId: string; notify: (message: string) => void }) {
  const projectPath = `/api/projects/${encodeURIComponent(projectId)}`;
  const path = projectPath + '/integrations';
  const { view, refresh } = useIntegrationRead<P1IntegrationCatalogView>(path + '/catalog');
  if (view.status === 'hidden') return <p role="status" className="v3-muted">只有项目负责人可以查看和管理连接。</p>;
  if (view.status !== 'ready') return <ListShell state={view.status} error="暂时无法读取连接目录。" onRetry={refresh}>{null}</ListShell>;
  if (!Array.isArray(view.data?.connections)) return <ListShell state="failed" error="连接目录格式无效。" onRetry={refresh}>{null}</ListShell>;
  const choices = view.data.connections;
  return <div className="v3-stack" data-testid="project-integrations">
    <IntegrationBinding path={path + '/code-host'} kind="code-host" choices={choices.filter(({ type }) => type === 'github' || type === 'gitlab')} notify={notify} />
    <IntegrationBinding path={path + '/wps'} kind="wps" choices={choices.filter(({ type }) => type === 'wps')} notify={notify}>
      {(binding) => binding.state === 'ready' && <WpsProjectMembers path={path + '/wps/members'} rosterPath={projectPath + '/members'} notify={notify} />}
    </IntegrationBinding>
  </div>;
}

function WpsProjectMembers({ path, rosterPath, notify }: { path: string; rosterPath: string; notify: (message: string) => void }) {
  const selector = useId();
  const [userId, setUserId] = useState('');
  const { view, refresh } = useIntegrationRead<{ members: MemberOption[] }>(rosterPath);
  if (view.status === 'hidden') return <p role="status" className="v3-muted">当前账号无法查看项目成员。</p>;
  if (view.status !== 'ready') return <ListShell state={view.status} error="暂时无法读取成员名单。" onRetry={refresh}>{null}</ListShell>;
  if (!Array.isArray(view.data?.members)) return <ListShell state="failed" error="成员名单格式无效。" onRetry={refresh}>{null}</ListShell>;
  const members = view.data.members;
  if (members.length === 0) return <p role="status" className="v3-muted">没有可绑定收件身份的项目成员。</p>;
  const selected = members.find((member) => member.userId === userId);
  return <div className="v3-stack">
    <label htmlFor={selector}>WPS 卡片接收成员
      <select id={selector} className="v3-select" value={selected?.userId ?? ''} onChange={(event) => setUserId(event.target.value)}>
        <option value="">选择项目成员</option>
        {members.map((member) => <option key={member.userId} value={member.userId}>{member.displayName} · {member.userId}</option>)}
      </select>
    </label>
    {selected && <IntegrationBinding key={selected.userId} path={`${path}/${encodeURIComponent(selected.userId)}`} kind="member" notify={notify} />}
  </div>;
}

function statusOf(state: string) {
  if (state === 'ready' || state === 'verified') return { text: '可用', tone: 'ok' as const };
  if (state === 'unconfigured' || state === 'disabled') return { text: state === 'disabled' ? '已停用' : '待绑定', tone: 'muted' as const };
  return { text: '需处理', tone: 'warn' as const };
}

function mutationFailure(problem: unknown): { message: string; reload?: boolean } {
  if (problem instanceof RdApiError) {
    if (problem.status === 409 && problem.code === 'conflict') return { message: '这个 WPS 身份已有项目成员绑定。请核对后再提交。', reload: true };
    if (problem.status === 409) return { message: '连接状态有变化或与现有绑定冲突。请核对最新状态，再确认提交。', reload: true };
    if (problem.status === 422) return { message: '目录中的连接或已登记的身份与所填 ID 不匹配。请核对后重试。' };
    if ([401, 403, 404].includes(problem.status)) return { message: '当前账号无法修改这个连接。', reload: true };
  }
  return { message: '暂时无法确认提交结果。可以重试同一次请求。' };
}

function IntegrationBinding({ path, kind, choices = [], notify, children }: {
  path: string;
  kind: BindingKind;
  choices?: readonly P1IntegrationCatalogItem[];
  notify: (message: string) => void;
  children?: (binding: P1IntegrationBindingView) => ReactNode;
}) {
  const { view, refresh } = useIntegrationRead<P1IntegrationBindingView>(path);
  const [editing, setEditing] = useState<'bind' | 'disable' | null>(null);
  const [connectionRef, setConnectionRef] = useState('');
  const [targetId, setTargetId] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  const keys = useRef(new Map<string, string>());
  useEffect(() => () => mutation.current?.abort(), []);

  const binding = view.status === 'ready' && typeof view.data?.state === 'string' && Number.isSafeInteger(view.data.version) && view.data.version >= 0
    ? view.data : undefined;
  const shown = binding && statusOf(binding.state);
  const disabled = !binding || binding.state === 'unconfigured' || binding.state === 'disabled';
  const selected = choices.find((choice) => choice.connectionRef === connectionRef);
  const canBind = kind === 'member' || choices.length > 0;
  const checkedAt = binding && 'checkedAt' in binding ? binding.checkedAt : undefined;
  const displayTime = checkedAt && Number.isFinite(Date.parse(checkedAt)) ? checkedAt : null;
  const target = targetId.trim();
  const looksLikeAddress = target.includes('://');
  const canSubmit = Boolean(binding && (editing === 'disable'
    ? !disabled : (kind === 'member' || selected) && (kind === 'wps' || target && !looksLikeAddress)));

  function open(next: 'bind' | 'disable') {
    setNotice('');
    setTargetId('');
    setConnectionRef('');
    setEditing(next);
  }

  async function save() {
    if (!editing || !binding || !canSubmit || mutation.current) return;
    const method = editing === 'disable' ? 'DELETE' : 'PUT';
    const expectedVersion = binding.version;
    let body: BindingInput;
    if (method === 'DELETE') body = { expectedVersion };
    else if (kind === 'member') body = { wpsUserId: target, expectedVersion };
    else if (kind === 'code-host' && selected && selected.type !== 'wps') {
      body = { provider: selected.type, connectionRef: selected.connectionRef, externalRepositoryId: target, expectedVersion };
    } else if (kind === 'wps' && selected?.type === 'wps') body = { connectionRef: selected.connectionRef, expectedVersion };
    else return;
    const fingerprint = JSON.stringify([method, body]);
    const key = keys.current.get(fingerprint) ?? crypto.randomUUID();
    keys.current.set(fingerprint, key);
    const controller = new AbortController();
    mutation.current = controller;
    setNotice('');
    setPending(true);
    try {
      await rd<P1IntegrationBindingView>(path, { method, body, idempotencyKey: key, signal: controller.signal });
    } catch (problem) {
      if (controller.signal.aborted) return;
      const failure = mutationFailure(problem);
      setNotice(failure.message);
      if (failure.reload) {
        if (problem instanceof RdApiError && [401, 403, 404].includes(problem.status)) setEditing(null);
        keys.current.delete(fingerprint);
        refresh();
      }
      return;
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
    if (controller.signal.aborted) return;
    keys.current.clear();
    setEditing(null);
    refresh();
    notify(editing === 'disable' ? `${title[kind]}绑定已停用。` : `${title[kind]}绑定已保存。`);
  }

  return <div role="region" aria-label={title[kind]}><Section title={title[kind]} actions={binding && <div className="v3-work-actions">
    {canBind && <Button kind="primary" onClick={() => open('bind')}>{disabled ? '绑定' : '变更绑定'}</Button>}
    {!disabled && <Button danger kind="ghost" onClick={() => open('disable')}>停用</Button>}
  </div>}>
    {view.status === 'loading' && <p role="status" className="v3-tiny">正在读取连接状态…</p>}
    {view.status === 'hidden' && <p role="status" className="v3-muted">当前账号无法查看这个连接。</p>}
    {(view.status === 'failed' || view.status === 'ready' && !binding) && <p role="alert" className="v3-tiny">
      暂时无法读取连接状态。 <Button kind="ghost" onClick={refresh}>重试</Button>
    </p>}
    {binding && shown && <>
      <div className="v3-row v3-gap"><Chip tone={shown.tone}>{shown.text}</Chip>{displayTime && <span className="v3-tiny">上次核验 <Time value={displayTime} /></span>}</div>
      {shown.tone === 'warn' && <p className="v3-tiny">平台连接尚未通过核验，请检查项目的连接配置。</p>}
      {!canBind && <p className="v3-muted">当前目录没有可用连接。</p>}
      {children?.(binding)}
    </>}
    {editing === null && notice && <p role="alert" className="v3-error">{notice}</p>}
    <Dialog title={editing === 'disable' ? `停用${title[kind]}绑定` : `绑定${title[kind]}`} open={editing !== null}
      onClose={() => { if (!mutation.current) setEditing(null); }}>
      {editing && <form className="v3-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {editing === 'disable' ? <p>{kind === 'code-host' ? '停用后，新事件和发布将按项目最新绑定核验。'
          : kind === 'wps' ? '停用后，项目将停止发送新的WPS 卡片。' : '停用后，这位成员将停止接收该项目的新卡片。'}</p> : <>
          {kind !== 'member' && <label>平台连接
            <select value={connectionRef} required disabled={pending || !binding} onChange={(event) => setConnectionRef(event.target.value)}>
              <option value="">选择平台登记的连接</option>
              {choices.map((choice) => <option value={choice.connectionRef} key={choice.connectionRef}>
                {choice.label}{choices.some((other) => other.connectionRef !== choice.connectionRef && other.label === choice.label) && ` · ${choice.connectionRef}`}
              </option>)}
            </select>
          </label>}
          {kind !== 'wps' && <label>{kind === 'member' ? '平台登记的 WPS 用户 ID' : '仓库稳定 ID'}
            <input required maxLength={idLimit} autoComplete="off" spellCheck={false} value={targetId} disabled={pending || !binding}
              onChange={(event) => setTargetId(event.target.value)} />
          </label>}
        </>}
        {notice && <p role="alert" className="v3-error">{notice}</p>}
        {editing === 'bind' && looksLikeAddress && <p role="status" className="v3-tiny">请输入平台登记的稳定 ID。</p>}
        {view.status === 'loading' && <p role="status">正在读取最新连接状态…</p>}
        {view.status === 'hidden' && <p role="status">当前账号无法查看这个连接。</p>}
        {view.status === 'failed' && <Button kind="ghost" onClick={refresh}>重新读取</Button>}
        {binding && <p className="v3-tiny">当前状态 {shown?.text} · v{binding.version}</p>}
        <div className="v3-dialog-actions">
          <Button disabled={pending} onClick={() => setEditing(null)}>取消</Button>
          <Button type="submit" kind="primary" danger={editing === 'disable'} disabled={pending || !canSubmit}>
            {pending ? '提交中…' : editing === 'disable' ? '确认停用' : '确认绑定'}
          </Button>
        </div>
      </form>}
    </Dialog>
  </Section></div>;
}
