import { StrictMode, Suspense, lazy, useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { needsRdLogin, oidcMode, onRdLoginRequired, rdIdentity } from './rd-transport';
import { LoginPage, WpsLoginPage } from './v3/LoginPage';
import './reset.css';
import { shellEnabled, shellMode } from './v3/shell/route';

const V3App = lazy(() => import('./v3/App').then((module) => ({ default: module.V3App })));
const ShellApp = lazy(() => import('./v3/shell/ShellApp').then((module) => ({ default: module.ShellApp })));
// A WPS launch must establish its own identity before any previous OIDC session is read.
const wpsEntry = oidcMode && new URLSearchParams(location.search).get('wps') === '1';
const shellOn = !wpsEntry && shellEnabled();

/** 只保留 v3 工作台：旧入口（v2-lite、#/v2、#/studio）一律转到 v3。 */
function normalizeEntry(): void {
  const hash = location.hash;
  if (!(hash === '#/v3' || hash.startsWith('#/v3/') || hash.startsWith('#/v3?'))) location.replace('#/v3');
}

function Loading() {
  return <div className="rd-startup" role="status"><span>正在加载 SkyCoder…</span></div>;
}

function Root() {
  const login = useSyncExternalStore(onRdLoginRequired, needsRdLogin);
  const [access, setAccess] = useState<'checking' | 'ready' | 'failed'>(oidcMode ? 'checking' : 'ready');
  // Do not mount a workspace or start its streams before the first OIDC check.
  useEffect(() => {
    if (login || access !== 'checking') return;
    let current = true;
    rdIdentity().then(user => {
      if (current && user) setAccess('ready');
    }).catch(() => { if (current) setAccess('failed'); });
    return () => { current = false; };
  }, [access, login]);
  useEffect(() => {
    // 只改地址中的 shell 参数不会刷新页面：检测到开关变化时重新加载一次。
    const switchShell = () => { if (shellEnabled() !== shellOn) location.reload(); };
    window.addEventListener('hashchange', switchShell);
    return () => window.removeEventListener('hashchange', switchShell);
  }, []);
  useEffect(() => {
    normalizeEntry();
    window.addEventListener('hashchange', normalizeEntry);
    return () => window.removeEventListener('hashchange', normalizeEntry);
  }, []);
  if (login) return <LoginPage />;
  if (access === 'checking') return <Loading />;
  if (access === 'failed') return <main className="rd-startup">
    <p role="alert">暂时无法确认登录状态</p>
    <button type="button" onClick={() => setAccess('checking')}>重新连接</button>
  </main>;
  return <Suspense fallback={<Loading />}>{shellOn ? <ShellApp /> : <>{shellMode() === 'on' &&
    <div role="status">新版界面已上线，旧版将在下个版本移除。<a href="#/v3?shell=3">进入新版</a></div>}<V3App /></>}</Suspense>;
}

createRoot(document.getElementById('root')!).render(<StrictMode>{wpsEntry ? <WpsLoginPage /> : <Root />}</StrictMode>);
