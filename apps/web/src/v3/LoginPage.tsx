import { rdLoginHref } from '../rd-transport';
import './login.css';

export function LoginPage() {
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
            <a className="rd-login-action" href={rdLoginHref()}>
              使用公司账号登录
              <span className="rd-login-arrow" aria-hidden="true">→</span>
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}
