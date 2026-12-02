/**
 * 真实 GitLab 发布器只读预检（v2-lite 任务书 §9.2 第 1 条 / 现场用例 G1）。
 *
 * 约束：
 * - 只从环境变量读取配置；不读取任何凭证文件，也不写任何文件。
 * - 只发送 GET 请求。`createReadOnlyFetch` 会在发请求前拒绝非 GET 方法与配置外主机，
 *   且仓库地址（http remote）只做配置校验，不会执行 git 或任何写操作。
 * - 输出不含令牌与完整地址：只显示主机（可含端口）、分支名、MR iid、SHA 等非敏感值。
 * - 任一检查失败立即停止（fail-fast），后续检查标记为 skipped；预检本身没有任何写路径。
 * - 复用 `GitlabPublisher` 已有的只读 `inspect` 路径检查当前分支与 MR；项目、目标分支、
 *   分支保护与 `starmate/` 列表使用同一只读 fetch 包装器直接 GET。
 *
 * 退出码：0 通过；1 预检未通过；2 配置缺失或无效（未发起网络请求）；3 未预期错误。
 * 自测：`--self-test` 用本机 node:http mock 跑全部场景，不访问外网；通过为 0，失败为 1。
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { GitlabPublisher, type PublishRequest } from '../src/publisher';

export const PREFLIGHT_VERSION = 'w6-preflight-1';
const REQUIRED_ENV = ['GITLAB_TOKEN', 'GITLAB_BASE_URL', 'GITLAB_PROJECT_ID', 'GITLAB_HTTP_REMOTE'] as const;
const DEFAULT_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface PreflightConfig {
  /** 规范化后的 API 基地址（无尾部斜杠、无用户名密码）。 */
  baseUrl: string;
  token: string;
  projectId: string;
  httpRemote: string;
  /** 未显式指定时使用项目接口返回的默认分支。 */
  targetBranch: string | null;
  /** 可选：要核对的 `starmate/<会话号>` 分支。 */
  branch: string | null;
}

export interface PreflightConfigResult {
  config: PreflightConfig | null;
  /** 缺失的环境变量名（只写变量名，不写值）。 */
  missing: string[];
  /** 配置错误（只写原因，不写值）。 */
  errors: string[];
}

