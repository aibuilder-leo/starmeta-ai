import { useEffect, useRef, useState } from 'react';
import type { FirstProjectOwner, PersonalRepositoryPolicy, RepositoryConnectionOptions } from '@starmeta-ai/contracts/rd/browser';
import { browserRequestId } from '../../browser-request-id';
import { api } from '../api';
import type { Overview } from '../types';
import { Button, Dialog, InlineError, Segmented, useAction } from '../ui';
import { PersonalRepositoryDialog } from './PersonalRepositoryDialog';
import { FirstOwnerPicker } from './FirstOwnerPicker';

const sources = [{ id: 'github', label: 'GitHub' }, { id: 'ezone', label: 'Ezone' }, { id: 'existing', label: '已有检出' }] as const;
type Source = typeof sources[number]['id'];

interface ProjectDialogProps {
  personal?: PersonalRepositoryPolicy | undefined;
  administrative?: boolean;
  ownerIssuer: string | undefined;
  defaultPublisher: Overview['publisher'];
  onClose: () => void; onCreated: (projectId: string) => void; notify: (message: string) => void;
  authorizationError?: string | undefined;
}

export function NewProjectDialog(props: ProjectDialogProps) {
  const [advanced, setAdvanced] = useState(false);
  if (props.personal && !(props.administrative && advanced)) {
    return <PersonalRepositoryDialog policy={props.personal} onCreated={props.onCreated} notify={props.notify} onClose={props.onClose} authorizationError={props.authorizationError}
      advanced={props.administrative ? () => setAdvanced(true) : undefined} />;
  }
  return <AdminProjectDialog {...props} />;
}

