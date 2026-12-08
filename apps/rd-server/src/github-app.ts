import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';

export interface GithubAppInstallation {
  repo: string;
  token(): Promise<string>;
  installationId(): Promise<number>;
  intakeToken(): Promise<string>;
}

const permissions = { contents: 'write', pull_requests: 'write' };
const intakePermissions = { issues: 'read', pull_requests: 'read' };
const connectorPermissions = { ...intakePermissions, contents: 'read' };

function appJwt(appId: string, key: KeyObject): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: appId, iat: now - 60, exp: now + 8 * 60 })).toString('base64url');
  const message = header + '.' + payload;
  return message + '.' + sign('RSA-SHA256', Buffer.from(message), key).toString('base64url');
}

export function githubAppFromEnv(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): (GithubAppInstallation & {
  readAccess(): Promise<{ token: string; installationId: number }>;
}) | undefined {
  const appId = env.GITHUB_APP_ID?.trim();
  const keyFile = env.GITHUB_APP_PRIVATE_KEY_FILE?.trim();
  if (!appId && !keyFile) return undefined;
  if (!appId || !/^\d+$/.test(appId) || !keyFile || env.GITHUB_TOKEN?.trim()) {
    throw new Error('填写 GitHub App ID 和私钥文件，并清空 GITHUB_TOKEN');
  }
  const repo = env.GITHUB_REPO?.trim() ?? '';
  const [owner, name] = repo.split('/');
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || name === '.' || name === '..') {
    throw new Error('GitHub App 需要指定 GITHUB_REPO 为 owner/repo');
  }
  const api = URL.parse(env.GITHUB_BASE_URL?.trim() || 'https://api.github.com');
  if (!api || api.protocol !== 'https:' || api.username || api.password || api.search || api.hash) {
    throw new Error('GitHub App 需要无凭证的 HTTPS API 地址');
  }
  const baseUrl = api.href.replace(/\/$/, '');
  let key: KeyObject;
  try {
    key = createPrivateKey(readFileSync(keyFile));
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
  } catch {
    throw new Error('GitHub App 私钥文件不可读或不是 RSA 私钥');
  }

  const request = async <T>(path: string, jwt: string, body?: object): Promise<T> => {
    let response: Response;
    try {
      response = await fetchImpl(baseUrl + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + jwt, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
          ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new RdError(ErrorCodes.not_ready, 'GitHub App 授权服务暂不可用');
    }
    if ([401, 403, 404, 422].includes(response.status)) {
      throw new RdError(ErrorCodes.unauthorized_action, 'GitHub App 缺少该仓库的安装或发布权限');
    }
    if (!response.ok) throw new RdError(ErrorCodes.not_ready, 'GitHub App 授权服务暂不可用');
    try { return await response.json() as T; }
    catch { throw new RdError(ErrorCodes.not_ready, 'GitHub App 授权响应无效'); }
  };

  const installationId = async (jwt = appJwt(appId, key)): Promise<number> => {
    const installation = await request<{ id?: unknown; suspended_at?: unknown }>(
      `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}/installation`, jwt);
    if (typeof installation?.id !== 'number' || !Number.isSafeInteger(installation.id) || installation.id <= 0 || installation.suspended_at) {
      throw new RdError(ErrorCodes.unauthorized_action, 'GitHub App 安装不可用');
    }
    return installation.id;
  };

  const mint = async (scope: Record<string, string> = permissions) => {
    const jwt = appJwt(appId, key);
    const id = await installationId(jwt);
    const issued = await request<{ token?: unknown; expires_at?: unknown; repositories?: Array<{ full_name?: unknown }> }>(
      `/app/installations/${id}/access_tokens`, jwt, { repositories: [name], permissions: scope });
    const expiresAt = typeof issued?.expires_at === 'string' ? Date.parse(issued.expires_at) : NaN;
    const repositories = issued?.repositories;
    const fullName = Array.isArray(repositories) && repositories.length === 1 ? repositories[0]?.full_name : undefined;
    if (typeof issued?.token !== 'string' || !issued.token.trim() || !(expiresAt > Date.now() + 60_000)
      || typeof fullName !== 'string' || fullName.toLowerCase() !== repo.toLowerCase()) {
      throw new RdError(ErrorCodes.unauthorized_action, 'GitHub App 未签发可用的单仓令牌');
    }
    return { value: issued.token, installationId: id, refreshAt: Math.min(expiresAt - 60_000, Date.now() + 60_000) };
  };

  let cached: Awaited<ReturnType<typeof mint>> | undefined;
  let pending: ReturnType<typeof mint> | undefined;
  let readCached: Awaited<ReturnType<typeof mint>> | undefined;
  let readPending: ReturnType<typeof mint> | undefined;
  return {
    repo,
    installationId,
    async intakeToken() { return (await mint(intakePermissions)).value; },
    async token() {
      if (cached && cached.refreshAt > Date.now()) return cached.value;
      pending ??= mint().finally(() => { pending = undefined; });
      cached = await pending;
      return cached.value;
    },
    async readAccess() {
      if (!readCached || readCached.refreshAt <= Date.now()) {
        readPending ??= mint(connectorPermissions).finally(() => { readPending = undefined; });
        readCached = await readPending;
      }
      return { token: readCached.value, installationId: readCached.installationId };
    },
  };
}