function flagValue(argv: string[], name: string): string | null {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  return argv[index + 1] ?? null;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** 使用 http 明文发送令牌只允许回环地址，避免在预检阶段把凭证暴露到网络上。 */
function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost';
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * 只读取环境变量与命令行参数；不做任何网络访问。
 * 缺项/非法项全部返回，供调用方打印“缺什么”，不打印具体值。
 */
export function loadPreflightConfig(env: NodeJS.ProcessEnv, argv: string[] = []): PreflightConfigResult {
  const missing: string[] = [];
  const errors: string[] = [];
  const values = {
    GITLAB_TOKEN: nonEmpty(env.GITLAB_TOKEN),
    GITLAB_BASE_URL: nonEmpty(env.GITLAB_BASE_URL),
    GITLAB_PROJECT_ID: nonEmpty(env.GITLAB_PROJECT_ID),
    GITLAB_HTTP_REMOTE: nonEmpty(env.GITLAB_HTTP_REMOTE),
  } as const;
  for (const name of REQUIRED_ENV) {
    if (!values[name]) missing.push(name);
  }

  let baseUrl: string | null = null;
  if (values.GITLAB_BASE_URL) {
    const parsed = parseUrl(values.GITLAB_BASE_URL);
    if (!parsed) errors.push('GITLAB_BASE_URL 不是有效地址');
    else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') errors.push('GITLAB_BASE_URL 必须是 http(s) 地址');
    else if (parsed.username || parsed.password) errors.push('GITLAB_BASE_URL 不得包含用户名或密码');
    else if (parsed.search || parsed.hash) errors.push('GITLAB_BASE_URL 不得包含查询串或锚点');
    else if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) errors.push('GITLAB_BASE_URL 使用明文 http 时只允许回环地址');
    else baseUrl = parsed.toString().replace(/\/+$/, '');
  }

  let httpRemote: string | null = null;
  if (values.GITLAB_HTTP_REMOTE) {
    const remote = parseUrl(values.GITLAB_HTTP_REMOTE);
    if (!remote) errors.push('GITLAB_HTTP_REMOTE 不是有效地址');
    else if (remote.protocol !== 'http:' && remote.protocol !== 'https:') errors.push('GITLAB_HTTP_REMOTE 必须是 http(s) 地址');
    else if (remote.username || remote.password) errors.push('GITLAB_HTTP_REMOTE 不得包含用户名或密码');
    else if (baseUrl && parseUrl(baseUrl)?.host !== remote.host) errors.push('GITLAB_HTTP_REMOTE 与 GITLAB_BASE_URL 主机不一致');
    else httpRemote = values.GITLAB_HTTP_REMOTE;
  }

  const rawTarget = flagValue(argv, '--target-branch') ?? nonEmpty(env.GITLAB_PREFLIGHT_TARGET_BRANCH);
  let targetBranch: string | null = null;
  if (rawTarget !== null) {
    if (/\s/.test(rawTarget)) errors.push('--target-branch/GITLAB_PREFLIGHT_TARGET_BRANCH 不得包含空白');
    else targetBranch = rawTarget;
  }

  const rawBranch = flagValue(argv, '--branch') ?? nonEmpty(env.GITLAB_PREFLIGHT_BRANCH);
  let branch: string | null = null;
  if (rawBranch !== null) {
    if (/\s/.test(rawBranch)) errors.push('--branch/GITLAB_PREFLIGHT_BRANCH 不得包含空白');
    else if (!rawBranch.startsWith('starmate/') || rawBranch === 'starmate/') errors.push('--branch/GITLAB_PREFLIGHT_BRANCH 必须是 starmate/<会话号>');
    else branch = rawBranch;
  }

  if (missing.length || errors.length || !values.GITLAB_TOKEN || !baseUrl || !values.GITLAB_PROJECT_ID || !httpRemote) {
    return { config: null, missing, errors };
  }
  return {
    config: { baseUrl, token: values.GITLAB_TOKEN, projectId: values.GITLAB_PROJECT_ID, httpRemote, targetBranch, branch },
    missing,
    errors,
  };
}

// ---------------------------------------------------------------------------
// 脱敏与只读请求
// ---------------------------------------------------------------------------

export interface RedactionSecrets {
  token?: string | null;
  baseUrl?: string | null;
  httpRemote?: string | null;
}

/**
 * 去掉令牌与完整地址：精确串替换为 `[redacted]`，其余 URL 只保留主机（可显示）。
 * 输出前统一调用，避免错误文本顺带打印地址或凭证。
 */
export function redactPreflight(text: string, secrets: RedactionSecrets = {}): string {
  let output = text;
  // 先整体替换 URL（含路径与内嵌用户名密码），只保留主机；再兜底替换裸令牌/基地址。
  output = output.replace(/https?:\/\/[^\s"'<>()]+/g, (match) => {
    const parsed = parseUrl(match);
    return parsed ? `[url:${parsed.host}]` : '[url]';
  });
  const exact = [secrets.token, secrets.baseUrl, secrets.httpRemote,
    secrets.baseUrl?.replace(/\/+$/, ''), secrets.httpRemote?.replace(/\/+$/, '')];
  for (const value of exact) {
    if (!value || value.length < 8) continue;
    output = output.split(value).join('[redacted]');
  }
  return output;
}

export interface RecordedCall {
  method: 'GET';
  /** 只记录路径，不记录主机、查询串与请求头；用于断言只发 GET。 */
  path: string;
}

export interface ReadOnlyFetchOptions {
  /** 允许访问的唯一 origin；其他主机直接拒绝，不发出请求。 */
  allowedOrigin: string;
  fetchImpl?: typeof fetch;
  record?: RecordedCall[];
  /** 测试注入：收到任何非 GET 方法或越界主机时计数（生产路径不暴露）。 */
  onRefused?: (reason: 'method' | 'origin' | 'url') => void;
}

