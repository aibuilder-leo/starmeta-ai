import { useSyncExternalStore } from 'react';
import { rdLoginHref } from '../rd-transport';
import { Daybreak, StarMark } from './shell/Brand';
import './login.css';

function onRouteChange(update: () => void) {
  window.addEventListener('hashchange', update);
  return () => window.removeEventListener('hashchange', update);
}

export function LoginPage() {
  const href = useSyncExternalStore(onRouteChange, rdLoginHref);
  return (
    <main className="rd-login" aria-labelledby="rd-login-heading">
      <Daybreak/>
      <div className="rd-login-content">
        <StarMark/>
        <h1 id="rd-login-heading">登录星伴</h1>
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
