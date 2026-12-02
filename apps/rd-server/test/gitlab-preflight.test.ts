import { afterEach, describe, expect, it } from 'vitest';
import {
  createReadOnlyFetch,
  formatPreflightResult,
  loadPreflightConfig,
  redactPreflight,
  runPreflight,
  runSelfTest,
  startMockGitlab,
  type MockGitlabOptions,
  type MockGitlabServer,
  type PreflightConfig,
  type RecordedCall,
} from '../scripts/gitlab-preflight';

/**
 * §9.2 第 1 条的合成回归：只发 GET、无写请求、输出脱敏、失败时立即停止。
 * 全部请求打到本机 127.0.0.1 的 node:http mock，不访问真实 GitLab。
 */

const sha = 'a'.repeat(40);
const token = 'synthetic-preflight-token-0001';
const servers: MockGitlabServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

async function mockFixture(overrides: Partial<MockGitlabOptions> = {}): Promise<{ mock: MockGitlabServer; config: PreflightConfig }> {
  const mock = await startMockGitlab({
    token,
    projectId: '42',
    defaultBranch: 'main',
    target: { name: 'main', sha, protected: true },
    branches: [{ name: 'starmate/T-1001', sha, protected: false }],
    mrs: [{ iid: 7, sourceBranch: 'starmate/T-1001', targetBranch: 'main', sha, state: 'opened' }],
    ...overrides,
  });
  servers.push(mock);
  const config: PreflightConfig = {
    baseUrl: mock.baseUrl,
    token,
    projectId: '42',
    httpRemote: `${mock.baseUrl}/group/mock.git`,
    targetBranch: null,
    branch: 'starmate/T-1001',
  };
  return { mock, config };
}

function envFor(baseUrl: string, extras: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    GITLAB_TOKEN: token,
    GITLAB_BASE_URL: baseUrl,
    GITLAB_PROJECT_ID: '42',
    GITLAB_HTTP_REMOTE: `${baseUrl}/group/mock.git`,
    ...extras,
  };
}

