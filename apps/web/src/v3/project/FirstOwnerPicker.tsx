import { useEffect, useRef, useState } from 'react';
import type { DirectoryAccount, FirstProjectOwner } from '@starmeta-ai/contracts/rd/browser';
import { rdIdentity } from '../../rd-transport';
import { RdApiError } from '../../studio/api';
import { api } from '../api';
import { Button } from '../ui';

export function FirstOwnerPicker({ issuer, onChange }: { issuer: string; onChange: (owner: FirstProjectOwner | null) => void }) {
  const [self, setSelf] = useState<DirectoryAccount | null>(null);
  const [chosen, setChosen] = useState<DirectoryAccount | null>(null);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const [accounts, setAccounts] = useState<DirectoryAccount[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'denied' | 'failed'>('idle');
  const [revision, setRevision] = useState(0);
  const [manual, setManual] = useState(false);
  const [sub, setSub] = useState('');
  const selected = chosen ?? self;
  const userId = selected?.userId;

  useEffect(() => {
    let mounted = true;
    void rdIdentity().then(identity => {
      if (mounted && identity) setSelf({ issuer, userId: identity.userId, displayName: identity.displayName });
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [issuer]);

  useEffect(() => {
    const query = search.trim();
    setAccounts([]);
    if (!query || manual) { setStatus('idle'); return; }
    setStatus('loading');
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.projectOwnerDirectory(query, controller.signal).then(users => {
        if (!controller.signal.aborted) { setAccounts(users); setStatus('ready'); }
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setStatus(error instanceof RdApiError && [401, 403, 404].includes(error.status) ? 'denied' : 'failed');
      });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, manual, revision]);

  useEffect(() => {
    if (status === 'denied') onChange(null);
    else if (manual) onChange(sub.trim() ? { issuer, sub: sub.trim() } : null);
    else onChange(userId ? { userId } : null);
  }, [issuer, manual, onChange, status, sub, userId]);

  if (status === 'denied') return <p role="status">当前账号无法选择项目负责人。</p>;
  return <fieldset className="v3-owner-picker">
    <legend>首任负责人</legend>
    {!manual && <>
      <p aria-live="polite">已选负责人 {selected?.displayName ?? '请选择账号'}</p>
      {chosen && self && chosen.userId !== self.userId && <Button kind="ghost" onClick={() => setChosen(null)}>改为当前账号</Button>}
      <label>搜索负责人<input ref={searchInput} type="search" maxLength={255} placeholder="姓名或已验证邮箱前缀" value={search} onChange={event => setSearch(event.target.value)} /></label>
      {status === 'loading' && <p role="status">正在搜索…</p>}
      {status === 'failed' && <p role="status">账号搜索失败。<Button kind="ghost" onClick={() => setRevision(value => value + 1)}>重试</Button></p>}
      {status === 'ready' && (accounts.length ? <ul className="v3-rows" aria-label="匹配的账号">{accounts.map(account =>
        <li key={account.userId}><button type="button" className="v3-btn v3-btn-ghost v3-owner-result" aria-pressed={selected?.userId === account.userId}
          onClick={() => { setChosen(account); setSearch(''); searchInput.current?.focus(); }}>
          {account.displayName} <span className="v3-tiny v3-wrap">{account.userId}</span>
        </button></li>)}</ul> : <p role="status">没有匹配的已登录账号。</p>)}
    </>}
    <details onToggle={event => setManual(event.currentTarget.open)}>
      <summary>高级选项（手填 OIDC sub）</summary>
      <label>首任负责人 OIDC sub<input value={sub} maxLength={255} onChange={event => setSub(event.target.value)} /></label>
    </details>
  </fieldset>;
}
