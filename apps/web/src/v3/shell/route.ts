/** 三栏外壳的路由：沿用 #/v3 前缀，旧外壳的地址不受影响。 */
export type ShellRoute =
  | { name: 'home' }
  | { name: 'brief'; id?: string }
  | { name: 'chat'; id: string }
  | { name: 'group'; id: string }
  | { name: 'dm'; id: string }
  | { name: 'discussion'; id: string }
  | { name: 'meetings'; id: string }
  | { name: 'admin'; section: 'project' | 'settings'; id?: string; tab: string }
  /** 管理类页面（项目、设置、值守、工作项列表、团队、发布）沿用现有页面。 */
  | { name: 'legacy' };

export function parseShellRoute(rawHash: string): ShellRoute {
  const hash = rawHash.replace(/^#/, '');
  const path = hash.split('?')[0] ?? '';
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'v3') parts.shift();
  try {
    const id = parts[1] ? decodeURIComponent(parts[1]) : undefined;
    if (parts[0] === 'admin' && id === 'project' && parts[2]) return { name: 'admin', section: 'project', id: decodeURIComponent(parts[2]), tab: projectTab(parts[3]) };
    if (parts[0] === 'admin' && id === 'settings') return { name: 'admin', section: 'settings', tab: settingsTab(parts[2]) };
    if (parts[0] === 'p' && id) return { name: 'admin', section: 'project', id, tab: projectTab(parts[2]) };
    if (parts[0] === 'settings') return { name: 'admin', section: 'settings', tab: settingsTab(id) };
    if (parts[0] === 'duties') return { name: 'admin', section: 'project', tab: 'duties' };
    if (parts[0] === 'team') {
      const root = new URLSearchParams(hash.split('?')[1]).get('root') || id;
      if (root) return { name: 'group', id: root };
    }
    if (parts[0] === 'releases') return { name: 'admin', section: 'project', tab: 'releases' };
    if (parts[0] === 'brief') return { name: 'brief', ...(id ? { id } : {}) };
    if (parts[0] === 'chat' && id) return { name: 'chat', id };
    if (parts[0] === 'g' && id) return { name: 'group', id };
    if (parts[0] === 'groups' && id) return { name: 'discussion', id };
    if (parts[0] === 'meetings' && id) return { name: 'meetings', id };
    if (parts[0] === 'dm' && id) return { name: 'dm', id };
    // 旧地址转发：工作项 → 任务群，员工 → 员工档案；管理类页面交给现有页面。
    if (parts[0] === 'w' && id) return { name: 'group', id };
    if (parts[0] === 'e' && id) return { name: 'dm', id };
    if (['p', 'settings', 'duties', 'w', 'team', 'proposals'].includes(parts[0] ?? '')) return { name: 'legacy' };
  } catch { return { name: 'home' }; }
  return { name: 'home' };
}

export const projectTabs = { overview: '概览', members: '成员', links: '连接', run: '运行', knowledge: '约定与知识', duties: '值守', releases: '发布' };
export const settingsTabs = { account: '账号', notify: '通知', runtime: '运行', budget: '预算', stop: '紧急停用', audit: '审计' };
function projectTab(tab?: string) {
  if (tab === 'integrations') return 'links';
  if (tab === 'conventions') return 'knowledge';
  return tab && Object.hasOwn(projectTabs, tab) ? tab : 'overview';
}
function settingsTab(tab?: string) { return tab && Object.hasOwn(settingsTabs, tab) ? tab : 'account'; }
export function adminLink(section: 'project' | 'settings', tab: string, id?: string) {
  return shellLink(section === 'settings' ? '/admin/settings/' + tab : '/admin/project/' + encodeURIComponent(id ?? '') + '/' + tab);
}

export function shellLink(path: string): string {
  return '#/v3' + (path === '/' ? '' : path);
}

const storageKey = 'starmate-shell';

export function shellMode(): 'on' | 'off' | 'opt-in' {
  const mode = document.querySelector<HTMLMetaElement>('meta[name="starmate-shell"]')?.content;
  return mode === 'on' || mode === 'off' ? mode : 'opt-in';
}

/** 开关：地址带 shell=3 打开、shell=0 关闭，并记住选择。运维回退优先于本地选择。 */
export function shellEnabled(): boolean {
  const mode = shellMode();
  if (mode === 'off') return false;
  const query = new URLSearchParams(location.hash.split('?')[1] ?? location.search);
  const value = query.get('shell');
  try {
    if (value === '3' || value === '0') localStorage.setItem(storageKey, value);
    const saved = localStorage.getItem(storageKey);
    return saved === '3' || (saved !== '0' && mode === 'on');
  } catch { return value === '3' || (value !== '0' && mode === 'on'); }
}
