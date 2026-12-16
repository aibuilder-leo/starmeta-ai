import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix, join } from 'node:path';
import { assertProtectedRepositoryPath, assertRelativeRepositoryPath, decodeWorkspaceText, searchPathMatches } from '../runtime-files';
import type {
  SandboxAcquireRequest, SandboxCandidate, SandboxDescription, SandboxEntry, SandboxExecChunk, SandboxExecRequest,
  SandboxExecResult, SandboxHandle, SandboxHealth, SandboxProvider, SandboxReadResult, SandboxReconcileState, SandboxSearchOptions,
  SandboxSearchResults, SandboxWriteOptions,
} from './sandbox';
import { SANDBOX_READ_MAX_BYTES } from './sandbox';

export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
const MAX_SEARCH_ARGUMENT_BYTES = 64 * 1024;
const MAX_SEARCH_OUTPUT_BYTES = 256 * 1024;

/** Run every path join inside the sandbox and reject existing symlinks in every component. */
function guardPath(path: string): string {
  const components = path === '.' ? [] : path.split('/');
  return components.map((_, index) => 'test ! -L ' + shellQuote('./' + components.slice(0, index + 1).join('/')) + ' && ').join('');
}

/**
 * v3 沙箱提供方：E2B 兼容后端（技术方案 5.1 / 开发计划 V13c）。
 *
 * 一份实现同时对接 **E2B** 与 **CubeSandbox**（CubeSandbox 兼容 E2B 接口），只用于
 * 构建与测试不依赖内网的项目（内网依赖走 Pod 后端）。所有请求经注入的 `fetch`，
 * 凭证只来自服务端环境变量；本模块不读环境变量、不发真实请求。
 *
 * 已知限制（准入清单 K-3）：E2B 只有 `allowInternetAccess` 一个布尔开关，没有按主机
 * 白名单。因此 `egress` 为空即断网运行；`egress` 非空时**拒绝**而不是放宽成“全通”。
 */
export interface E2bSandboxOptions {
  /** 形如 `https://api.e2b.dev` 或 CubeSandbox 的兼容网关地址。 */
  apiUrl: string;
  apiKey: string;
  templateId: string;
  /** HTTPS gateway implementing the StarMate JSON /commands contract for one sandbox. */
  envdUrlTemplate?: string;
  /** 沙箱存活时长上限（E2B 默认 900 秒、上限 86400 秒）。 */
  timeoutSeconds?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class E2bSandboxError extends Error {
  constructor(readonly code: 'e2b_unavailable' | 'e2b_rejected' | 'e2b_unknown_outcome' | 'e2b_not_supported',
    message: string) {
    super(message);
    this.name = 'E2bSandboxError';
  }
}

function validateEndpoint(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new E2bSandboxError('e2b_rejected', '沙箱服务地址无效'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new E2bSandboxError('e2b_rejected', '沙箱服务需要不含凭据的 HTTPS 地址');
  }
}

export class E2bCompatibleSandboxProvider implements SandboxProvider {
  readonly id: SandboxDescription['id'] = 'agentkit-e2b';
  protected readonly workspace: string = '/workspace';
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutSeconds: number;
  private readonly requestTimeoutMs: number;
  private readonly instanceTokens = new Map<string, string>();
  private admission: { available: boolean; reason?: string } = { available: false, reason: 'admission_probe_not_run' };

