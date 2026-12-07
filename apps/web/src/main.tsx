import { StrictMode, Suspense, lazy, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { needsRdLogin, onRdLoginRequired, rdLoginHref } from './rd-transport';
import './reset.css';

const V3App = lazy(() => import('./v3/App').then((module) => ({ default: module.V3App })));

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
    normalizeEntry();
    window.addEventListener('hashchange', normalizeEntry);
    return () => window.removeEventListener('hashchange', normalizeEntry);
  }, []);
  if (login) return <main style={{ maxWidth: 420, margin: '12vh auto', padding: 24 }}>
    <h1>登录星伴</h1>
    <p>登录后回到当前工作台页面。</p>
    <a href={rdLoginHref()}>使用公司账号登录</a>
  </main>;
  return <Suspense fallback={<Loading />}><V3App /></Suspense>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>);
