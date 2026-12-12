import { useEffect, useState } from 'react';
import { oidcMode, rdFetch, rdIdentity, type RdIdentity } from '../rd-transport';
import { useAction, Avatar, InlineError } from './ui';
import { LogoutIcon } from './icons';

export async function logoutAccount() {
  const response = await rdFetch('/api/auth/logout', { method: 'POST' });
  if (!response.ok && response.status !== 401) throw new Error('退出登录失败，请稍后重试');
  location.reload();
}

/** 侧栏底部的当前身份：账号、身份范围与退出登录（企业模式）。 */
export function AccountCard({ manageableCount }: { manageableCount: number }) {
  const [identity, setIdentity] = useState<RdIdentity | undefined | 'failed'>();
  const { run, busy, error, clear } = useAction('退出登录失败');
  useEffect(() => {
    let cancelled = false;
    rdIdentity().then((value) => { if (!cancelled) setIdentity(value); }).catch(() => { if (!cancelled) setIdentity('failed'); });
    return () => { cancelled = true; };
  }, []);
  const known = identity && identity !== 'failed' ? identity : undefined;
  const name = known?.displayName ?? (oidcMode ? (identity === 'failed' ? '账号信息暂不可用' : '正在读取…') : '本机开发会话');
  const role = !oidcMode ? '本地开发 · 不区分账号' : known?.platformAdmin ? '平台管理员'
    : manageableCount > 0 ? `负责 ${manageableCount} 个项目` : known ? '公司账号' : '';
  const logout = () => run(logoutAccount);
  return <div className="v3-account" data-testid="account-card">
    <Avatar name={name} id={known?.userId ?? name} />
    <div className="v3-account-text">
      <span className="v3-ellipsis v3-account-name" title={name}>{name}</span>
      {role && <span className="v3-ellipsis v3-account-role">{role}</span>}
    </div>
    {oidcMode && known && <button type="button" className="v3-icon-btn" aria-label="退出登录" title="退出登录" disabled={busy}
      data-testid="account-logout" onClick={() => void logout()}><LogoutIcon /></button>}
    <InlineError message={error} onDismiss={clear} />
  </div>;
}
