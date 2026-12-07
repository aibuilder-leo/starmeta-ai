import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface GithubPreflightOptions {
  repo: string;
  branch?: string;
  token: string;
  /** 企业 GitHub 的 API 地址；缺省为公共 GitHub。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

interface Check { id: string; passed: boolean; status?: number; count?: number }

export async function githubPreflight({ repo, branch, token, baseUrl, fetchImpl = fetch }: GithubPreflightOptions): Promise<Check[]> {
  const api = (baseUrl?.trim() || 'https://api.github.com').replace(/\/$/, '');
  const parts = repo.split('/');
  if (!token || parts.length !== 2 || !parts.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')) {
    return [{ id: 'configuration', passed: false }];
  }
  const prefix = '/repos/' + parts.map(encodeURIComponent).join('/');
  const checks: Check[] = [];
  const get = async (path: string) => {
    try {
      const response = await fetchImpl(api + prefix + path, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      return { status: response.status, value: response.ok ? await response.json() as unknown : null };
    } catch { return { status: 0, value: null }; }
  };
  const repository = await get('');
  const metadata = repository.value as { default_branch?: string; archived?: boolean; disabled?: boolean; permissions?: { pull?: boolean } } | null;
  checks.push({ id: 'repository_readable', passed: Boolean(metadata?.default_branch && !metadata.archived && !metadata.disabled && metadata.permissions?.pull !== false), status: repository.status });
  const base = branch ?? metadata?.default_branch;
  if (!base) return checks;
  const baseline = await get('/branches/' + encodeURIComponent(base));
  const baselineInfo = baseline.value as { protected?: boolean; commit?: { sha?: string } } | null;
  checks.push({ id: 'baseline_branch_protected', passed: baselineInfo?.protected === true && /^[a-f0-9]{40}$/.test(baselineInfo.commit?.sha ?? ''), status: baseline.status });
  const refs = await get('/git/matching-refs/heads/starmate/');
  checks.push({ id: 'task_branches_inventory', passed: Array.isArray(refs.value), status: refs.status,
    ...(Array.isArray(refs.value) ? { count: refs.value.length } : {}) });
  let pulls = 0;
  let complete = false;
  let status = 0;
  for (let page = 1; page <= 10; page += 1) {
    const response = await get('/pulls?state=open&per_page=100&page=' + page);
    status = response.status;
    if (!Array.isArray(response.value)) break;
    const items = response.value as Array<{ head?: { ref?: string; repo?: { full_name?: string } } }>;
    pulls += items.filter((pull) => pull.head?.ref?.startsWith('starmate/') && pull.head.repo?.full_name?.toLowerCase() === repo.toLowerCase()).length;
    if (items.length < 100) { complete = true; break; }
  }
  checks.push({ id: 'open_task_pull_requests_inventory', passed: complete, status, ...(complete ? { count: pulls } : {}) });
  return checks;
}

async function main(env: NodeJS.ProcessEnv): Promise<number> {
  if (env.STARMATE_GITHUB_PREFLIGHT_AUTHORIZED !== '1') {
    process.stderr.write('GitHub 预检需要现场授权\n');
    return 2;
  }
  const checks = await githubPreflight({
    repo: env.GITHUB_REPO?.trim() ?? '',
    ...(env.GITHUB_BASE_BRANCH?.trim() ? { branch: env.GITHUB_BASE_BRANCH.trim() } : {}),
    token: env.GITHUB_TOKEN?.trim() ?? '',
  });
  process.stdout.write(JSON.stringify({ checks, writePermissions: 'requires_operator_confirmation' }) + '\n');
  return checks.every((check) => check.passed) ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.env).then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write('GitHub 预检执行失败\n');
    process.exitCode = 1;
  });
}
