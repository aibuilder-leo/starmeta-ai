import { useEffect, useId, useRef, useState } from 'react';
import { PersonalProjectName, type PersonalProjectInput, personalRepositoryAddress, type PendingRepository, type PersonalRepositoryPolicy } from '@starmeta-ai/contracts/rd/browser';
import { browserRequestId } from '../../browser-request-id';
import { api } from '../api';
import { Button, Dialog, InlineError, useAction } from '../ui';
import './personal-repository.css';

function hint(row: PendingRepository) {
  if (row.authorization === 'https_required') return '当前入口不接收凭证。私有仓库需要 HTTPS 和本人权限核验。';
  if (row.authorization === 'verified_email_required') return '需要使用带有已验证邮箱的企业账号登录，再与 GitHub 核对。';
  if (row.authorization === 'unavailable') return (row.provider === 'ezone' ? 'Ezone' : '此仓库') + ' 尚未开启个人权限核验，地址已为你保留。';
  return '用 GitHub 核验账号和仓库读取权限。只检出默认分支，不保存令牌。';
}

export function PersonalRepositoryDialog({ policy, onClose, onCreated, notify, advanced, authorizationError }: {
  onCreated: (id: string) => void; notify: (message: string) => void;
  policy: PersonalRepositoryPolicy; onClose: () => void; advanced: (() => void) | undefined; authorizationError: string | undefined;
}) {
  const [mode, setMode] = useState<'repository' | 'new'>('repository');
  const [name, setName] = useState('');
  const creation = useRef<{ payload: string; key: string } | null>(null);
  const validName = PersonalProjectName.safeParse(name).success;
  const [value, setValue] = useState(''), [notice, setNotice] = useState('');
  const [pending, setPending] = useState<PendingRepository[]>([]);
  const [loading, setLoading] = useState(true), [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0), [remove, setRemove] = useState<string>();
  const [rejected, setRejected] = useState(false);
  const last = useRef<{ url: string; key: string } | null>(null);
  const action = useAction('保存失败，请重试');
  const description = useId();
  const address = personalRepositoryAddress(value, policy.ezoneOrigin);
  const invalid = rejected || Boolean(value.trim() && !address);
  const secure = policy.secureOrigin && location.protocol === 'https:';
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setFailed(false);
    void api.personalRepositories(controller.signal).then(result => {
      if (!controller.signal.aborted) setPending(result.pending);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [version]);

  const create = (input: PersonalProjectInput) => {
    if (action.busy) return;
    const payload = JSON.stringify(input);
    if (creation.current?.payload !== payload) creation.current = { payload, key: browserRequestId() };
    const { key } = creation.current;
    setNotice(''); setRemove(undefined);
    void action.run(async () => {
      const { project } = await api.createPersonalProject(input, key);
      notify('已创建「' + project.name + '」。请在「运行」确认云端检出、测试命令和研发员工。');
      onCreated(project.id);
    });
  };
  const save = () => {
    if (!address || invalid || action.busy || loading || failed) return;
    const url = address.url;
    if (last.current?.url !== url) last.current = { url, key: browserRequestId() };
    const key = last.current.key;
    setNotice(''); setRemove(undefined);
    void action.run(async () => {
      const row = await api.savePersonalRepository(url, key);
      const known = pending.some(p => p.id === row.id);
      setPending(current => [row, ...current.filter(p => p.id !== row.id)]);
      setNotice(known ? '这个地址已在待授权列表中。' : '地址已保存，仅你可见。核验前不会检出代码或派活。');
      setValue(''); last.current = null;
    });
  };
  const clear = (row: PendingRepository) => {
    if (remove !== row.id) { setRemove(row.id); setNotice(''); return; }
    void action.run(async () => {
      await api.removePersonalRepository(row.id);
      setPending(items => items.filter(item => item.id !== row.id));
      setRemove(undefined); setNotice('已移除待授权地址。');
    });
  };
  const authorize = (row: PendingRepository) => {
    if (!secure || row.authorization !== 'github') return;
    void action.run(async () => {
      const target = new URL((await api.authorizePersonalRepository(row.id)).url);
      if (target.origin !== 'https://github.com' || target.username || target.password || target.pathname !== '/login/oauth/authorize') {
        throw Error('授权地址无效');
      }
      location.assign(target.href);
    });
  };

  return <Dialog open title="接入项目" size="md" onClose={action.busy ? () => undefined : onClose} testId="personal-repository-dialog">
    {policy.connectors&&<p className="access-note"><a href="#/v3/admin/settings/connectors" onClick={onClose}>从我的连接器接入 GitHub 或 EzOne 项目</a></p>}
    <div className="personal-repo">
      <div className="personal-privacy">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <rect x="4" y="10" width="16" height="11" rx="3" /><path d="M7 10V7a5 5 0 1 1 10 0v3m-5 5v2" />
        </svg>
        <div><strong>由我负责 · 默认仅我可见</strong><p>可以新建独立项目，或接入已有仓库。之后按需邀请同事。</p></div>
      </div>
      <div className="personal-modes" role="group" aria-label="项目来源">
        {(['repository', 'new'] as const).map(source => <button key={source} type="button" aria-pressed={mode === source} disabled={action.busy}
          onClick={() => { setMode(source); action.clear(); setNotice(''); setRemove(undefined); }}>
          {source === 'new' ? '新建项目' : '已有仓库'}
        </button>)}
      </div>
      {mode === 'new' ? <form className="v3-form" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        if (validName) create({ source: 'new', name: name.trim() });
      }}>
        <label>项目名称
          <input type="text" value={name} maxLength={64} placeholder="例如 PR 检查清单" disabled={action.busy}
            aria-invalid={!!name && !validName} aria-describedby={description} onChange={event => { setName(event.target.value); action.clear(); }} />
        </label>
        <div id={description} className={name && !validName ? 'personal-warning' : 'personal-help'}>
          {name && !validName ? '请用文字或数字开头，不要填写网址、路径或凭证。' :
            '创建独立的 Git 仓库，带有 Node.js 源码目录和测试命令。不连接外部仓库，不会自动推送。'}
        </div>
        <div className="personal-save"><Button kind="primary" type="submit" disabled={!validName || action.busy}>
          {action.busy ? '创建中…' : '创建项目'}
        </Button></div>
      </form> : <form className="v3-form" autoComplete="off" onSubmit={event => { event.preventDefault(); save(); }}>
        <label>仓库地址
          <input type="url" autoComplete="off" autoCapitalize="off" spellCheck={false} value={value}
            placeholder={policy.ezoneOrigin ? '粘贴 Ezone 或 GitHub 的 HTTPS 克隆地址' : 'https://github.com/owner/repository'}
            aria-invalid={invalid} aria-describedby={description} disabled={action.busy}
            onChange={e => {
              const next = e.currentTarget.value;
              const bad = /[@?#]|(?:github_pat_|gh[pousr]_|glpat-|bearer\s)/i.test(next);
              setRejected(bad); setValue(bad ? '' : next); setNotice(''); action.clear();
            }} />
        </label>
        <div id={description} className={invalid ? 'personal-warning' : 'personal-help'}>
          {rejected ? '已清空可能带有凭证或参数的内容。请复制纯 HTTPS 克隆地址。' :
            invalid ? (policy.ezoneOrigin ? '请填写已配置的 Ezone 克隆地址或 GitHub 仓库地址。' : '请填写 GitHub 仓库的 HTTPS 地址。') :
            address ? (address.provider === 'github' ? 'GitHub' : 'Ezone') + ' · ' + address.repository + ' · 默认分支' :
            '请使用代码仓库的「克隆」地址，不要填写账号、令牌或本机路径。'}
        </div>
        <div className="personal-save">
          <span>{address?.provider === 'github' ? '公开仓库可直接接入默认分支快照。私有仓库先保存，再授权。' :
            address?.provider === 'ezone' ? 'Ezone 尚未开放个人核验，保存后不会自动检出。' : '支持公开 GitHub 仓库，也可先保存待授权地址。'}</span>
          <Button kind={address?.provider === 'github' ? 'default' : 'primary'} type="submit" disabled={invalid || !address || action.busy || loading || failed}>保存地址</Button>
          {address?.provider === 'github' && <Button kind="primary" disabled={invalid || action.busy}
            onClick={() => create({ source: 'public-github', url: address.url })}>接入公开仓库</Button>}
        </div>
      </form>}
      {authorizationError && <p role="alert">{authorizationError}</p>}
      <InlineError message={action.error} onDismiss={action.clear} />
      <div aria-live="polite" className="personal-feedback">{notice}</div>
      {failed && <InlineError message="暂时无法读取待授权仓库" onDismiss={onClose} onRetry={() => setVersion(v => v + 1)} />}
      {loading && <span role="status">正在读取待授权仓库…</span>}
      {mode === 'repository' && !!pending.length && <section aria-label="我的待授权仓库" className="personal-pending">
        <h3>待授权 <span>{pending.length}</span></h3>
        <ul>{pending.map(row => <li key={row.id}>
          <div className="personal-draft"><b>{row.url}</b>
            {remove === row.id ? <div className="personal-confirm"><Button disabled={action.busy} onClick={() => setRemove(undefined)}>取消</Button>
              <Button danger disabled={action.busy} onClick={() => clear(row)}>确认移除</Button></div> :
              <button className="personal-link" type="button" disabled={action.busy} aria-label={'移除 ' + row.url} onClick={() => clear(row)}>移除</button>}
          </div>
          <p>{secure || row.authorization === 'https_required' ? hint(row) : '需要 HTTPS 和本人权限核验才能检出。'}</p>
          {row.provider === 'github' && <Button disabled={action.busy}
            onClick={() => create({ source: 'public-github', url: row.url })}>接入公开仓库</Button>}
          {secure && row.authorization === 'github' && <Button disabled={action.busy} onClick={() => authorize(row)}>使用 GitHub 授权</Button>}
        </li>)}</ul>
      </section>}
      <div className="personal-foot">
        {advanced && <button type="button" className="personal-link" disabled={action.busy} onClick={advanced}>平台管理员登记</button>}
        <Button disabled={action.busy} onClick={onClose}>关闭窗口</Button>
      </div>
    </div>
  </Dialog>;
}
