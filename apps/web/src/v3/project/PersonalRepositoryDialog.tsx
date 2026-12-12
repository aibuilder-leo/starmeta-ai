import { useEffect, useId, useRef, useState } from 'react';
import { personalRepositoryAddress, type PendingRepository, type PersonalRepositoryPolicy } from '@starmeta-ai/contracts/rd/browser';
import { browserRequestId } from '../../browser-request-id';
import { api } from '../api';
import { Button, Dialog, InlineError, useAction } from '../ui';
import './personal-repository.css';

function hint(row: PendingRepository) {
  if (row.authorization === 'https_required') return '当前入口只保存地址。启用 HTTPS 和本人权限核验后，才能检出代码。';
  if (row.authorization === 'verified_email_required') return '需要使用带有已验证邮箱的企业账号登录，再与 GitHub 核对。';
  if (row.authorization === 'unavailable') return (row.provider === 'ezone' ? 'Ezone' : '此仓库') + ' 尚未开启个人权限核验，地址已为你保留。';
  return '用 GitHub 核验账号和仓库读取权限。只检出默认分支，不保存令牌。';
}

export function PersonalRepositoryDialog({ policy, onClose, advanced, authorizationError }: {
  policy: PersonalRepositoryPolicy; onClose: () => void; advanced: (() => void) | undefined; authorizationError: string | undefined;
}) {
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
    <div className="personal-repo">
      <div className="personal-privacy">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <rect x="4" y="10" width="16" height="11" rx="3" /><path d="M7 10V7a5 5 0 1 1 10 0v3m-5 5v2" />
        </svg>
        <div><strong>由我负责 · 默认仅我可见</strong><p>核验你的仓库权限后，才会创建项目。需要协作时再邀请同事。</p></div>
      </div>
      <form className="v3-form" autoComplete="off" onSubmit={event => { event.preventDefault(); save(); }}>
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
          <span>{secure ? '保存后可查看授权方式' : '当前为 HTTP，仅可保存不含凭证的地址'}</span>
          <Button kind="primary" type="submit" disabled={invalid || !address || action.busy || loading || failed}>保存地址</Button>
        </div>
      </form>
      {authorizationError && <p role="alert">{authorizationError}</p>}
      <InlineError message={action.error} onDismiss={action.clear} />
      <div aria-live="polite" className="personal-feedback">{notice}</div>
      {failed && <InlineError message="暂时无法读取待授权仓库" onDismiss={onClose} onRetry={() => setVersion(v => v + 1)} />}
      {loading && <span role="status">正在读取待授权仓库…</span>}
      {!!pending.length && <section aria-label="我的待授权仓库" className="personal-pending">
        <h3>待授权 <span>{pending.length}</span></h3>
        <ul>{pending.map(row => <li key={row.id}>
          <div className="personal-draft"><b>{row.url}</b>
            {remove === row.id ? <div className="personal-confirm"><Button disabled={action.busy} onClick={() => setRemove(undefined)}>取消</Button>
              <Button danger disabled={action.busy} onClick={() => clear(row)}>确认移除</Button></div> :
              <button className="personal-link" type="button" disabled={action.busy} aria-label={'移除 ' + row.url} onClick={() => clear(row)}>移除</button>}
          </div>
          <p>{secure || row.authorization === 'https_required' ? hint(row) : '需要 HTTPS 和本人权限核验才能检出。'}</p>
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
