import { useEffect, useRef, useState } from 'react';
import type { GitHubLogin } from '@starmeta-ai/contracts/rd';
import { browserRequestId } from '../../../browser-request-id';
import { rd } from '../../http';

const device = 'https://github.com/login/device';
function request<T>(body: object, signal?: AbortSignal) {
  return rd<T>('/api/me/connectors', { method: 'POST', body, signal, idempotencyKey: browserRequestId() });
}

export function GitHubConnect({
  flow,
  version,
  connected,
}: {
  flow: GitHubLogin['flow'];
  version: string | null;
  connected: () => void;
}) {
  const [waiting, setWaiting] = useState<Extract<GitHubLogin, { flow: 'device' }>>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const life = useRef<AbortController | undefined>(undefined);
  const onSuccess = useRef(connected);
  useEffect(() => {
    onSuccess.current = connected;
  }, [connected]);
  useEffect(() => {
    const c = new AbortController();
    life.current = c;
    return () => c.abort();
  }, []);
  useEffect(() => {
    if (!waiting) return;
    const c = new AbortController();
    const { challenge, expiresAt } = waiting;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (Date.now() >= expiresAt) throw Error('授权码已过期，请重新连接 GitHub。');
        const result = await request<{ ok?: boolean; interval?: number; reconnecting?: boolean }>(
          { action: 'github-poll', challenge },
          c.signal
        );
        if (c.signal.aborted) return;
        if (result.interval) {
          setError(result.reconnecting ? 'GitHub 连接暂时中断，正在重试。请保留此页，无需重新输入已提交的短码。' : '');
          timer = setTimeout(poll, result.interval * 1000 + 200);
          return;
        }
        if (!result.ok) throw Error('未完成 GitHub 授权，请重试。');
        setError('');
        setWaiting(undefined);
        onSuccess.current();
      } catch (e) {
        if (c.signal.aborted) return;
        setError(e instanceof Error ? e.message : '授权失败，请重试。');
        setWaiting(undefined);
      }
    };
    timer = setTimeout(poll, waiting.interval * 1000 + 200);
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [waiting]);

  async function login() {
    if (version && !confirm('重新连接 GitHub 会撤销相关项目委托，之后需逐个重新授权。继续吗？')) return;
    const signal = life.current?.signal;
    const popup = flow === 'device' ? window.open('about:blank', '_blank') : null;
    if (popup) popup.opener = null;
    setOpening(true);
    setError('');
    try {
      const result = await request<GitHubLogin>({ action: 'github-login', version }, signal);
      if (signal?.aborted) {
        popup?.close();
        return;
      }
      if (result.flow !== flow) throw Error('授权配置已更新，请刷新页面。');
      if (result.flow === 'web') {
        const target = new URL(result.url);
        if (
          target.origin !== 'https://github.com' ||
          target.pathname !== '/login/oauth/authorize' ||
          target.username ||
          target.password
        )
          throw Error('GitHub 授权地址无效');
        location.assign(target.href);
      } else {
        if (popup && !popup.closed) popup.location.replace(device);
        setWaiting(result);
      }
    } catch (e) {
      popup?.close();
      if (!signal?.aborted) setError(e instanceof Error ? e.message : '无法打开 GitHub');
    } finally {
      setOpening(false);
    }
  }
  return (
    <>
      {waiting ? (
        <div className="cx-device" role="status">
          在{' '}
          <a href={device} target="_blank" rel="noopener noreferrer">
            GitHub 授权页 ↗
          </a>{' '}
          输入 <strong>{waiting.userCode}</strong>。完成后本页会自动更新。
          <button
            className="btn sm"
            onClick={() => {
              void request({ action: 'github-cancel', challenge: waiting.challenge }).catch(() => undefined);
              setError('');
              setWaiting(undefined);
            }}
          >
            取消授权
          </button>
        </div>
      ) : (
        <button className={'btn sm' + (version ? '' : ' ink')} disabled={opening} onClick={() => void login()}>
          {opening ? '正在打开…' : version ? '重新授权 GitHub ↗' : '连接 GitHub ↗'}
        </button>
      )}
      {error && (
        <small role="alert" className="cx-error">
          {error}
        </small>
      )}
    </>
  );
}
