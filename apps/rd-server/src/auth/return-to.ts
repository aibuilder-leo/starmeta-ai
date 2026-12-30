const STATIC_ROUTES = new Set([
  '', 'settings', 'settings/project', 'settings/model', 'settings/kill',
  'studio', 'studio/employees', 'studio/teams', 'studio/projects', 'studio/settings',
  'v2', 'v2/sessions', 'v2/employees', 'v2/projects', 'v2/auto', 'v2/knowledge', 'v2/knowledge/wiki', 'v2/settings',
  'v2/settings/engineers', 'v2/settings/runners', 'v2/settings/connections', 'v2/settings/gates', 'v2/settings/safety',
  'v3', 'v3/desk', 'v3/w', 'v3/duties', 'v3/proposals', 'v3/settings', 'v3/assistant',
  'v3/brief', 'v3/releases', 'v3/team', 'v3/chat', 'v3/admin/settings', 'v3/goals',
  ...['account', 'connectors', 'notify', 'runtime', 'integrations', 'kstaff', 'budget', 'stop', 'audit']
    .flatMap(tab => ['v3/admin/settings/' + tab, 'v3/settings/' + tab]),
]);
const RESOURCE_ROUTES = new Set([
  's', 'studio/tasks', 'studio/employees', 'v2/s', 'v2/e', 'v3/w', 'v3/e', 'v3/p', 'v3/releases', 'v3/team',
  'v3/brief', 'v3/chat', 'v3/dm', 'v3/g', 'v3/groups', 'v3/meetings', 'v3/admin/project', 'v3/assistant', 'v3/explore', 'v3/check', 'v3/goals',
]);
const PROJECT_TABS = new Set([
  'overview', 'intake', 'members', 'links', 'run', 'knowledge', 'duties', 'releases', 'integrations', 'conventions',
]);

/** The transport decodes the returnTo parameter. Preserve the registered hash route and its query verbatim. */
export function loginReturnTo(input: string | undefined, basePath = ''): string | undefined {
  if (input === undefined) return basePath + '/#/';
  if (!input.startsWith(basePath + '/')) return undefined;
  const route = allowedRoute(input.slice(basePath.length));
  return route === undefined ? undefined : basePath + route;
}

function allowedRoute(input: string): string | undefined {
  if (input === '/') return input;
  if (!input.startsWith('/#/') || input.length > 2048 || /[^!-~]/.test(input)) return undefined;
  try {
    const decoded = decodeURIComponent(input);
    if (decoded.includes('\\') || Array.from(decoded).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      input.indexOf('#', 2) !== -1) return undefined;
    const path = input.slice(3).split('?', 1)[0] ?? '';
    const route = path.endsWith('/') ? path.slice(0, -1) : path;
    // The global entry has no identifier. Keep rejecting an empty project segment.
    if (path === 'v3/explore' || path === 'v3/check' || STATIC_ROUTES.has(route)) return input;
    // Match the project tab separately so it can never stand in for a resource identifier.
    const project = /^v3\/(?:admin\/project|p)\/([^/]+)\/([^/]+)$/.exec(route);
    const slash = route.lastIndexOf('/');
    if (slash <= 0) return undefined;
    if (project) {
      if (!PROJECT_TABS.has(project[2] ?? '')) return undefined;
    } else if (!RESOURCE_ROUTES.has(route.slice(0, slash))) return undefined;
    const id = decodeURIComponent(project?.[1] ?? route.slice(slash + 1));
    if (/^[A-Za-z0-9._~-]{1,160}$/.test(id) && id !== '.' && id !== '..') return input;
  } catch { /* Invalid URL encoding. */ }
  return undefined;
}
