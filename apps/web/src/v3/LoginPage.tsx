import { useEffect, useState, useSyncExternalStore } from 'react';
import { rdLoginHref, workbenchRoot } from '../rd-transport';
import { Daybreak, StarMark } from './shell/Brand';
import './login.css';

function onRouteChange(update: () => void) {
  window.addEventListener('hashchange', update);
  return () => window.removeEventListener('hashchange', update);
}

export function WpsLoginPage() {
  const secure = window.isSecureContext && location.protocol === 'https:';
  const [failed, setFailed] = useState(false);
  // Accept only the canonical local meeting entry captured before the SDK starts.
  const [destination] = useState(() =>
    /^#\/v3\/meetings\/(?!\.{1,2}\?)[\w.-]{1,160}\?shell=3$/.test(location.hash) ? location.hash : '#/v3');
  useEffect(() => {
    if (!secure || failed) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
      setFailed(true);
    }, 45_000);
    // The first StrictMode effect is cleaned up before this import resolves.
    void import('../wps-login').then(({ loginWithWps }) => loginWithWps(controller.signal))
      .then(() => {
        if (!controller.signal.aborted) location.replace(workbenchRoot + destination);
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      }).finally(() => clearTimeout(timer));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [secure, failed, destination]);

  return (
    <main className="rd-login" aria-labelledby="rd-login-heading">
      <Daybreak/>
      <div className="rd-login-content">
        <StarMark/>
        <h1 id="rd-login-heading">登录 SkyCoder</h1>
        {secure && !failed ? <p role="status">正在确认你的 WPS 协作身份…</p> : <>
          <p role="alert">{secure ? 'WPS 登录未完成，请确认当前账号有权访问 SkyCoder。'
            : '当前连接不安全，请从 WPS 协作打开 SkyCoder 的 HTTPS 入口。'}</p>
          {secure && <button className="rd-login-action" type="button" onClick={() => setFailed(false)}>重新登录</button>}
          <small>你也可以在原工作台使用公司账号登录。</small>
        </>}
      </div>
    </main>
  );
}

export function LoginPage() {
  const href = useSyncExternalStore(onRouteChange, rdLoginHref);
  return (
    <main className="rd-login" aria-labelledby="rd-login-heading">
      <Daybreak/>
      <div className="rd-login-content">
        <StarMark/>
        <h1 id="rd-login-heading">登录 SkyCoder</h1>
        <p>和数字员工一起开发、评审和交付代码</p>
        <a className="rd-login-action" href={href}>
          使用公司账号登录
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h16m-6-6 6 6-6 6"/></svg>
        </a>
        <small>登录后将返回你刚才打开的页面</small>
      </div>
    </main>
  );
}