function AdminProjectDialog({ defaultPublisher, ownerIssuer, onClose, onCreated, notify, authorizationError }: ProjectDialogProps) {
  const [options, setOptions] = useState<RepositoryConnectionOptions>();
  const [source, setSource] = useState<Source | undefined>(authorizationError ? 'github' : undefined);
  const provider = source ?? (options?.githubToken || options?.githubApp ? 'github' : 'existing');
  const existing = provider === 'existing';
  const [method, setMethod] = useState<'app' | 'token'>();
  const githubApp = provider === 'github' && (method ?? (options?.githubApp || authorizationError ? 'app' : 'token')) === 'app';
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [firstOwner, setFirstOwner] = useState<FirstProjectOwner | null>(null);
  const [baseBranch, setBaseBranch] = useState('');
  const [selectedCodeHost, setSelectedCodeHost] = useState<Overview['publisher']>();
  const host = selectedCodeHost ?? defaultPublisher;
  const codeHostKind = host === 'ezone' ? undefined : host;
  const [repository, setRepository] = useState('');
  const [username, setUsername] = useState('');
  const [conventionsText, setConventionsText] = useState('');
  const [tokenEntered, setTokenEntered] = useState(false);
  const tokenField = useRef<HTMLInputElement>(null);
  const operation = useRef<{ input: string; key: string } | undefined>(undefined);
  const { run, busy, error, clear } = useAction('接入项目失败');

  useEffect(() => {
    const controller = new AbortController();
    void api.repositoryOptions(controller.signal).then(result => {
      if (!controller.signal.aborted) setOptions(result);
    }).catch(() => undefined);
    return () => controller.abort();
  }, []);

  const repo = repository.trim() || (githubApp ? options?.githubApp?.repository ?? '' : '');
  const available = provider === 'ezone' ? Boolean(options?.ezoneOrigin) : githubApp ? Boolean(options?.githubApp) : Boolean(options?.githubToken);
  const canSubmit = Boolean((!ownerIssuer || firstOwner) && (existing ? name.trim() && repoPath.trim()
    : available && repo && (githubApp || (tokenEntered && (provider !== 'ezone' || username.trim())))));
  const unavailableReason = available || existing ? undefined : options?.secureOrigin === false ? '远端授权需要通过 HTTPS 访问 SkyCoder。请使用受信任的 HTTPS 入口，或由管理员登记服务端已有检出。'
    : provider === 'ezone' ? '部署方配置 Ezone 实例地址后可使用 Token 接入。'
      : githubApp ? '部署方配置 GitHub App 后可发起授权。' : '部署方配置仓库凭证密钥后可保存 GitHub Token。';

  const resetToken = () => {
    if (tokenField.current) tokenField.current.value = '';
    setTokenEntered(false);
    clear();
  };
  const submit = async () => {
    if (!canSubmit || busy) return;
    await run(async () => {
      const owner = ownerIssuer && firstOwner ? { firstOwner } : {};
      if (existing) {
        const { project } = await api.createProject({ ...owner, name: name.trim(), repoPath: repoPath.trim(),
          baseBranch: baseBranch.trim() || 'main', ...(codeHostKind ? { codeHostKind } : {}),
          ...(repo ? { remoteProjectRef: repo } : {}), ...(conventionsText.trim() ? { conventionsText: conventionsText.trim() } : {}) });
        notify('已接入项目 ' + project.name);
        onCreated(project.id);
        return;
      }
      const body = { ...owner, repository: repo, ...(name.trim() ? { name: name.trim() } : {}),
        ...(baseBranch.trim() ? { baseBranch: baseBranch.trim() } : {}) };
      const input = JSON.stringify([provider, githubApp, username.trim(), body]);
      if (operation.current?.input !== input) operation.current = { input, key: browserRequestId() };
      const key = operation.current.key;
      if (githubApp) {
        const { url } = await api.startGithubAuthorization({ ...body, source: 'github-app' }, key);
        const destination = new URL(url);
        if (destination.origin !== 'https://github.com') throw new Error('授权地址无效');
        location.assign(destination.href);
        return;
      }
      const token = tokenField.current?.value.trim();
      if (!token) throw new Error('请输入访问令牌');
      resetToken();
      const { project } = await api.connectRepository(provider === 'ezone'
        ? { ...body, source: 'ezone-token', token, username: username.trim() }
        : { ...body, source: 'github-token', token }, key);
      notify('已验证并接入 ' + project.name);
      onCreated(project.id);
    });
  };

  return <Dialog open title="接入项目仓库" size="md" onClose={busy ? () => undefined : onClose} testId="new-project-dialog">
    <div className="v3-form">
      {options && <Segmented options={[...sources]} value={provider} onChange={(next) => { setSource(next); setRepository(''); resetToken(); }} />}
      <label>{existing ? '项目名称' : '项目名称（可选）'}<input value={name} maxLength={80} placeholder={existing ? '例如 demo-project' : '默认使用仓库名'} onChange={e => setName(e.target.value)} /></label>
      {ownerIssuer && <FirstOwnerPicker key={ownerIssuer} issuer={ownerIssuer} onChange={setFirstOwner} />}
      {existing ? <>
        {ownerIssuer && <p className="v3-muted">请填写 SkyCoder 服务端可访问的 Git 仓库路径。仓库尚未检出时，请选择已配置的远端授权方式。</p>}
        <label>本地 Git 仓库路径<input value={repoPath} placeholder="/path/to/repo" onChange={e => setRepoPath(e.target.value)} /></label>
        <label>基线分支<input value={baseBranch} placeholder="main" onChange={e => setBaseBranch(e.target.value)} /></label>
        <label>代码托管平台<select value={codeHostKind ?? ''} onChange={e => setSelectedCodeHost(e.target.value as typeof codeHostKind)}>
          {!defaultPublisher && <option value="">未指定</option>}
          <option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="fake">本地模拟</option>
        </select></label>
        <label>远端仓库标识（可选）<input value={repository} placeholder="owner/repo 或 GitLab 项目 ID" onChange={e => setRepository(e.target.value)} /></label>
        <label>项目约定（可选）<textarea rows={2} value={conventionsText} placeholder="团队代码规范、禁止事项或测试要求" onChange={e => setConventionsText(e.target.value)} /></label>
      </> : <>
        {provider === 'github' && <label>授权方式<select aria-label="授权方式" value={githubApp ? 'app' : 'token'} onChange={e => { setMethod(e.target.value as 'app' | 'token'); resetToken(); }}>
          <option value="app">GitHub 一键授权</option><option value="token">GitHub Token</option>
        </select></label>}
        <label>仓库地址<input value={repository} maxLength={400} placeholder={githubApp && options?.githubApp ? options.githubApp.repository
          : provider === 'ezone' ? (options?.ezoneOrigin ?? 'https://ezone.example.com') + '/组织/目录/仓库.git' : 'https://github.com/owner/repo'}
          onChange={e => setRepository(e.target.value)} /></label>
        <label>基线分支（可选）<input value={baseBranch} maxLength={120} placeholder="默认使用仓库的默认分支" onChange={e => setBaseBranch(e.target.value)} /></label>
        {!githubApp && available && <>
          {provider === 'ezone' && <label>Ezone 用户名<input value={username} autoComplete="off" onChange={e => setUsername(e.target.value)} /></label>}
          <label>{provider === 'ezone' ? 'Ezone Token' : 'GitHub Token'}<input ref={tokenField} type="password" autoComplete="off" spellCheck={false}
            maxLength={4096} onChange={e => setTokenEntered(Boolean(e.target.value.trim()))} /></label>
        </>}
        {unavailableReason && <p className="v3-muted">{unavailableReason}</p>}
        {provider === 'ezone' && available && <p className="v3-muted">仅在首次检出时使用仓库读取令牌。接入后还需配置开发条件，Ezone 评审发布尚未接入。</p>}
        {!unavailableReason && githubApp && <p className="v3-muted">在 GitHub 选择要授权的仓库，完成后返回 SkyCoder。</p>}
      </>}
      {authorizationError && githubApp && <p role="alert">{authorizationError}</p>}
      <InlineError message={error} onDismiss={clear} />
      <div className="v3-dialog-actions">
        <Button disabled={busy} onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={busy || !canSubmit} onClick={() => void submit()} testId="new-project-submit">
          {busy ? '正在接入…' : existing ? '接入' : githubApp ? '前往 GitHub 授权' : '验证并接入'}
        </Button>
      </div>
    </div>
  </Dialog>;
}
