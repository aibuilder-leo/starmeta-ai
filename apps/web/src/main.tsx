import { StrictMode, Suspense, lazy, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LiteApp } from './lite/App';
import { needsRdLogin, onRdLoginRequired, rdLoginHref } from './rd-transport';
import './reset.css';

// X9: the default entry only loads v2-lite. Studio and the hidden v2 regression entry are
// split into their own chunks; studio.css is imported by StudioApp so it loads with it.
const StudioApp = lazy(() => import('./studio/StudioApp').then((module) => ({ default: module.StudioApp })));
const V2App = lazy(() => import('./v2/App').then((module) => ({ default: module.V2App })));
// v3 常驻研发员工界面：隐藏入口，懒加载，不改默认入口的首屏体积。
const V3App = lazy(() => import('./v3/App').then((module) => ({ default: module.V3App })));

type Entry = 'studio' | 'v2' | 'v3' | 'lite';

/** #/studio → v1 studio, #/v2 → hidden v2 regression entry, everything else → v2-lite. */
function entryOf(): Entry {
  const hash = location.hash;
  if (hash.startsWith('#/studio')) return 'studio';
  if (hash === '#/v2' || hash.startsWith('#/v2/') || hash.startsWith('#/v2?')) return 'v2';
  if (hash === '#/v3' || hash.startsWith('#/v3/') || hash.startsWith('#/v3?')) return 'v3';
  return 'lite';
}

function Loading() {
  return <div style={{ padding: 24, fontSize: 13.5, color: '#77777F' }}>正在加载…</div>;
}

function Root() {
  const [entry, setEntry] = useState<Entry>(entryOf);
  const [login, setLogin] = useState(needsRdLogin);
  useEffect(() => {
    const update = () => setLogin(needsRdLogin());
    const unsubscribe = onRdLoginRequired(update);
    update();
    return unsubscribe;
  }, []);
  useEffect(() => {
    const update = () => setEntry(entryOf());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  if (login) return <main style={{ maxWidth: 420, margin: '12vh auto', padding: 24 }}>
    <h1>登录星伴</h1>
    <p>登录后回到当前工作台页面。</p>
    <a href={rdLoginHref()}>使用公司账号登录</a>
  </main>;
  if (entry === 'studio') return <Suspense fallback={<Loading />}><StudioApp /></Suspense>;
  if (entry === 'v2') return <Suspense fallback={<Loading />}><V2App /></Suspense>;
  if (entry === 'v3') return <Suspense fallback={<Loading />}><V3App /></Suspense>;
  return <LiteApp />;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>);
