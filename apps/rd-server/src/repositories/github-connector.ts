import { z } from 'zod';
import { ErrorCodes, RdError, personalRepositoryAddress } from '@starmeta-ai/contracts/rd';

export const githubItems = z.array(z.object({
  number: z.number().int().positive(), title: z.string().min(1), created_at: z.iso.datetime(), updated_at: z.iso.datetime(),
  user: z.object({ type: z.string(), login: z.string().max(100) }).nullable(),
  pull_request: z.object({}).nullish(),
}));

export const githubRepository = z.object({
  id: z.number().int().positive(),
  full_name: z.string(),
  default_branch: z.string().min(1).max(120),
});

export const connectorRepository = githubRepository.extend({ installation_id: z.number().int().positive() });
export const connectorIssueQuery = z.object({
  installation: z.coerce.number().int().positive(),
  since: z.iso.datetime(),
  page: z.coerce.number().int().min(1).max(5),
}).strict();
export const githubConnectorActor = 'github-connector';
// Public GitHub traffic can be rate-limited at the provider edge. Keep the
// connector request alive long enough for a real repository checkout instead
// of turning a slow but valid public repository into a generic failure.
export const githubCheckoutTimeoutMs = 15 * 60_000;

export class GithubConnector {
  constructor(readonly repository: string, private readonly origin: string, private readonly token: string) {}

  get gitRemote() { return this.origin + '/github/git'; }
  get authorization() { return 'Bearer ' + this.token; }

  private async request(path: string, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(18_000);
    try {
      const response = await fetch(this.origin + path, {
        headers: { authorization: this.authorization },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.ok) return await response.json() as unknown;
    } catch {
      // Connector errors never expose upstream response bodies or deployment credentials.
    }
    throw new RdError(ErrorCodes.not_ready, 'GitHub 连接器暂不可用');
  }

  private publicPath(repository: string) {
    if (personalRepositoryAddress('https://github.com/' + repository, null)?.repository !== repository)
      throw new RdError(ErrorCodes.validation, '请核对公开仓库地址');
    return '/github/public/' + repository;
  }

  publicRemote(repository: string) { return this.origin + this.publicPath(repository) + '/git'; }
  async publicInfo(repository: string) {
    return this.request(this.publicPath(repository) + '/head').catch(() => {
      throw new RdError(ErrorCodes.not_ready, '无法核验公开仓库，请检查仓库地址和可见性。私有仓库请先保存地址。');
    });
  }

  async repositoryInfo(signal?: AbortSignal) {
    const result = connectorRepository.parse(await this.request('/github/repository', signal));
    if (result.full_name.toLowerCase() !== this.repository.toLowerCase()) {
      throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 连接器返回的仓库与配置不符');
    }
    return result;
  }

  async issues(installationId: number, since: string, page: number, signal: AbortSignal) {
    const query = new URLSearchParams({ installation: String(installationId), since, page: String(page) });
    return githubItems.parse(await this.request('/github/issues?' + query, signal));
  }
}

export function githubConnectorFromEnv(env: NodeJS.ProcessEnv): GithubConnector | undefined {
  const endpoint = env.STARMATE_GITHUB_CONNECTOR_ORIGIN?.trim();
  const token = env.STARMATE_GITHUB_CONNECTOR_TOKEN?.trim();
  const repo = env.STARMATE_GITHUB_CONNECTOR_REPO?.trim();
  if (!endpoint && !token && !repo) return;
  const url = URL.parse(endpoint ?? '');
  const privateHost = url?.hostname === '127.0.0.1' || url?.hostname.endsWith('.svc.cluster.local');
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && privateHost)) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !token || !/^[a-f0-9]{64}$/.test(token) || !repo || !/^[\w-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('GitHub 连接器配置不完整或地址不受信任');
  }
  return new GithubConnector(repo, url.origin, token);
}