/** GET-only fetch 包装器：非 GET、非法 URL 或配置外主机在发送前就被拒绝。 */
export function createReadOnlyFetch(options: ReadOnlyFetchOptions): typeof fetch {
  const base = options.fetchImpl ?? fetch;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      options.onRefused?.('method');
      throw new Error('read-only preflight refused a non-GET request');
    }
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      options.onRefused?.('url');
      throw new Error('read-only preflight got an invalid URL');
    }
    if (url.origin !== options.allowedOrigin) {
      options.onRefused?.('origin');
      throw new Error('read-only preflight refused a host outside GITLAB_BASE_URL');
    }
    options.record?.push({ method: 'GET', path: url.pathname });
    return base(input, { ...init, method: 'GET', redirect: 'error' });
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// 预检
// ---------------------------------------------------------------------------

export type PreflightStatus = 'pass' | 'fail' | 'skip';

export interface PreflightCheck {
  id: string;
  status: PreflightStatus;
  /** 已脱敏的说明；不含令牌、完整地址与请求头。 */
  detail: string;
}

export interface PreflightResult {
  ok: boolean;
  /** 只显示主机（可含端口）。 */
  host: string;
  /** 形如 `GET /api/v4/...`，只用于断言“只发 GET”，不打印。 */
  calls: string[];
  checks: PreflightCheck[];
}

interface ApiResponse {
  status: number;
  data: unknown;
}

