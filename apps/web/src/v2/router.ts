export interface Route { name: string; id?: string; params: URLSearchParams }

/**
 * The hidden v2 entry lives under `#/v2`. `readRoute` strips that prefix when it
 * is supplied; links generated through `sessionLink`/`routeLink` keep it so the
 * hidden entry stays inside its own namespace.
 */
let linkPrefix = '';

export function setLinkPrefix(prefix: string): void { linkPrefix = prefix; }

function stripPrefix(hash: string, prefix: string): string {
  if (!prefix) return hash;
  const bare = prefix.slice(1); // '#/v2' → '/v2'
  if (hash === bare) return '/';
  if (hash.startsWith(`${bare}/`)) return hash.slice(bare.length);
  if (hash.startsWith(`${bare}?`)) return `/${hash.slice(bare.length)}`;
  if (hash.startsWith(`${bare}#`)) return `/${hash.slice(bare.length)}`;
  return hash;
}

export function readRoute(prefix = ''): Route {
  const hash = stripPrefix(location.hash.slice(1) || '/', prefix);
  const [path, query = ''] = hash.split('?');
  const parts = (path ?? '/').split('/').filter(Boolean);
  return { name: parts[0] ?? 'home', id: parts[1] ? decodeURIComponent(parts[1]) : undefined, params: new URLSearchParams(query) };
}

export function sessionLink(id: string, prefix = linkPrefix): string {
  const path = `/s/${encodeURIComponent(id)}`;
  return prefix ? `${prefix}${path}` : `#${path}`;
}

/** Absolute hash for a v2 page path such as `/sessions`. */
export function routeLink(path: string, prefix = linkPrefix): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return prefix ? `${prefix}${normalized}` : `#${normalized}`;
}