describe('GitLab read-only preflight', () => {
  it('loads configuration from environment variables and reports only missing names', () => {
    const empty = loadPreflightConfig({}, []);
    expect(empty.config).toBeNull();
    expect(empty.missing).toEqual(['GITLAB_TOKEN', 'GITLAB_BASE_URL', 'GITLAB_PROJECT_ID', 'GITLAB_HTTP_REMOTE']);
    expect(JSON.stringify(empty)).not.toContain(token);

    const partial = loadPreflightConfig({ GITLAB_TOKEN: 'inline-secret-value' }, []);
    expect(partial.config).toBeNull();
    expect(partial.missing).toEqual(['GITLAB_BASE_URL', 'GITLAB_PROJECT_ID', 'GITLAB_HTTP_REMOTE']);
    expect(JSON.stringify(partial)).not.toContain('inline-secret-value');
  });

  it('rejects malformed or unsafe configuration without touching the network', () => {
    const invalidScheme = loadPreflightConfig(envFor('https://git.example', { GITLAB_BASE_URL: 'ftp://git.example' }), []);
    expect(invalidScheme.config).toBeNull();
    expect(invalidScheme.errors).toContain('GITLAB_BASE_URL 必须是 http(s) 地址');

    const userinfo = loadPreflightConfig(envFor('https://git.example', { GITLAB_BASE_URL: 'https://user:pass@git.example' }), []);
    expect(userinfo.config).toBeNull();
    expect(userinfo.errors).toContain('GITLAB_BASE_URL 不得包含用户名或密码');

    const mismatch = loadPreflightConfig(envFor('https://git.example', { GITLAB_HTTP_REMOTE: 'https://other.example/group/repo.git' }), []);
    expect(mismatch.config).toBeNull();
    expect(mismatch.errors).toContain('GITLAB_HTTP_REMOTE 与 GITLAB_BASE_URL 主机不一致');

    const badBranch = loadPreflightConfig(envFor('https://git.example'), ['--branch', 'main']);
    expect(badBranch.config).toBeNull();
    expect(badBranch.errors).toContain('--branch/GITLAB_PREFLIGHT_BRANCH 必须是 starmate/<会话号>');
  });

  it('sends only GET requests and passes every read-only check', async () => {
    const { mock } = await mockFixture();
    const loaded = loadPreflightConfig(envFor(mock.baseUrl), ['--branch', 'starmate/T-1001']);
    expect(loaded.config).not.toBeNull();
    const result = await runPreflight(loaded.config!, { timeoutMs: 5_000 });

    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => `${check.id}:${check.status}`)).toEqual([
      'config:pass',
      'http-remote:pass',
      'project:pass',
      'target-branch:pass',
      'target-protected:pass',
      'starmate-branches:pass',
      'starmate-mrs:pass',
      'current-branch:pass',
      'read-only:pass',
    ]);
    // 预检自己的记录与 mock 实际收到的请求都只能是 GET。
    expect(result.calls.length).toBe(mock.requests.length);
    expect(result.calls.every((call) => call.startsWith('GET '))).toBe(true);
    expect(mock.requests.every((request) => request.method === 'GET')).toBe(true);
    // 当前分支检查复用了 GitlabPublisher.inspect 的只读路径：先读分支 SHA，再读 MR 列表。
    expect(result.checks.find((check) => check.id === 'starmate-mrs')?.detail).toContain('!7');
    expect(result.checks.find((check) => check.id === 'current-branch')?.detail).toContain('MR !7');
  });

  it('formats output without the token or the complete address, but with the host', async () => {
    const { mock } = await mockFixture();
    const loaded = loadPreflightConfig(envFor(mock.baseUrl), ['--branch', 'starmate/T-1001']);
    const result = await runPreflight(loaded.config!, { timeoutMs: 5_000 });
    const text = formatPreflightResult(result, { token, baseUrl: loaded.config!.baseUrl, httpRemote: loaded.config!.httpRemote });
    expect(text).not.toContain(token);
    expect(text).not.toContain(loaded.config!.baseUrl);
    expect(text).not.toContain('http://');
    expect(text).toContain(result.host);
    expect(text).toContain('结果：通过');
    expect(text).toContain('全部 GET：是');
  });

  it('refuses any non-GET request before it reaches the server', async () => {
    const { mock, config } = await mockFixture();
    const calls: RecordedCall[] = [];
    let refused = 0;
    const readOnly = createReadOnlyFetch({ allowedOrigin: new URL(config.baseUrl).origin, record: calls, onRefused: () => { refused += 1; } });
    await expect(readOnly(`${config.baseUrl}/api/v4/projects/42`, { method: 'POST', body: '{}' })).rejects.toThrow('non-GET');
    await expect(readOnly(`${config.baseUrl}/api/v4/projects/42`, { method: 'PUT', body: '{}' })).rejects.toThrow('non-GET');
    await expect(readOnly(`${config.baseUrl.replace('127.0.0.1', '127.0.0.2')}/api/v4/projects/42`)).rejects.toThrow('host outside');
    expect(refused).toBe(3);
    expect(calls).toEqual([]);
    expect(mock.requests).toEqual([]);
  });

  it('stops after the first failed check when the token is rejected', async () => {
    const { mock, config } = await mockFixture();
    const result = await runPreflight({ ...config, token: 'wrong-synthetic-token-0002' }, { timeoutMs: 5_000 });
    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === 'project')).toMatchObject({ status: 'fail' });
    expect(result.checks.find((check) => check.id === 'project')?.detail).toContain('HTTP 401');
    expect(result.calls).toHaveLength(1);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests.every((request) => request.method === 'GET')).toBe(true);
    expect(result.checks.filter((check) => check.status === 'skip').map((check) => check.id)).toEqual([
      'target-branch', 'target-protected', 'starmate-branches', 'starmate-mrs', 'current-branch', 'read-only',
    ]);
  });

  it('fails closed for a missing or unprotected target branch', async () => {
    const missing = await mockFixture();
    const missingResult = await runPreflight({ ...missing.config, targetBranch: 'release' }, { timeoutMs: 5_000 });
    expect(missingResult.ok).toBe(false);
    expect(missingResult.checks.find((check) => check.id === 'target-branch')).toMatchObject({ status: 'fail' });
    expect(missingResult.checks.find((check) => check.id === 'target-branch')?.detail).toContain('不存在');

    const unprotected = await mockFixture({ target: { name: 'main', sha, protected: false } });
    const unprotectedResult = await runPreflight(unprotected.config, { timeoutMs: 5_000 });
    expect(unprotectedResult.ok).toBe(false);
    expect(unprotectedResult.checks.find((check) => check.id === 'target-protected')).toMatchObject({ status: 'fail' });
    expect(unprotectedResult.checks.find((check) => check.id === 'target-protected')?.detail).toContain('未受保护');
    expect(unprotected.mock.requests.every((request) => request.method === 'GET')).toBe(true);
  });

  it('reads protected branches through the fallback list when the branch omits the flag', async () => {
    const { mock, config } = await mockFixture({ omitBranchProtected: true });
    const result = await runPreflight(config, { timeoutMs: 5_000 });
    expect(result.ok).toBe(true);
    expect(result.checks.find((check) => check.id === 'target-protected')).toMatchObject({ status: 'pass' });
    // 分支响应缺 protected 字段时，必须再发一次 GET /protected_branches 才能确认。
    expect(mock.requests.some((request) => request.path.endsWith('/protected_branches'))).toBe(true);
    expect(mock.requests.every((request) => request.method === 'GET')).toBe(true);
  });

  it('skips the current-branch check when no task branch is supplied', async () => {
    const { config } = await mockFixture();
    const result = await runPreflight({ ...config, branch: null }, { timeoutMs: 5_000 });
    expect(result.ok).toBe(true);
    expect(result.checks.find((check) => check.id === 'current-branch')).toMatchObject({ status: 'skip' });
  });

  it('redacts tokens and complete URLs from arbitrary text and formatted results', () => {
    const redacted = redactPreflight(`token=${token} url=${'https://git.example'}/group/project`, { token, baseUrl: 'https://git.example' });
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain('group/project');
    expect(redacted).toContain('[url:git.example]');

    const synthetic = {
      ok: false, host: 'git.example', calls: ['GET /api/v4/projects/42'],
      checks: [{ id: 'project', status: 'fail' as const, detail: `失败 ${token} https://git.example/group/project` }],
    };
    const text = formatPreflightResult(synthetic, { token, baseUrl: 'https://git.example' });
    expect(text).not.toContain(token);
    expect(text).not.toContain('https://git.example/group/project');
    expect(text).toContain('git.example');
    expect(text).toContain('结果：未通过');
  });

  it('reports an unreachable or erroring project without printing the address', async () => {
    const { mock, config } = await mockFixture({ projectStatus: 500 });
    const result = await runPreflight(config, { timeoutMs: 5_000 });
    const text = formatPreflightResult(result, { token, baseUrl: config.baseUrl });
    expect(result.ok).toBe(false);
    expect(result.calls).toHaveLength(1);
    expect(result.checks.find((check) => check.id === 'project')?.detail).toContain('HTTP 500');
    expect(text).not.toContain(config.baseUrl);
    expect(mock.requests.every((request) => request.method === 'GET')).toBe(true);
  });

  it('passes its own no-network self-test', async () => {
    const lines: string[] = [];
    const ok = await runSelfTest({ write: (line) => lines.push(line) });
    expect(ok).toBe(true);
    expect(lines.filter((line) => line.startsWith('PASS '))).toHaveLength(5);
    expect(lines.at(-1)).toContain('5/5 passed');
    expect(lines.join('\n')).not.toContain(token);
  }, 20_000);
});
