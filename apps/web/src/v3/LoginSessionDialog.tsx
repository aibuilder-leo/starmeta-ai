import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Button, Dialog, InlineError } from './ui';

export interface LoginSession {
  url: string;
  expiresAt: string;
}

type SessionView = LoginSession | 'loading' | 'expired';

export function LoginSessionButton({ projectId, systemId, kind = 'default', notify }: {
  projectId?: string | null; systemId?: string; kind?: 'default' | 'ghost'; notify: (message: string) => void;
}) {
  const [view, setView] = useState<SessionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const close = useCallback(() => {
    request.current++;
    setView(null);
  }, []);
  const expire = useCallback(() => setView('expired'), []);
  const open = async () => {
    if (view) return;
    if (!projectId || !systemId) { notify('没有可重新登录的系统'); return; }
    const attempt = ++request.current;
    setView('loading');
    try {
      const session = await api.loginSession(projectId, systemId);
      if (request.current === attempt) {
        setError(null);
        setView(Date.parse(session.expiresAt) > Date.now() ? session : 'expired');
      }
    } catch (error) {
      if (request.current !== attempt) return;
      close();
      setError(error instanceof Error ? error.message : '无法打开登录会话');
    }
  };

  return <>
    <Button kind={kind} onClick={() => void open()}>重新登录</Button>
    <InlineError message={error} onRetry={view ? undefined : open} onDismiss={() => setError(null)} />
    {view && <LoginSessionDialog session={view} onClose={close} onExpire={expire} />}
  </>;
}

export function LoginSessionDialog({ session, onClose, onExpire }: {
  session: SessionView; onClose: () => void; onExpire?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState('');
  const [expired, setExpired] = useState(false);
  const expiry = new Date(typeof session === 'object' ? session.expiresAt : NaN);
  const expiryMs = expiry.getTime();
  useEffect(() => {
    if (!Number.isFinite(expiryMs)) return;
    const timer = setTimeout(() => {
      setExpired(true);
      onExpire?.();
    }, Math.max(0, expiryMs - Date.now()));
    return () => clearTimeout(timer);
  }, [expiryMs, onExpire]);
  const valid = typeof session === 'object' && !expired && expiryMs > Date.now();

  const copy = async () => {
    if (!valid || expiryMs <= Date.now()) return;
    try {
      await navigator.clipboard.writeText(session.url);
      setFeedback('已复制地址');
    } catch {
      input.current?.focus();
      input.current?.select();
      setFeedback('无法自动复制，地址已选中，可手动复制。');
    }
  };
  return (
    <Dialog open title="一次性登录地址" onClose={onClose} testId="login-session-dialog">
      <div className="v3-form">
        {session === 'loading' ? <p role="status">正在获取登录地址…</p> : valid ? <>
          <label>登录地址<input ref={input} className="v3-mono" value={session.url} readOnly /></label>
          <p className="v3-tiny">有效期至 <time dateTime={session.expiresAt}>{expiry.toLocaleString('zh-CN')}</time>。请在有效期内打开。</p>
          {feedback && <p className="v3-tiny" role="status">{feedback}</p>}
        </> : <p role="status">地址已失效，请重新申请。</p>}
        <div className="v3-dialog-actions">
          <Button onClick={onClose}>{session === 'loading' ? '取消' : '完成'}</Button>
          <Button kind="primary" disabled={!valid} onClick={() => void copy()}>复制地址</Button>
        </div>
      </div>
    </Dialog>
  );
}
