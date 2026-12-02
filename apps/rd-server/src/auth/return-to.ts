const STATIC_ROUTES = new Set([
  '', 'settings', 'settings/project', 'settings/model', 'settings/kill',
  'studio', 'studio/employees', 'studio/teams', 'studio/projects', 'studio/settings',
  'v2', 'v2/sessions', 'v2/employees', 'v2/projects', 'v2/auto', 'v2/knowledge', 'v2/knowledge/wiki', 'v2/settings',
  'v2/settings/engineers', 'v2/settings/runners', 'v2/settings/connections', 'v2/settings/gates', 'v2/settings/safety',
  'v3', 'v3/desk', 'v3/w', 'v3/duties', 'v3/proposals', 'v3/settings',
]);
const RESOURCE_ROUTES = new Set([
  's', 'studio/tasks', 'studio/employees', 'v2/s', 'v2/e', 'v3/w', 'v3/e', 'v3/p', 'v3/releases', 'v3/team',
]);

/** The transport decodes the returnTo parameter. Preserve the registered hash route and its query verbatim. */
export function loginReturnTo(input: string | undefined): string | undefined {
  if (input === undefined) return '/#/';
  if (input === '/') return input;
  if (!input.startsWith('/#/') || input.length > 2048 || /[^!-~]/.test(input)) return undefined;
  try {
    const decoded = decodeURIComponent(input);
    if (decoded.includes('\\') || Array.from(decoded).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      input.indexOf('#', 2) !== -1) return undefined;
    const path = input.slice(3).split('?', 1)[0] ?? '';
    const route = path.endsWith('/') ? path.slice(0, -1) : path;
    if (STATIC_ROUTES.has(route)) return input;
    const slash = route.lastIndexOf('/');
    const id = decodeURIComponent(route.slice(slash + 1));
    if (slash > 0 && RESOURCE_ROUTES.has(route.slice(0, slash)) &&
      /^[A-Za-z0-9._~-]{1,160}$/.test(id) && id !== '.' && id !== '..') return input;
  } catch { /* Invalid URL encoding. */ }
  return undefined;
}
