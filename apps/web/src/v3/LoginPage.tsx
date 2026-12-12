import { useSyncExternalStore } from 'react';
import { rdLoginHref } from '../rd-transport';
import './login.css';

function onRouteChange(update: () => void) {
  window.addEventListener('hashchange', update);
  return () => window.removeEventListener('hashchange', update);
}

export function LoginPage() {
  const href = useSyncExternalStore(onRouteChange, rdLoginHref);
  return (
    <main className="rd-login" aria-labelledby="rd-login-heading">
      <div className="rd-login-panel">
        <header className="rd-login-visual">
          <div className="rd-login-brand">
            <span className="rd-login-wordmark">星伴</span>
            <span className="rd-login-product">研发工作台</span>
          </div>
        </header>
        <div className="rd-login-body">
          <div className="rd-login-content">
            <h1 id="rd-login-heading">登录星伴</h1>
            <p>登录后返回刚才打开的页面。</p>
            <a className="rd-login-action" href={href}>
              使用公司账号登录
              <span className="rd-login-arrow" aria-hidden="true">→</span>
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}