async function apiGet(fetchImpl: typeof fetch, url: string, token: string, timeoutMs: number): Promise<ApiResponse> {
  const response = await fetchImpl(url, { method: 'GET', headers: { 'PRIVATE-TOKEN': token }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) return { status: response.status, data: null };
  try {
    return { status: response.status, data: (await response.json()) as unknown };
  } catch {
    return { status: response.status, data: null };
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function arrayOf(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function stringField(value: Record<string, unknown> | null, key: string): string | null {
  const item = value?.[key];
  return typeof item === 'string' ? item : null;
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

/** GitLab 分支保护可能是通配（如 `release/*`），匹配规则与 GitLab 文档一致。 */
function protectedPatternMatches(pattern: string, branch: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(branch);
}

function statusMessage(status: number): string {
  if (status === 401) return '令牌无效或已过期（HTTP 401）';
  if (status === 403) return '令牌权限不足（HTTP 403）';
  if (status === 404) return '项目或接口不可见（HTTP 404）';
  return `请求失败（HTTP ${status}）`;
}

/**
 * 执行只读预检。顺序：配置→HTTP remote→项目/令牌→目标分支→目标分支保护→starmate 分支与 MR
 * →当前分支/MR。任一失败立即停止，后续检查为 skipped。
 */
export async function runPreflight(config: PreflightConfig, options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): Promise<PreflightResult> {
  const host = parseUrl(config.baseUrl)?.host ?? 'unknown';
  const calls: RecordedCall[] = [];
  const readOnly = createReadOnlyFetch({ allowedOrigin: parseUrl(config.baseUrl)?.origin ?? '', fetchImpl: options.fetchImpl, record: calls });
  const projectPath = `/api/v4/projects/${encodeURIComponent(config.projectId)}`;
  const projectUrl = `${config.baseUrl}${projectPath}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const api = (path: string) => apiGet(readOnly, `${projectUrl}${path}`, config.token, timeoutMs);
  const checks: PreflightCheck[] = [];
  let failed = false;
  const add = (id: string, status: PreflightStatus, detail: string) => {
    checks.push({ id, status, detail });
    if (status === 'fail') failed = true;
    return !failed;
  };
  const skipRemaining = (reason: string) => {
    for (const id of ['project', 'target-branch', 'target-protected', 'starmate-branches', 'starmate-mrs', 'current-branch', 'read-only']) {
      if (!checks.some((check) => check.id === id)) checks.push({ id, status: 'skip', detail: reason });
    }
  };
  const unexpected = (error: unknown): string => (error instanceof Error && error.name === 'AbortError' ? '请求超时' : '网络请求失败（未输出地址或凭证）');

  add('config', 'pass', `配置完整；主机 ${host}；令牌已配置（不显示）；目标分支与当前分支见下`);
  add('http-remote', 'pass', '推送地址为 http(s) 且不含用户名密码，主机与 API 一致');

  // 1) 项目可达 + 令牌有效（GET /projects/:id）。
  let projectDefaultBranch: string | null = null;
  try {
    const project = await api('');
    const data = record(project.data);
    if (project.status !== 200 || !data) {
      add('project', 'fail', project.status === 200 ? '项目信息无法解析' : statusMessage(project.status));
    } else {
      projectDefaultBranch = stringField(data, 'default_branch');
      add('project', 'pass', `项目可达，令牌有效${projectDefaultBranch ? `；默认分支 ${projectDefaultBranch}` : ''}`);
    }
  } catch (error) {
    add('project', 'fail', unexpected(error));
  }
  if (failed) {
    skipRemaining('前置检查失败，未继续');
    return finish();
  }

  // 2) 目标分支存在（显式指定优先，否则用项目默认分支）。
  const targetBranch = config.targetBranch ?? projectDefaultBranch;
  let targetProtected: boolean | null = null;
  if (!targetBranch) {
    add('target-branch', 'fail', '未指定目标分支且项目未返回默认分支');
    skipRemaining('目标分支未知，未继续');
    return finish();
  }
  try {
    const response = await api(`/repository/branches/${encodeURIComponent(targetBranch)}`);
    const branch = record(response.data);
    if (response.status !== 200 || !branch) {
      add('target-branch', 'fail', response.status === 404 ? `目标分支 ${targetBranch} 不存在` : statusMessage(response.status));
    } else {
      const head = stringField(record(branch.commit), 'id');
      if (typeof branch.protected === 'boolean') targetProtected = branch.protected;
      add('target-branch', 'pass', `目标分支 ${targetBranch} 存在${head ? `（HEAD ${shortSha(head)}）` : ''}`);
    }
  } catch (error) {
    add('target-branch', 'fail', unexpected(error));
  }
  if (failed) {
    skipRemaining('目标分支检查失败，未继续');
    return finish();
  }

  // 3) 目标分支受保护：优先用分支对象的 protected 字段，缺失时读受保护分支列表。
  try {
    if (targetProtected === null) {
      const response = await api('/protected_branches?per_page=100');
      const list = arrayOf(response.data);
      if (response.status !== 200 || !list) {
        add('target-protected', 'fail', '无法读取分支保护列表，不能确认目标分支受保护');
      } else {
        const names = list.map((item) => stringField(record(item), 'name')).filter((name): name is string => Boolean(name));
        targetProtected = names.some((pattern) => protectedPatternMatches(pattern, targetBranch));
        add('target-protected', targetProtected ? 'pass' : 'fail',
          targetProtected ? `目标分支 ${targetBranch} 受保护` : `目标分支 ${targetBranch} 未受保护；现场前置要求目标分支 protected`);
      }
    } else {
      add('target-protected', targetProtected ? 'pass' : 'fail',
        targetProtected ? `目标分支 ${targetBranch} 受保护` : `目标分支 ${targetBranch} 未受保护；现场前置要求目标分支 protected`);
    }
  } catch (error) {
    add('target-protected', 'fail', unexpected(error));
  }
  if (failed) {
    skipRemaining('分支保护检查失败，未继续');
    return finish();
  }

  // 4) starmate/ 前缀下的远端分支。
  try {
    const response = await api(`/repository/branches?search=${encodeURIComponent('starmate/')}&per_page=100`);
    const list = arrayOf(response.data);
    if (response.status !== 200 || !list) {
      add('starmate-branches', 'fail', statusMessage(response.status));
    } else {
      const branches = list.map((item) => stringField(record(item), 'name'))
        .filter((name): name is string => typeof name === 'string' && name.startsWith('starmate/'))
        .sort();
      add('starmate-branches', 'pass',
        branches.length ? `已存在 ${branches.length} 个 starmate/ 分支：${branches.slice(0, 10).join('、')}${branches.length > 10 ? '…' : ''}` : '远端暂无 starmate/ 分支（首次发布属正常）');
    }
  } catch (error) {
    add('starmate-branches', 'fail', unexpected(error));
  }
  if (failed) {
    skipRemaining('starmate/ 分支检查失败，未继续');
    return finish();
  }

  // 5) starmate/ 前缀下当前打开的 MR（只读列表；不打印链接）。
  try {
    const response = await api('/merge_requests?state=opened&per_page=100');
    const list = arrayOf(response.data);
    if (response.status !== 200 || !list) {
      add('starmate-mrs', 'fail', statusMessage(response.status));
    } else {
      const mrs = list.map((item) => record(item)).filter((item): item is Record<string, unknown> => item !== null)
        .filter((mr) => (stringField(mr, 'source_branch') ?? '').startsWith('starmate/'));
      const rendered = mrs.map((mr) => `!${String(mr.iid ?? '?')} ${stringField(mr, 'source_branch') ?? ''}`.trim()).slice(0, 10);
      add('starmate-mrs', 'pass', mrs.length ? `当前打开 ${mrs.length} 个 starmate/ MR：${rendered.join('、')}${mrs.length > 10 ? '…' : ''}` : '当前没有打开的 starmate/ MR');
    }
  } catch (error) {
    add('starmate-mrs', 'fail', unexpected(error));
  }
  if (failed) {
    skipRemaining('MR 列表检查失败，未继续');
    return finish();
  }

  // 6) 可选：复用 GitlabPublisher 的只读 inspect 核对当前分支与它的 MR。
  if (!config.branch) {
    add('current-branch', 'skip', '未提供 --branch/GITLAB_PREFLIGHT_BRANCH，跳过当前分支/MR 核对');
  } else {
    try {
      const publisher = new GitlabPublisher({ baseUrl: config.baseUrl, token: config.token, projectId: config.projectId,
        httpRemote: config.httpRemote, fetchImpl: readOnly, requestTimeoutMs: timeoutMs });
      const observed = await publisher.inspect(preflightRequest(config, targetBranch));
      const parts = [observed.branchSha ? `远端分支 HEAD ${shortSha(observed.branchSha)}` : '远端尚无该分支'];
      if (observed.mr) parts.push(`MR !${observed.mr.iid} 状态 ${observed.mr.state}${observed.mr.sha ? `，MR HEAD ${shortSha(observed.mr.sha)}` : ''}`);
      else parts.push('没有该分支的 MR');
      if (observed.multipleOpenMrs) parts.push('发现多个打开的任务 MR，需要人工核对');
      add('current-branch', observed.multipleOpenMrs ? 'fail' : 'pass', `当前分支 ${config.branch}：${parts.join('；')}`);
    } catch (error) {
      add('current-branch', 'fail', error instanceof Error && error.name === 'AbortError' ? '读取当前分支/MR 超时' : '读取当前分支/MR 失败（只读，未写远端）');
    }
  }

  // 7) 内部不变式：整个过程只发生过 GET。
  const methodsOk = calls.every((call) => call.method === 'GET');
  add('read-only', methodsOk ? 'pass' : 'fail', methodsOk ? `本预检共 ${calls.length} 次请求，全部为 GET` : '检测到非 GET 请求，已拒绝');
  return finish();

  function finish(): PreflightResult {
    return { ok: !failed, host, calls: calls.map((call) => `${call.method} ${call.path}`), checks };
  }
}

function preflightRequest(config: PreflightConfig, targetBranch: string): PublishRequest {
  return {
    taskId: 'preflight', publicNumber: 'preflight', branch: config.branch ?? 'starmate/preflight',
    sha: '0'.repeat(40), title: 'preflight', description: 'preflight', delivery: 'merge_request',
    targetBranch, repoPath: '', cwd: '',
  };
}

/** 统一输出：只显示状态行 + 汇总；最后再过一遍脱敏。 */
export function formatPreflightResult(result: PreflightResult, secrets: RedactionSecrets = {}): string {
  const lines = [`GitLab 只读预检 ${PREFLIGHT_VERSION}（主机 ${result.host}）`];
  for (const check of result.checks) {
    lines.push(`${check.status.toUpperCase().padEnd(4)} ${check.id.padEnd(18)} ${check.detail}`);
  }
  lines.push(`只读请求 ${result.calls.length} 次；全部 GET：${result.calls.every((call) => call.startsWith('GET ')) ? '是' : '否'}`);
  lines.push(`结果：${result.ok ? '通过' : '未通过'}；未执行任何写操作（不推送、不建 MR、不改设置）`);
  return redactPreflight(lines.join('\n'), secrets);
}

// ---------------------------------------------------------------------------
// 本机 node:http mock（自测与测试共用；只监听 127.0.0.1 随机端口）
// ---------------------------------------------------------------------------

export interface MockBranch { name: string; sha: string; protected?: boolean }
export interface MockMr { iid: number; sourceBranch: string; targetBranch: string; sha: string; state?: string; description?: string }
export interface MockGitlabOptions {
  token: string;
  projectId: string;
  defaultBranch?: string;
  target?: MockBranch;
  branches?: MockBranch[];
  mrs?: MockMr[];
  projectStatus?: number;
  branchStatus?: number;
  protectedBranchesStatus?: number;
  /** 模拟旧版 GitLab：分支响应不带 `protected` 字段，迫使预检走受保护分支列表兜底。 */
  omitBranchProtected?: boolean;
}
export interface MockGitlabRequest { method: string; path: string; query: Record<string, string> }
export interface MockGitlabServer { baseUrl: string; requests: MockGitlabRequest[]; close: () => Promise<void> }

/** 最小合成 GitLab API；记录每个请求的方法，供测试断言“只发 GET”。 */
export async function startMockGitlab(options: MockGitlabOptions): Promise<MockGitlabServer> {
  const requests: MockGitlabRequest[] = [];
  const prefix = `/api/v4/projects/${encodeURIComponent(options.projectId)}`;
  const branches = (): MockBranch[] => [options.target, ...(options.branches ?? [])].filter((branch): branch is MockBranch => Boolean(branch));
  const reply = (response: ServerResponse, status: number, payload: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  };
  const server = createServer((request, response) => {
    const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => { query[key] = value; });
    requests.push({ method: request.method ?? 'GET', path: parsed.pathname, query });
    request.resume();
    if (request.method !== 'GET') {
      reply(response, 405, { message: 'mock accepts GET only' });
      return;
    }
    if ((request.headers['private-token'] ?? '') !== options.token) {
      reply(response, 401, { message: '401 Unauthorized' });
      return;
    }
    if (parsed.pathname === prefix) {
      if (options.projectStatus && options.projectStatus !== 200) { reply(response, options.projectStatus, { message: 'project error' }); return; }
      reply(response, 200, { id: 1, default_branch: options.defaultBranch ?? 'main', path_with_namespace: 'group/mock' });
      return;
    }
    if (parsed.pathname.startsWith(`${prefix}/repository/branches`)) {
      const rest = parsed.pathname.slice(`${prefix}/repository/branches`.length);
      if (rest.startsWith('/')) {
        const name = decodeURIComponent(rest.slice(1));
        if (options.branchStatus && options.branchStatus !== 200) { reply(response, options.branchStatus, { message: 'branch error' }); return; }
        const branch = branches().find((item) => item.name === name);
        if (!branch) { reply(response, 404, { message: '404 Branch Not Found' }); return; }
        reply(response, 200, { name: branch.name, ...(options.omitBranchProtected ? {} : { protected: branch.protected ?? false }), commit: { id: branch.sha } });
        return;
      }
      const search = query.search ?? '';
      const items = branches().filter((branch) => branch.name.includes(search))
        .map((branch) => ({ name: branch.name, ...(options.omitBranchProtected ? {} : { protected: branch.protected ?? false }), commit: { id: branch.sha } }));
      reply(response, 200, items);
      return;
    }
    if (parsed.pathname === `${prefix}/protected_branches`) {
      if (options.protectedBranchesStatus && options.protectedBranchesStatus !== 200) { reply(response, options.protectedBranchesStatus, { message: 'protected error' }); return; }
      reply(response, 200, branches().filter((branch) => branch.protected).map((branch) => ({ name: branch.name })));
      return;
    }
    if (parsed.pathname === `${prefix}/merge_requests`) {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo | null)?.port ?? 0}`;
      const items = (options.mrs ?? []).filter((mr) => (!query.source_branch || mr.sourceBranch === query.source_branch) &&
        (!query.target_branch || mr.targetBranch === query.target_branch) && (!query.state || query.state === 'all' || (mr.state ?? 'opened') === query.state))
        .map((mr) => ({ iid: mr.iid, web_url: `${origin}/mrs/${mr.iid}`, sha: mr.sha, state: mr.state ?? 'opened',
          description: mr.description ?? null, source_branch: mr.sourceBranch, target_branch: mr.targetBranch }));
      reply(response, 200, items);
      return;
    }
    reply(response, 404, { message: 'mock: unknown path' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

// ---------------------------------------------------------------------------
// 无网络自测
// ---------------------------------------------------------------------------

interface SelfTestCase { name: string; run: () => Promise<string | null> }
interface SelfTestServer { mock: MockGitlabServer; config: PreflightConfig; token: string }

async function mockFixture(overrides: Partial<MockGitlabOptions> = {}): Promise<SelfTestServer> {
  const token = 'synthetic-preflight-token-0001';
  const sha = 'a'.repeat(40);
  const mock = await startMockGitlab({
    token, projectId: '42', defaultBranch: 'main',
    target: { name: 'main', sha, protected: true },
    branches: [{ name: 'starmate/T-1001', sha, protected: false }],
    mrs: [{ iid: 7, sourceBranch: 'starmate/T-1001', targetBranch: 'main', sha, state: 'opened' }],
    ...overrides,
  });
  return {
    mock, token,
    config: { baseUrl: mock.baseUrl, token, projectId: '42', httpRemote: `${mock.baseUrl}/group/mock.git`, targetBranch: null, branch: 'starmate/T-1001' },
  };
}

function assertSelfTest(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

/** 用本机 mock 覆盖：通过路径、令牌失败 fail-fast、配置缺失、未受保护分支、非 GET 拒绝。 */
export async function runSelfTest(deps: { fetchImpl?: typeof fetch; write?: (line: string) => void } = {}): Promise<boolean> {
  const write = deps.write ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const cases: SelfTestCase[] = [
    {
      name: 'happy-path-get-only-and-redacted',
      run: async () => {
        const fixture = await mockFixture();
        try {
          const result = await runPreflight(fixture.config, { fetchImpl: deps.fetchImpl });
          const text = formatPreflightResult(result, { token: fixture.token, baseUrl: fixture.config.baseUrl });
          assertSelfTest(result.ok, 'expected preflight to pass');
          assertSelfTest(result.calls.length > 0 && result.calls.every((call) => call.startsWith('GET ')), 'expected GET-only calls');
          assertSelfTest(fixture.mock.requests.every((request) => request.method === 'GET'), 'expected mock to receive GET only');
          assertSelfTest(!text.includes(fixture.token), 'token leaked into output');
          assertSelfTest(!text.includes(fixture.config.baseUrl), 'base URL leaked into output');
          assertSelfTest(!text.includes('http://'), 'scheme leaked into output');
          assertSelfTest(text.includes(result.host), 'host should be visible');
          assertSelfTest(result.checks.some((check) => check.id === 'current-branch' && check.status === 'pass'), 'current branch check missing');
          return null;
        } finally { await fixture.mock.close(); }
      },
    },
    {
      name: 'token-rejected-fails-fast-without-writes',
      run: async () => {
        const fixture = await mockFixture();
        try {
          const result = await runPreflight({ ...fixture.config, token: 'wrong-synthetic-token-0002' });
          assertSelfTest(!result.ok, 'expected failure');
          assertSelfTest(result.calls.length === 1, `expected fail-fast after one request, got ${result.calls.length}`);
          assertSelfTest(result.checks.find((check) => check.id === 'project')?.status === 'fail', 'project check must fail');
          assertSelfTest(fixture.mock.requests.every((request) => request.method === 'GET'), 'expected GET only');
          return null;
        } finally { await fixture.mock.close(); }
      },
    },
    {
      name: 'missing-config-does-not-touch-network',
      run: async () => {
        let called = 0;
        const loaded = loadPreflightConfig({}, []);
        assertSelfTest(loaded.config === null, 'expected missing config');
        assertSelfTest(loaded.missing.length === 4, `expected 4 missing names, got ${loaded.missing.length}`);
        assertSelfTest(!loaded.missing.join(' ').includes('secret'), 'missing list must be names only');
        const fetchImpl = (async () => { called += 1; return new Response('{}'); }) as typeof fetch;
        if (loaded.config) await runPreflight(loaded.config, { fetchImpl });
        assertSelfTest(called === 0, 'network must not be touched without config');
        return null;
      },
    },
    {
      name: 'unprotected-target-branch-fails',
      run: async () => {
        const fixture = await mockFixture({ target: { name: 'main', sha: 'b'.repeat(40), protected: false } });
        try {
          const result = await runPreflight(fixture.config);
          assertSelfTest(!result.ok, 'expected unprotected branch to fail');
          assertSelfTest(result.checks.find((check) => check.id === 'target-protected')?.status === 'fail', 'protected check must fail');
          assertSelfTest(fixture.mock.requests.every((request) => request.method === 'GET'), 'expected GET only');
          return null;
        } finally { await fixture.mock.close(); }
      },
    },
    {
      name: 'non-get-request-refused-before-send',
      run: async () => {
        const fixture = await mockFixture();
        try {
          const recorder: RecordedCall[] = [];
          let refused = 0;
          const fetchImpl = createReadOnlyFetch({ allowedOrigin: new URL(fixture.config.baseUrl).origin, record: recorder, onRefused: () => { refused += 1; } });
          let error: Error | null = null;
          try { await fetchImpl(`${fixture.config.baseUrl}/api/v4/projects/42`, { method: 'POST', body: '{}' }); } catch (caught) { error = caught as Error; }
          assertSelfTest(error !== null, 'POST must be refused');
          assertSelfTest(refused === 1, 'refusal must be recorded');
          assertSelfTest(fixture.mock.requests.length === 0, 'nothing may reach the server');
          assertSelfTest(recorder.length === 0, 'refused request must not be recorded as a sent call');
          return null;
        } finally { await fixture.mock.close(); }
      },
    },
  ];

  let passed = 0;
  for (const item of cases) {
    try {
      const failure = await item.run();
      if (failure) throw new Error(failure);
      passed += 1;
      write(`PASS ${item.name}`);
    } catch (error) {
      write(`FAIL ${item.name}: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
  write(`self-test ${passed}/${cases.length} passed; no external network used`);
  return passed === cases.length;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `用法: tsx apps/rd-server/scripts/gitlab-preflight.ts [选项]
  --self-test                 用本机 node:http mock 自测，不访问外网
  --branch <starmate/编号>    核对指定任务分支的远端 SHA 与 MR（也可用 GITLAB_PREFLIGHT_BRANCH）
  --target-branch <名称>      目标分支；省略时用项目默认分支（也可用 GITLAB_PREFLIGHT_TARGET_BRANCH）
  --timeout-ms <毫秒>         单次只读请求超时，默认 ${DEFAULT_TIMEOUT_MS}
  --help                      显示本说明
环境变量（缺一即退出码 2，不发起网络请求）：
  GITLAB_TOKEN、GITLAB_BASE_URL、GITLAB_PROJECT_ID、GITLAB_HTTP_REMOTE
说明：只发 GET；输出不含令牌与完整地址（只显示主机）；未配置时明确失败；不执行任何写操作。`;

/** CLI 入口；返回退出码，便于测试与脚本复用。 */
export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (argv.includes('--self-test')) {
    return (await runSelfTest()) ? 0 : 1;
  }
  const loaded = loadPreflightConfig(env, argv);
  if (!loaded.config) {
    const reasons = [...loaded.missing.map((name) => `缺少 ${name}`), ...loaded.errors];
    process.stderr.write(`GitLab 只读预检未开始：${reasons.join('；')}\n`);
    process.stderr.write('未配置或配置无效，未发起任何网络请求；请按 .env.example 提供非生产项目的最小权限令牌。\n');
    return 2;
  }
  const rawTimeout = flagValue(argv, '--timeout-ms');
  const timeoutMs = rawTimeout === null ? DEFAULT_TIMEOUT_MS : Number(rawTimeout);
  const result = await runPreflight(loaded.config, { timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS });
  const text = formatPreflightResult(result, { token: loaded.config.token, baseUrl: loaded.config.baseUrl, httpRemote: loaded.config.httpRemote });
  process.stdout.write(`${text}\n`);
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch(() => { process.stderr.write('GitLab 只读预检无法完成（未输出地址或凭证）\n'); process.exitCode = 3; });
}