  constructor(private readonly options: E2bSandboxOptions) {
    if (!options.apiUrl || !options.apiKey || !options.templateId) throw new E2bSandboxError('e2b_unavailable', '沙箱连接尚未配置');
    validateEndpoint(options.apiUrl);
    if (options.envdUrlTemplate) {
      if (!options.envdUrlTemplate.includes('{sandboxId}')) throw new E2bSandboxError('e2b_rejected', '沙箱命令网关地址缺少实例占位符');
      validateEndpoint(options.envdUrlTemplate.replaceAll('{sandboxId}', 'sandbox'));
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutSeconds = Math.min(86_400, Math.max(900, options.timeoutSeconds ?? 3_600));
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  setAdmission(result: { available: boolean; reason?: string }): void {
    this.admission = result;
  }

  health(purpose?: SandboxAcquireRequest['purpose']): SandboxHealth {
    if (purpose === 'verify') return { available: false, reason: 'independent_verifier_unavailable' };
    return this.admission.available ? { available: true } : { available: false, reason: this.admission.reason ?? 'admission_probe_failed' };
  }

  describe(): SandboxDescription {
    return { id: this.id, version: 'e2b-compatible-v1', isolation: 'micro-vm', network: 'none',
      limits: { wallMs: this.timeoutSeconds * 1000, memoryMb: 4096, cpus: 2 } };
  }

  private async request(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.options.apiUrl.replace(/\/$/, '')}${path}`, {
        method: init.method ?? 'GET',
        headers: { 'x-api-key': this.options.apiKey, 'content-type': 'application/json' },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch {
      throw new E2bSandboxError('e2b_unknown_outcome', '沙箱请求结果不明');
    }
  }

  async acquire(req: SandboxAcquireRequest): Promise<SandboxHandle> {
    if (!this.health().available) throw new E2bSandboxError('e2b_unavailable', '沙箱提供方不可用，未创建沙箱');
    if (req.purpose === 'verify') throw new E2bSandboxError('e2b_not_supported', '该网关无法提供独立候选校验，请使用已准入的 Pod 验证沙箱');
    // K-3：没有按主机白名单；白名单非空时拒绝，绝不把“按主机放行”降级成“全通”。
    if (req.egress.length > 0) {
      throw new E2bSandboxError('e2b_not_supported', '该后端不支持出网白名单，需断网运行或改用 Pod 后端');
    }
    const created = await this.request('/sandboxes', { method: 'POST', body: {
      templateID: this.options.templateId,
      metadata: { taskId: req.taskId, employeeId: req.employeeId, purpose: req.purpose, epoch: String(req.epoch) },
      timeout: this.timeoutSeconds,
      secure: true,
      allowInternetAccess: false,
    } });
    if (!created.ok) throw new E2bSandboxError('e2b_rejected', '沙箱创建被拒绝');
    const json = await created.json() as { sandboxID?: unknown; sandboxId?: unknown; envdAccessToken?: unknown };
    const sandboxId = typeof json.sandboxID === 'string' ? json.sandboxID : typeof json.sandboxId === 'string' ? json.sandboxId : '';
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sandboxId)) throw new E2bSandboxError('e2b_unknown_outcome', '沙箱创建未返回可识别的实例');
    if (typeof json.envdAccessToken === 'string' && /^[\x21-\x7e]+$/.test(json.envdAccessToken) && json.envdAccessToken !== this.options.apiKey) {
      this.instanceTokens.set(sandboxId, json.envdAccessToken);
    }
    return { sandboxId, remoteRef: sandboxId };
  }

  private envdUrl(sandboxId: string, path: string): string {
    const tpl = this.options.envdUrlTemplate?.trim();
    if (!tpl) throw new E2bSandboxError('e2b_not_supported', 'E2B 兼容后端的运行时动作需要配置 envd 地址模板，未接入真实环境');
    const base = tpl.replaceAll('{sandboxId}', encodeURIComponent(sandboxId)).replace(/\/$/, '');
    return `${base}${path}`;
  }

  private checkedPath(path: string): string {
    try {
      if (/[\r\n]/u.test(path)) throw new Error('invalid path');
      const normalized = assertRelativeRepositoryPath(path || '.');
      assertProtectedRepositoryPath(normalized, []);
      return normalized || '.';
    } catch {
      throw new E2bSandboxError('e2b_rejected', '沙箱路径必须是仓库相对路径');
    }
  }

  protected async runEnvdShell(sandboxId: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const url = this.envdUrl(sandboxId, '/commands');
    const instanceToken = this.instanceTokens.get(sandboxId);
    if (!instanceToken) throw new E2bSandboxError('e2b_unavailable', '缺少当前沙箱的实例授权');
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'X-Access-Token': instanceToken, 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: '/bin/sh', args: ['-c', command], timeoutMs }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + 5_000)]) : AbortSignal.timeout(timeoutMs + 5_000),
      });
    } catch {
      if (signal?.aborted) return { exitCode: 130, stdout: '', stderr: '' };
      throw new E2bSandboxError('e2b_unknown_outcome', '沙箱命令执行结果不明');
    }
    if (!res.ok) throw new E2bSandboxError('e2b_rejected', '沙箱命令被拒绝');
    const json = await res.json() as { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      exitCode: typeof json.exitCode === 'number' ? json.exitCode : 1,
      stdout: typeof json.stdout === 'string' ? json.stdout : '',
      stderr: typeof json.stderr === 'string' ? json.stderr : '',
    };
  }

  async importBundle(sandboxId: string, bundlePath: string, digest: string, checkout: string): Promise<void> {
    this.envdUrl(sandboxId, '/commands');
    const bundle = readFileSync(bundlePath);
    const actual = `sha256:${createHash('sha256').update(bundle).digest('hex')}`;
    if (actual !== digest) throw new E2bSandboxError('e2b_rejected', '基线 bundle 摘要校验失败');
    const result = await this.runEnvdShell(sandboxId,
      `mkdir -p /workspace /tmp && base64 -d > /tmp/baseline.bundle <<'STARMATE_E2B'\n${bundle.toString('base64')}\nSTARMATE_E2B\n` +
      `cd /workspace && rm -rf ./* .git 2>/dev/null; git init -q -b main . && git -c user.email=starmate@example.invalid -c user.name=starmate fetch -q /tmp/baseline.bundle && git checkout -q FETCH_HEAD && git rev-parse HEAD`,
      120_000);
    if (result.exitCode !== 0 || result.stdout.trim().split('\n').at(-1) !== checkout) {
      throw new E2bSandboxError('e2b_rejected', 'E2B 沙箱基线导入校验失败');
    }
  }

  async readFile(sandboxId: string, path: string, opts: { startLine?: number; endLine?: number } = {}): Promise<SandboxReadResult> {
    const relative = this.checkedPath(path);
    const quoted = shellQuote('./' + relative);
    const start = Math.max(1, Math.trunc(opts.startLine ?? 1));
    const end = opts.endLine === undefined ? null : Math.max(start, Math.trunc(opts.endLine));
    const result = await this.runEnvdShell(sandboxId,
      `cd ${this.workspace} && ${guardPath(relative)}test -f ${quoted} && test -r ${quoted} && head -c ${SANDBOX_READ_MAX_BYTES + 1} < ${quoted} | base64 -w0`,
      60_000);
    if (result.exitCode !== 0) throw new E2bSandboxError('e2b_rejected', '读取沙箱文件失败');
    const encoded = result.stdout.trim();
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new E2bSandboxError('e2b_rejected', '读取沙箱文件失败');
    if (bytes.length > SANDBOX_READ_MAX_BYTES) return { text: '', truncated: true };
    const text = decodeWorkspaceText(bytes);
    return { text: start === 1 && end === null ? text : text.split('\n').slice(start - 1, end ?? undefined).join('\n'), truncated: false };
  }

  async writeFile(sandboxId: string, path: string, content: string, options?: SandboxWriteOptions): Promise<void> {
    const relative = this.checkedPath(path);
    const quoted = shellQuote('./' + relative);
    const parent = shellQuote('./' + posix.dirname(relative));
    const data = Buffer.from(content, 'utf8').toString('base64');
    const expected = options?.expectedSha256;
    if (expected !== undefined) {
      if (!/^sha256:[0-9a-f]{64}$/.test(expected)) throw new Error('edit_stale');
      const expectedHash = shellQuote(expected.slice('sha256:'.length));
      const result = await this.runEnvdShell(sandboxId, [
        'cd ' + this.workspace + ' && ' + guardPath(relative) + 'test -f ' + quoted + ' || exit 4',
        'staging=$(mktemp --tmpdir=' + parent + ' .starmate-edit-XXXXXXXX) || exit 5',
        'trap \'rm -f -- "$staging"\' EXIT',
        'base64 -d > "$staging" <<\'STARMATE_FILE\'',
        data, 'STARMATE_FILE',
        'test "$?" -eq 0 && chmod --reference=' + quoted + ' -- "$staging" || exit 5',
        guardPath(relative) + 'test -f ' + quoted + ' || exit 4',
        'actual=$(sha256sum < ' + quoted + ') || exit 4',
        'test "${actual%% *}" = ' + expectedHash + ' || exit 4',
        'mv -fT -- "$staging" ' + quoted,
      ].join('\n'), 60_000);
      if (result.exitCode === 4) throw new Error('edit_stale');
      if (result.exitCode !== 0) throw new E2bSandboxError('e2b_rejected', '编辑沙箱文件失败');
      return;
    }
    const result = await this.runEnvdShell(sandboxId,
      `cd ${this.workspace} && ${guardPath(relative)}mkdir -p -- ${parent} && base64 -d > ${quoted} <<'STARMATE_FILE'\n${data}\nSTARMATE_FILE`,
      60_000);
    if (result.exitCode !== 0) throw new E2bSandboxError('e2b_rejected', '写入沙箱文件失败');
  }

  async list(sandboxId: string, path: string, recursive = false, forMap = false): Promise<SandboxEntry[]> {
    const relative = this.checkedPath(path);
    const quoted = shellQuote('./' + relative);
    const skipped = forMap ? ' -o -name dist -o -name build -o -name target -o -name vendor' : '';
    const prune = `\\( -type d \\( -name .git -o -name .local -o -name .ssh -o -name .aws -o -name node_modules${skipped} \\) -prune \\) -o`;
    const result = await this.runEnvdShell(sandboxId,
      `cd ${this.workspace} && ${guardPath(relative)}test -e ${quoted} && find -P ${quoted} -mindepth ${relative === '.' ? 1 : 0} ${recursive ? '' : '-maxdepth 1 '}${prune} \\( -type f -o -type d \\) -printf '%y %p\\0' | head -z -n 1500`,
      60_000);
    if (result.exitCode !== 0) throw new E2bSandboxError('e2b_rejected', '列出沙箱目录失败');
    return result.stdout.split('\0').flatMap((line) => {
      if (!line.startsWith('d ') && !line.startsWith('f ')) return [];
      const path = line.slice(2).replace(/^(?:\.\/)+/u, '');
      try { this.checkedPath(path); } catch { return []; }
      return [{ path, kind: line[0] === 'd' ? 'directory' as const : 'file' as const }];
    });
  }

  async search(sandboxId: string, query: string, paths: string[] = [], options: SandboxSearchOptions = {}): Promise<SandboxSearchResults> {
    const roots = paths.length ? paths : ['.'];
    const listed = await Promise.all(roots.map((path) => this.list(sandboxId, path, true)));
    const files = [...new Set(listed.flat().filter((entry) => entry.kind === 'file' && searchPathMatches(entry.path, options.glob)).map((entry) => entry.path))];
    if (!files.length) return [];
    const limit = (options.maxResults ?? 100) + 1;
    const flags = (options.regex ? '-E' : '-F') + (options.ignoreCase ? ' -i' : '');
    const pattern = shellQuote(query);
    const locale = options.regex ? 'LC_ALL=C.UTF-8 ' : '';
    const compile = options.regex
      ? `printf '%s\\n' '字' | ${locale}grep -Eq '^.$' || exit 3; ${locale}grep -E -- ${pattern} /dev/null >/dev/null 2>&1; if [ "$?" -gt 1 ]; then exit 2; fi;`
      : '';
    const scopes: string[] = [];
    let argumentBytes = 0;
    for (const path of files) {
      const scope = shellQuote('./' + path);
      argumentBytes += Buffer.byteLength(scope) + 1;
      if (argumentBytes > MAX_SEARCH_ARGUMENT_BYTES) break;
      scopes.push(scope);
    }
    const result = await this.runEnvdShell(sandboxId,
      `cd ${this.workspace} || exit 1; ${compile} ${locale}grep ${flags} -HnIZ -m ${limit} -- ${pattern} ${scopes.join(' ')} | head -n ${limit} | head -c ${MAX_SEARCH_OUTPUT_BYTES + 1}`,
      60_000);
    if (options.regex && result.exitCode === 3) throw new E2bSandboxError('e2b_not_supported', '沙箱缺少正则检索所需的 UTF-8 locale');
    if (result.exitCode !== 0) throw new E2bSandboxError('e2b_rejected', '检索沙箱文件失败');
    const matches: SandboxSearchResults = result.stdout.split('\n').flatMap((line) => {
      const separator = line.indexOf('\0');
      if (separator < 0) return [];
      const match = /^(\d+):(.*)$/su.exec(line.slice(separator + 1));
      return match ? [{ path: line.slice(0, separator).replace(/^\.\//u, ''), line: Number(match[1]), text: match[2]!.slice(0, 500) }] : [];
    });
    if (scopes.length < files.length || Buffer.byteLength(result.stdout) > MAX_SEARCH_OUTPUT_BYTES || listed.some((entries) => entries.length >= 1500)) {
      matches.truncated = true;
    }
    return matches;
  }

  async exec(sandboxId: string, req: SandboxExecRequest, onOutput: (chunk: SandboxExecChunk) => void): Promise<SandboxExecResult> {
    if (req.readOnly) throw new E2bSandboxError('e2b_not_supported', '该网关无法强制只读挂载检出目录');
    const started = Date.now();
    const command = req.argv ? req.argv.map(shellQuote).join(' ') : req.shell?.trim() ? '/bin/sh -c ' + shellQuote(req.shell) : '';
    if (!command) throw new E2bSandboxError('e2b_rejected', '命令不能为空');
    const cwd = this.checkedPath(req.cwd);
    const wrapped = `cd ${this.workspace} && ${guardPath(cwd)}cd ${shellQuote('./' + cwd)} && ${command}`;
    const result = await this.runEnvdShell(sandboxId, wrapped, req.timeoutMs, req.signal);
    if (result.stdout) onOutput({ stream: 'stdout', text: result.stdout });
    if (result.stderr) onOutput({ stream: 'stderr', text: result.stderr });
    const durationMs = Date.now() - started;
    if (result.exitCode === 124) return { exitCode: 124, status: 'timeout', durationMs };
    if (req.signal?.aborted) return { exitCode: result.exitCode, status: 'cancelled', durationMs };
    return { exitCode: result.exitCode, status: 'exited', durationMs };
  }

  async exportCandidate(sandboxId: string, baseSha: string): Promise<SandboxCandidate> {
    const result = await this.runEnvdShell(sandboxId,
      `cd ${this.workspace} && git rev-parse HEAD && git bundle create /tmp/candidate.bundle ${shellQuote(baseSha + '..HEAD')} >/dev/null 2>&1 && base64 -w0 /tmp/candidate.bundle`,
      120_000);
    if (result.exitCode !== 0) throw new E2bSandboxError('e2b_rejected', '导出候选失败');
    const [headSha, encoded] = result.stdout.trim().split('\n');
    if (!headSha || !encoded) throw new E2bSandboxError('e2b_rejected', '导出候选失败');
    const bytes = Buffer.from(encoded, 'base64');
    const bundlePath = join(tmpdir(), `e2b-candidate-${randomUUID()}.bundle`);
    writeFileSync(bundlePath, bytes, { mode: 0o600 });
    return { bundlePath, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, headSha };
  }

  async release(sandboxId: string): Promise<{ confirmed: boolean }> {
    this.instanceTokens.delete(sandboxId);
    // 删除后以 `get` 回读：只有明确 404 才算回收确认（技术方案 5.1a）。
    await this.request(`/sandboxes/${encodeURIComponent(sandboxId)}`, { method: 'DELETE' }).catch(() => undefined);
    const readback = await this.request(`/sandboxes/${encodeURIComponent(sandboxId)}`).catch(() => undefined);
    if (readback?.status === 404) return { confirmed: true };
    return { confirmed: false };
  }

  async reconcile(remoteRef: string): Promise<SandboxReconcileState> {
    try {
      const response = await this.request(`/sandboxes/${encodeURIComponent(remoteRef)}`);
      if (response.status === 404) return 'gone';
      if (!response.ok) return 'unknown';
      return 'alive';
    } catch {
      return 'unknown';
    }
  }
}

/** 未选择 E2B 时交由启动器选择其它后端；部分配置属于部署错误。 */
export function e2bSandboxFromEnv(env: NodeJS.ProcessEnv = process.env, deps: { fetchImpl?: typeof fetch } = {}): E2bCompatibleSandboxProvider | undefined {
  const apiUrl = env.STARMATE_E2B_API_URL?.trim();
  const apiKey = env.STARMATE_E2B_API_KEY?.trim();
  const templateId = env.STARMATE_E2B_TEMPLATE_ID?.trim();
  const envdUrlTemplate = env.STARMATE_E2B_ENVD_URL_TEMPLATE?.trim();
  if (!apiUrl && !apiKey && !templateId && !envdUrlTemplate) return undefined;
  if (!apiUrl || !apiKey || !templateId) throw new E2bSandboxError('e2b_unavailable', 'E2B 管理地址、服务令牌和模板必须同时配置');
  const provider = new E2bCompatibleSandboxProvider({
    apiUrl, apiKey, templateId,
    ...(envdUrlTemplate ? { envdUrlTemplate } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  if (env.STARMATE_PROVIDER_PROBE_AUTHORIZED === '1') {
    provider.setAdmission({ available: true, reason: 'authorized_env' });
  }
  return provider;
}
