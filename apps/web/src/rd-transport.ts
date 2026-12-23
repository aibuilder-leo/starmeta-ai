export const oidcMode = import.meta.env.VITE_RD_AUTH_MODE === 'oidc';
export const workbenchRoot = document.querySelector('base')?.getAttribute('href') ?? '/';
export const enterpriseApi = workbenchRoot + 'rd-api';
const localBase = import.meta.env.VITE_RD_API ?? '/rd-api';
const apiBase = oidcMode ? enterpriseApi : localBase;
/** 服务接口的完整地址，例如告警系统要调用的入站地址。 */
export function rdApiUrl(path: string): string { return new URL(apiBase + path, location.origin).href; }
const localToken = import.meta.env.VITE_RD_AUTH_MODE === 'oidc'
  ? undefined : (import.meta.env.VITE_STARMATE_DEV_SESSION ?? 'dev-session');

export interface RdIdentity {
  userId: string;
  displayName: string;
  csrfToken: string;
  provider?: 'wps';
  platformAdmin?: boolean;
  features?: { growth: boolean; projectMembers: boolean; projectIntegrations: boolean; employeeRoles: boolean; killSwitch?: boolean; employeeState?: boolean };
}

let identity: RdIdentity | undefined;
let lookup: Promise<RdIdentity | undefined> | undefined;
let requiresLogin = false;
const listeners = new Set<() => void>();
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

function loginRequired(): void {
  identity = undefined;
  if (!oidcMode || requiresLogin) return;
  requiresLogin = true;
  for (const listener of listeners) listener();
}

export function needsRdLogin(): boolean { return requiresLogin; }

export function onRdLoginRequired(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function rdLoginHref(): string {
  const returnTo = workbenchRoot + window.location.hash;
  return enterpriseApi + '/api/auth/login?' + new URLSearchParams({ returnTo }).toString();
}

async function readIdentity(): Promise<RdIdentity | undefined> {
  const response = await fetch(enterpriseApi + '/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) {
    loginRequired();
    return undefined;
  }
  if (!response.ok) throw new Error('无法读取登录状态，请稍后重试');
  const value: Partial<RdIdentity> = await response.json();
  if (typeof value.userId !== 'string' || typeof value.displayName !== 'string' || typeof value.csrfToken !== 'string') {
    throw new Error('无法读取登录状态，请稍后重试');
  }
  identity = { userId: value.userId, displayName: value.displayName, csrfToken: value.csrfToken, platformAdmin: value.platformAdmin === true,
    ...(value.provider === 'wps' ? { provider: value.provider } : {}),
    features: { growth: value.features?.growth === true, projectMembers: value.features?.projectMembers === true,
      projectIntegrations: value.features?.projectIntegrations === true, employeeRoles: value.features?.employeeRoles === true,
      killSwitch: value.features?.killSwitch === true, employeeState: value.features?.employeeState === true } };
  return identity;
}

export function rdIdentity(): Promise<RdIdentity | undefined> {
  if (!oidcMode || requiresLogin) return Promise.resolve(undefined);
  if (identity) return Promise.resolve(identity);
  lookup ??= readIdentity().finally(() => { lookup = undefined; });
  return lookup;
}

export async function rdFetch(path: string, init: RequestInit = {}): Promise<Response> {
  if (!path.startsWith('/api/') && !path.startsWith('/hooks/')) throw new Error('无效的工作台请求路径');
  const headers = new Headers(init.headers);
  const method = (init.method ?? 'GET').toUpperCase();
  if (oidcMode) {
    headers.delete('Authorization');
    if (!safeMethods.has(method)) {
      const session = await rdIdentity();
      if (!session) return Response.json({ error: { code: 'auth_required', message: '请先登录' } }, { status: 401 });
      headers.set('X-CSRF-Token', session.csrfToken);
    }
  } else if (localToken !== undefined) {
    headers.set('Authorization', 'Bearer ' + localToken);
  }
  const response = await fetch(apiBase + path, { ...init, headers, ...(oidcMode ? { credentials: 'same-origin' } : {}) });
  if (oidcMode && response.status === 401) loginRequired();
  return response;
}
