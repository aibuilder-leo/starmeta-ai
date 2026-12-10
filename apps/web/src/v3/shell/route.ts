/** 三栏外壳的路由：沿用 #/v3 前缀，旧外壳的地址不受影响。 */
export type ShellRoute =
  | { name: 'home' }
  | { name: 'chat'; id: string }
  | { name: 'group'; id: string }
  | { name: 'dm'; id: string }
  /** 管理类页面（项目、设置、值守、工作项列表、团队、发布）沿用现有页面。 */
  | { name: 'legacy' };

export function parseShellRoute(rawHash: string): ShellRoute {
  const hash = rawHash.replace(/^#/, '');
  const path = hash.split('?')[0] ?? '';
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'v3') parts.shift();
  try {
    const id = parts[1] ? decodeURIComponent(parts[1]) : undefined;
    if (parts[0] === 'chat' && id) return { name: 'chat', id };
    if (parts[0] === 'g' && id) return { name: 'group', id };
    if (parts[0] === 'dm' && id) return { name: 'dm', id };
    // 旧地址转发：工作项 → 任务群，员工 → 员工档案；管理类页面交给现有页面。
    if (parts[0] === 'w' && id) return { name: 'group', id };
    if (parts[0] === 'e' && id) return { name: 'dm', id };
    if (['p', 'settings', 'duties', 'w', 'team', 'releases', 'proposals'].includes(parts[0] ?? '')) return { name: 'legacy' };
  } catch { return { name: 'home' }; }
  return { name: 'home' };
}

export function shellLink(path: string): string {
  return '#/v3' + (path === '/' ? '' : path);
}

const storageKey = 'starmate-shell';

/** 开关：地址带 shell=3 打开、shell=0 关闭，并记住选择；默认关闭。 */
export function shellEnabled(): boolean {
  const query = new URLSearchParams(location.hash.split('?')[1] ?? location.search);
  const value = query.get('shell');
  try {
    if (value === '3') localStorage.setItem(storageKey, '3');
    if (value === '0') localStorage.removeItem(storageKey);
    return localStorage.getItem(storageKey) === '3';
  } catch { return value === '3'; }
}
