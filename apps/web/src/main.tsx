import { StrictMode, Suspense, lazy, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { needsRdLogin, onRdLoginRequired } from './rd-transport';
import { LoginPage } from './v3/LoginPage';
import './reset.css';
import { shellEnabled } from './v3/shell/route';

const V3App = lazy(() => import('./v3/App').then((module) => ({ default: module.V3App })));
const ShellApp = lazy(() => import('./v3/shell/ShellApp').then((module) => ({ default: module.ShellApp })));
const shellOn = shellEnabled();

/** 只保留 v3 工作台：旧入口（v2-lite、#/v2、#/studio）一律转到 v3。 */
function normalizeEntry(): void {
  const hash = location.hash;
  if (!(hash === '#/v3' || hash.startsWith('#/v3/') || hash.startsWith('#/v3?'))) location.replace('#/v3');
}

function Loading() {
  return <div style={{ padding: 24, fontSize: 13.5, color: '#77777F' }}>正在加载…</div>;
}

function Root() {
  const [login, setLogin] = useState(needsRdLogin);
  useEffect(() => {
    const update = () => setLogin(needsRdLogin());
    const unsubscribe = onRdLoginRequired(update);
    update();
    return unsubscribe;
  }, []);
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
  return <Suspense fallback={<Loading />}>{shellOn ? <ShellApp /> : <>{document.querySelector('meta[name="starmate-shell"]')?.getAttribute('content') === 'on' &&
    <div role="status">新版界面已上线，旧版将在下个版本移除。<a href="#/v3?shell=3">进入新版</a></div>}<V3App /></>}</Suspense>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>);
