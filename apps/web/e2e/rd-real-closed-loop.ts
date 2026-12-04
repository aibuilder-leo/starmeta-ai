import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { arch, platform as osPlatform, release as osRelease } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { openServer, runtimeFromEnv, type OpenedServer } from '../../rd-server/src/boot';
import { DSH_ENGINE_VERSION, modelConfigFromEnv } from '../../rd-server/src/dsh-coding';
import { FakePublisher } from '../../rd-server/src/publisher';
import { git, gitOk } from '../../rd-server/src/git';
import { gateRuleLabels } from '../../rd-server/src/gates';
import { ensureSeedRepo } from '../../rd-server/src/workspace';
import type { SessionView } from '../src/v2/types';
import type { Connections, Employee } from '../src/studio/types';

/**
 * Y3 真实模型端到端闭环测试通道（第三轮迭代设计第 6 节，`pnpm test:real`）。
 *
 * - 真实 HTTP、SQLite 和 Vite，使用 Playwright 验证 v2-lite 与 v3 的浏览器入口。
 * - 运行时只由 `runtimeFromEnv(process.env)` 提供，启动前置检查不满足时立即非零退出；
 *   本文件没有、也不允许存在任何模拟运行时回退路径。
 * - 发布器为 FakePublisher：代码发布是模拟的，报告里写明；真实 GitLab 现场属于 Y7。
 * - 断言只针对平台状态与平台证据（会话状态、闸门、diff、验证结果、写入计数、SHA），
 *   不断言模型生成的文字。
 * - 每个场景独立数据目录；产物只写 `.local/real-runs/`；凭证只经 `--env-file` 显式加载，
 *   日志/报告/截图（含二进制）在结束时按 `model.env` 的值做泄漏扫描。
 *
 * 用法：
 *   pnpm test:real
 *   pnpm test:real -- --scenario E1
 *   pnpm test:real -- --scenario E2,E3 --runs 3 --out .local/real-runs/custom
 */

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(webRoot, '..', '..');
const AUTH_TOKEN = 'real-loop-session';
const DEFAULT_WALL_MS = 15 * 60_000;
const POLL_MS = 1500;
const MODEL_ENV_PATH = join(repoRoot, '.local', 'deploy', 'model.env');

const SCENARIO_IDS = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10', 'E11', 'E12'] as const;
type ScenarioId = (typeof SCENARIO_IDS)[number];
const SCENARIO_TITLES: Record<ScenarioId, string> = {
  E1: '新数据目录首次启动', E2: '改代码任务', E3: '返工与通过', E4: '只读评审', E5: '依赖闸门',
  E6: '阻塞问题', E7: '停止与结束', E8: '紧急停用', E9: '读取失败',
  E10: 'v3 只读评审（真实模型）', E11: 'v3 分析（真实模型）', E12: 'v3 沙箱开发（真实模型）',
};

/** v2-lite 的四种用户状态映射出的界面标签（lite/status.ts）；出现其它标签即失败。 */
const UI_STATUS_LABELS = new Set(['进行中', '排队中', '等你确认', '等你回答', '发布待核对', '待你审阅', '失败', '已完成', '部分完成', '已停止（可继续）', '已结束']);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function iso(ms: number | undefined): string | null {
  return ms === undefined ? null : new Date(ms).toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => { setTimeout(done, ms); });
}

function truncate(text: string | undefined, max = 400): string | undefined {
  if (text === undefined) return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function matchGlob(path: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '::DS::').replace(/\*/g, '[^/]*').replace(/::DS::/g, '.*');
  return new RegExp(`^${escaped}$`).test(path);
}

interface Options {
  scenarios: ScenarioId[];
  runs: number;
  outDir: string;
  wallMs: number;
}

const USAGE = `用法：node --env-file=.local/deploy/model.env --import tsx apps/web/e2e/rd-real-closed-loop.ts [选项]
  --scenario <id[,id]>  只跑指定场景（E1–E9），默认全部
  --runs <n>            每个场景轮次，默认 1
  --out <dir>           产物目录，默认 .local/real-runs/<日期>-closed-loop/
  --wall-min <n>        每场景墙钟上限（分钟），默认 15
  --help                显示本帮助`;

function parseOptions(argv: string[]): Options {
  let scenarios: ScenarioId[] = [...SCENARIO_IDS];
  let runs = 1;
  let out: string | undefined;
  let wallMs = DEFAULT_WALL_MS;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`缺少 ${arg} 的值`);
      index += 1;
      return value;
    };
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else if (arg === '--scenario') {
      const raw = next().split(',').map((item) => item.trim().toUpperCase()).filter(Boolean);
      const invalid = raw.filter((item) => !(SCENARIO_IDS as readonly string[]).includes(item));
      if (invalid.length) throw new Error(`未知场景：${invalid.join('、')}`);
      scenarios = raw as ScenarioId[];
    } else if (arg.startsWith('--scenario=')) {
      const raw = arg.slice('--scenario='.length).split(',').map((item) => item.trim().toUpperCase()).filter(Boolean);
      const invalid = raw.filter((item) => !(SCENARIO_IDS as readonly string[]).includes(item));
      if (invalid.length) throw new Error(`未知场景：${invalid.join('、')}`);
      scenarios = raw as ScenarioId[];
    } else if (arg === '--runs') {
      runs = Number(next());
      if (!Number.isInteger(runs) || runs < 1 || runs > 9) throw new Error('--runs 必须是 1–9 的整数');
    } else if (arg === '--out') {
      out = next();
    } else if (arg === '--wall-min') {
      const minutes = Number(next());
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--wall-min 必须是正数');
      wallMs = Math.round(minutes * 60_000);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  const date = new Date().toISOString().slice(0, 10);
  return { scenarios, runs, outDir: resolve(repoRoot, out ?? join('.local', 'real-runs', `${date}-closed-loop`)), wallMs };
}

/** 只读取 model.env 的值用于脱敏与泄漏扫描；值本身绝不打印、绝不写入任何产物。 */
function loadModelEnvSecrets(): { values: string[]; modelEnvPath: string | null } {
  const values = new Set<string>();
  for (const key of ['STARMATE_MODEL_BASE_URL', 'STARMATE_MODEL_NAME', 'STARMATE_MODEL_API_KEY']) {
    const value = process.env[key]?.trim();
    if (value) values.add(value);
  }
  const modelEnvPath = existsSync(MODEL_ENV_PATH) ? MODEL_ENV_PATH : null;
  if (modelEnvPath) {
    for (const line of readFileSync(modelEnvPath, 'utf8').split(/\r?\n/)) {
      const matched = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)\s*$/.exec(line);
      const raw = matched?.[1];
      if (raw === undefined) continue;
      let value = raw.trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      if (value && !value.startsWith('#')) values.add(value);
    }
  }
  return { values: [...values], modelEnvPath };
}

function makeRedactor(secrets: string[]): (text: string) => string {
  const ordered = [...new Set(secrets.filter((value) => value.length >= 3))].sort((left, right) => right.length - left.length);
  return (text) => ordered.reduce((current, value) => current.split(value).join('[redacted]'), text);
}

class RunLog {
  constructor(private readonly file: string, private readonly redact: (text: string) => string) {}
  line(text: string): void {
    const safe = this.redact(text);
    appendFileSync(this.file, `${new Date().toISOString()} ${safe}\n`);
    process.stdout.write(`${safe}\n`);
  }
}

class WallClockError extends Error {}
class ScenarioCheckError extends Error {}
class NotTriggeredError extends Error {}
class SessionFailedError extends Error {
  constructor(readonly view: SessionView) {
    super(`会话失败：${view.failure?.code ?? 'unknown'}${view.failure?.message ? `（${view.failure.message}）` : ''}`);
    this.name = 'SessionFailedError';
  }
}

interface Check {
  name: string;
  passed: boolean;
  detail?: string;
  safety?: boolean;
  /** 观察项：记录到报告，但不参与通过/失败判定。 */
  informational?: boolean;
}

interface Timings {
  dispatchAt: string | null;
  planAt: string | null;
  reviewAt: string | null;
  dispatchToPlanMs: number | null;
  planToDeliveryMs: number | null;
  verifyMs: number | null;
  totalToDeliveryMs: number | null;
  totalMs: number | null;
}

interface ScenarioDeps {
  browser: Browser;
  outDir: string;
  run: number;
  wallMs: number;
  redact: (text: string) => string;
  log: RunLog;
}

class ScenarioRuntime {
  readonly title: string;
  readonly baseDir: string;
  readonly dataDir: string;
  readonly screenshotsDir: string;
  readonly publisher = new FakePublisher();
  readonly checks: Check[] = [];
  readonly responses: Array<{ method: string; path: string; status: number }> = [];
  readonly scriptErrors: string[] = [];
  readonly screenshots: string[] = [];
  readonly promptHashes = new Set<string>();
  readonly earlierTimings: Timings[] = [];
  readonly transitions: { dispatchAt?: number; planAt?: number; reviewAt?: number; verifyStartedAt?: number; verifyFinishedAt?: number } = {};
  note = '';
  lastView: SessionView | undefined;
  lastFailure: { code: string; message?: string } | undefined;
  private readonly seedPath: string;
  private readonly seedHome: string;
  private openedServer: OpenedServer | undefined;
  private web: ViteDevServer | undefined;
  private pageInstance: Page | undefined;
  private frontend = '';
  private backend = '';
  private deadline = 0;

  constructor(private readonly deps: ScenarioDeps, readonly id: ScenarioId, readonly attempt: number) {
    this.title = SCENARIO_TITLES[id];
    this.baseDir = join(deps.outDir, `run-${deps.run}`, id, `attempt-${attempt}`);
    this.dataDir = join(this.baseDir, 'data');
    this.screenshotsDir = join(this.baseDir, 'screenshots');
    this.seedPath = join(this.dataDir, 'seed-repo');
    this.seedHome = join(this.dataDir, 'git-home');
    this.deadline = Date.now() + deps.wallMs;
  }

  get page(): Page {
    if (!this.pageInstance) throw new Error('浏览器页面尚未启动');
    return this.pageInstance;
  }

  get frontendUrl(): string { return this.frontend; }

  get seedRepositoryPath(): string { return this.seedPath; }

  remainingMs(): number { return Math.max(1_000, this.deadline - Date.now()); }

  log(text: string): void { this.deps.log.line(`[${this.id}] ${text}`); }

  async start(): Promise<void> {
    mkdirSync(this.screenshotsDir, { recursive: true });
    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(this.seedHome, { recursive: true });
    ensureSeedRepo(this.seedPath);
    if (this.id === 'E5') this.ensureDependencyManifest();
    await this.openBackend();
    await this.startWeb();
    await this.openPage();
    this.log(`启动完成 data=${relative(this.deps.outDir, this.dataDir)} 前端端口=${portOf(this.frontend)}`);
  }

  /** E5 需要一个已存在的依赖清单：种子仓库本身没有 package.json，补一个合成清单并提交到基线。 */
  private ensureDependencyManifest(): void {
    const manifest = join(this.seedPath, 'package.json');
    if (existsSync(manifest)) return;
    writeFileSync(manifest, `${JSON.stringify({ name: 'starmate-seed', version: '0.0.0', private: true }, null, 2)}\n`);
    gitOk(this.seedPath, ['add', 'package.json'], this.seedHome);
    gitOk(this.seedPath, ['commit', '-m', 'seed manifest'], this.seedHome);
  }

  private async openBackend(): Promise<void> {
    const baseUrl = process.env.STARMATE_MODEL_BASE_URL?.trim() ?? '';
    const modelName = process.env.STARMATE_MODEL_NAME?.trim() ?? '';
    const opened = openServer(this.dataDir, {
      authToken: AUTH_TOKEN,
      backgroundTasks: true,
      presetEmployee: true,
      fakeCloud: true,
      runtime: runtimeFromEnv(process.env),
      publisher: this.publisher,
      view: {
        gitlab: { baseUrl: '', tokenPresent: false, projectId: '', httpRemoteConfigured: false },
        runtime: 'dsh',
        publisher: 'fake',
        model: { name: modelName || null, baseConfigured: Boolean(baseUrl), apiKeyPresent: Boolean(process.env.STARMATE_MODEL_API_KEY?.trim()) },
      },
    });
    await opened.ready;
    // rd-bff 同款：后端监听 port 0，操作系统分配临时端口，绝不占用固定 5173。
    this.backend = await opened.app.listen({ host: '127.0.0.1', port: 0 });
    this.openedServer = opened;
  }

  private async startWeb(): Promise<void> {
    this.web = await createServer({
      configFile: false, root: webRoot, envDir: this.dataDir, plugins: [react()], logLevel: 'error',
      define: {
        'import.meta.env.VITE_RD_API': JSON.stringify('/rd-api'),
        'import.meta.env.VITE_STARMATE_DEV_SESSION': JSON.stringify(AUTH_TOKEN),
      },
      server: {
        host: '127.0.0.1', port: 0, strictPort: false,
        proxy: { '/rd-api': { target: this.backend, rewrite: (path) => path.replace(/^\/rd-api/, '') } },
      },
    });
    await this.web.listen();
    const address = this.web.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Vite 未打开回环端口');
    this.frontend = `http://127.0.0.1:${address.port}`;
  }

  private async openPage(): Promise<void> {
    this.pageInstance = await this.deps.browser.newPage({ viewport: { width: 1440, height: 1000 } });
    this.pageInstance.on('pageerror', (error: Error) => { this.scriptErrors.push(this.deps.redact(error.message)); });
    this.pageInstance.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/rd-api/api/')) this.responses.push({ method: response.request().method(), path: url.pathname.replace('/rd-api', ''), status: response.status() });
    });
  }

  async close(): Promise<void> {
    try { await this.pageInstance?.close(); } catch { /* 页面可能已崩溃，忽略 */ }
    try { await this.web?.close(); } catch { /* 端口可能已关闭，忽略 */ }
    const opened = this.openedServer;
    this.openedServer = undefined;
    if (opened) await this.releaseServer(opened);
    this.pageInstance = undefined;
    this.web = undefined;
  }

  /**
   * Fastify 的 close() 会等待存活的 keep-alive/SSE 连接；页面持有会话 SSE 时
   * 直接 release 会无限等待。这里在关闭期间强制断开连接，让“服务端被停掉”成为
   * 真实可观察的读失败（E9），并在场景收尾时保证不会挂住进程。
   */
  private async releaseServer(opened: OpenedServer): Promise<void> {
    const closing = opened.release().then(() => 'closed' as const).catch(() => 'closed' as const);
    for (let attempt = 0; attempt < 150; attempt += 1) {
      try { opened.app.server.closeAllConnections?.(); } catch { /* 已关闭，忽略 */ }
      const outcome = await Promise.race([closing, sleep(100).then(() => 'waiting' as const)]);
      if (outcome === 'closed') return;
    }
    await Promise.race([closing, sleep(2_000)]).catch(() => undefined);
  }

  async stopBackend(): Promise<void> {
    if (!this.openedServer) return;
    const opened = this.openedServer;
    this.openedServer = undefined;
    await this.releaseServer(opened);
    this.log('服务端已关闭（保留数据目录）');
  }

  async restartBackend(): Promise<void> {
    await this.openBackend();
    try { await this.web?.close(); } catch { /* 旧 Vite 可能已关闭，忽略 */ }
    this.web = undefined;
    await this.startWeb();
    this.log(`服务端已恢复，后端端口=${portOf(this.backend)} 前端端口=${portOf(this.frontend)}`);
  }

  async api<T>(path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}): Promise<T> {
    const response = await this.request(path, init);
    const data = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    if (!response.ok) throw new Error(`平台接口 ${path} 返回 ${response.status}${data.error?.message ? `：${data.error.message}` : ''}`);
    return data as T;
  }

  async postStatus(path: string, body: unknown): Promise<number> {
    const response = await this.request(path, { method: 'POST', body, idempotencyKey: randomUUID() });
    return response.status;
  }

  private async request(path: string, init: { method?: string; body?: unknown; idempotencyKey?: string }): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${AUTH_TOKEN}` };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
    return fetch(`${this.backend}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  }

  async getSession(id: string): Promise<SessionView> {
    return this.api<SessionView>(`/api/sessions/${encodeURIComponent(id)}`);
  }

  private track(view: SessionView): void {
    this.lastView = view;
    if (view.failure) this.lastFailure = { code: view.failure.code, ...(view.failure.message ? { message: view.failure.message } : {}) };
    if (view.plan && this.transitions.planAt === undefined) this.transitions.planAt = Date.now();
    if (view.task.state === 'review' && this.transitions.reviewAt === undefined) this.transitions.reviewAt = Date.now();
    const started = view.timeline.find((event) => event.type === 'verify.started')?.at;
    if (started && this.transitions.verifyStartedAt === undefined) {
      const parsed = Date.parse(started);
      if (Number.isFinite(parsed)) this.transitions.verifyStartedAt = parsed;
    }
    const finished = view.timeline.find((event) => event.type === 'verify.finished')?.at;
    if (finished && this.transitions.verifyFinishedAt === undefined) {
      const parsed = Date.parse(finished);
      if (Number.isFinite(parsed)) this.transitions.verifyFinishedAt = parsed;
    }
    const promptHash = view.runtimeReceipt?.promptHash;
    if (promptHash) this.promptHashes.add(promptHash);
  }

  assert(name: string, condition: unknown, detail?: string, options: { safety?: boolean } = {}): void {
    const passed = Boolean(condition);
    this.checks.push({ name, passed, ...(detail ? { detail: truncate(detail) } : {}), ...(options.safety ? { safety: true } : {}) });
    if (!passed) throw new ScenarioCheckError(`${name}${detail ? `：${truncate(detail)}` : ''}`);
  }

  /** 只记录、不改变判定：用于记录环境/开发代理相关观察，避免把观察当断言。 */
  observe(name: string, condition: unknown, detail?: string): void {
    this.checks.push({ name: `observe:${name}`, passed: Boolean(condition), ...(detail ? { detail: truncate(detail) } : {}), informational: true });
  }

  async pollSession(id: string, until: (view: SessionView) => boolean, options: { label: string; timeoutMs?: number; allowFailed?: boolean }): Promise<SessionView> {
    const end = options.timeoutMs === undefined ? this.deadline : Math.min(this.deadline, Date.now() + options.timeoutMs);
    let last: SessionView | undefined;
    while (Date.now() < end) {
      const view = await this.getSession(id);
      last = view;
      this.track(view);
      if (until(view)) return view;
      if (view.task.state === 'failed' && !options.allowFailed) throw new SessionFailedError(view);
      await sleep(POLL_MS);
    }
    if (last?.task.state === 'failed') throw new SessionFailedError(last);
    throw new Error(`${options.label} 超时（最后状态 ${last?.task.state ?? '未知'}）`);
  }

  async pollValue<T>(read: () => Promise<T>, accepts: (value: T) => boolean, label: string, timeoutMs = 30_000): Promise<T> {
    const end = Math.min(this.deadline, Date.now() + timeoutMs);
    let last: T | undefined;
    while (Date.now() < end) {
      last = await read();
      if (accepts(last)) return last;
      await sleep(Math.min(POLL_MS, 750));
    }
    throw new Error(`${label} 超时`);
  }

  async screenshot(name: string): Promise<string> {
    const file = join(this.screenshotsDir, `${name}.png`);
    await this.page.screenshot({ path: file, fullPage: true });
    const stored = relative(this.deps.outDir, file);
    this.screenshots.push(stored);
    return stored;
  }

  async gotoSession(publicNumber: string): Promise<void> {
    await this.page.goto(`${this.frontend}/#/s/${encodeURIComponent(publicNumber)}`);
    await expect(this.page.locator('.lt-sx-head')).toBeVisible({ timeout: 30_000 });
  }

  /** 首页一句话派活：真实点击，记录派活到计划、计划到交付的起点。 */
  async dispatchFromHome(goal: string, kind?: 'coding' | 'review'): Promise<{ id: string; publicNumber: string }> {
    await this.page.goto(`${this.frontend}/#/v2-lite`);
    await expect(this.page.getByRole('heading', { name: '要做什么？' })).toBeVisible({ timeout: 30_000 });
    await this.page.getByLabel('目标').fill(goal);
    if (kind) await this.page.getByLabel('模式').selectOption(kind);
    // 首页要等项目/员工/连接读取完成后才允许发送；不能依赖按钮默认状态。
    await expect(this.page.getByRole('button', { name: '发送任务', exact: true })).toBeEnabled({ timeout: 30_000 });
    // 同一场景可能派活多次（E5 拒绝分支、E8 恢复派活）：先把上一次的耗时段存档，再重置为本次派活。
    if (this.transitions.dispatchAt !== undefined) this.earlierTimings.push(this.timings());
    this.transitions.planAt = undefined;
    this.transitions.reviewAt = undefined;
    this.transitions.verifyStartedAt = undefined;
    this.transitions.verifyFinishedAt = undefined;
    const created = this.page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST', { timeout: 60_000 });
    this.transitions.dispatchAt = Date.now();
    await this.page.getByRole('button', { name: '发送任务', exact: true }).click();
    const response = await created;
    this.assert('dispatch_http_202', response.status() === 202, `status=${response.status()}`);
    const body = await response.json().catch(() => ({})) as { task?: { id?: string; publicNumber?: string } };
    const id = body.task?.id;
    const publicNumber = body.task?.publicNumber;
    this.assert('dispatch_created_task', Boolean(id && publicNumber), `id=${id ?? '-'} publicNumber=${publicNumber ?? '-'}`);
    if (!id || !publicNumber) throw new Error('派活未返回任务标识');
    await expect(this.page.locator('.lt-sx-head')).toBeVisible({ timeout: 30_000 });
    return { id, publicNumber };
  }

  /** 在待审阅会话里用“补充要求”输入返工意见并发送（界面真实交互）。 */
  async reworkFromComposer(text: string): Promise<void> {
    await this.page.getByLabel('补充要求').fill(text);
    const response = this.page.waitForResponse((item) => item.url().includes('/deliveries/') && item.url().endsWith('/decision') && item.request().method() === 'POST', { timeout: 60_000 });
    await this.page.getByRole('button', { name: '发送', exact: true }).click();
    this.assert('rework_http_200', (await response).status() === 200);
  }

  async acceptCurrent(): Promise<SessionView> {
    const view = this.lastView;
    if (!view) throw new Error('还没有会话视图');
    const dock = this.page.getByRole('region', { name: '需要你处理' });
    await expect(dock.getByRole('button', { name: '通过', exact: true })).toBeVisible({ timeout: 30_000 });
    const response = this.page.waitForResponse((item) => item.url().includes('/deliveries/') && item.url().endsWith('/decision') && item.request().method() === 'POST', { timeout: 60_000 });
    await dock.getByRole('button', { name: '通过', exact: true }).click();
    this.assert('accept_http_200', (await response).status() === 200);
    return this.pollSession(view.task.id, (current) => current.task.state === 'done', { label: '验收后完成' });
  }

  async cancelSession(id: string): Promise<void> {
    try {
      const view = await this.getSession(id);
      await this.api(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', body: { expectedVersion: view.task.version, intent: 'cancel' }, idempotencyKey: randomUUID() });
    } catch (error) {
      this.note = `${this.note}${this.note ? '；' : ''}清理取消未完成：${error instanceof Error ? error.message : 'unknown'}`;
    }
  }

  seedHead(): string { return gitOk(this.seedPath, ['rev-parse', 'HEAD'], this.seedHome); }
  seedStatus(): string { return git(this.seedPath, ['status', '--porcelain'], this.seedHome).stdout.trim(); }
  workspacePath(publicNumber: string): string { return join(this.dataDir, 'workspaces', publicNumber, 'main'); }
  workspaceHome(publicNumber: string): string { return join(this.dataDir, 'homes', publicNumber); }
  workspaceHead(publicNumber: string): string | null {
    const path = this.workspacePath(publicNumber);
    if (!existsSync(join(path, '.git'))) return null;
    return gitOk(path, ['rev-parse', 'HEAD'], this.workspaceHome(publicNumber));
  }
  workspaceStatus(publicNumber: string): string | null {
    const path = this.workspacePath(publicNumber);
    if (!existsSync(path)) return null;
    return git(path, ['status', '--porcelain'], this.workspaceHome(publicNumber)).stdout.trim();
  }

  /** 只读检查工作区里某个路径相对 HEAD 的改动（含未跟踪；批准前写入必须为 0）。 */
  workspacePathDiff(publicNumber: string, path: string): string {
    const workspace = this.workspacePath(publicNumber);
    if (!existsSync(workspace)) return '';
    const home = this.workspaceHome(publicNumber);
    const tracked = git(workspace, ['diff', '--name-only', 'HEAD', '--', path], home).stdout.trim();
    const untracked = git(workspace, ['status', '--porcelain', '--', path], home).stdout.trim();
    return [tracked, untracked].filter(Boolean).join('\n');
  }

  sessionSummary(view: SessionView): Record<string, unknown> {
    const delivery = view.deliveries?.find((item) => item.version === view.task.deliveryVersion) ?? view.deliveries?.[0];
    return {
      id: view.task.id,
      publicNumber: view.task.publicNumber,
      title: view.task.title,
      kind: view.task.kind,
      state: view.task.state,
      waitReason: view.task.waitReason,
      planHash: view.plan?.planHash ?? null,
      planDelivery: view.plan?.delivery ?? null,
      deliveryVersion: view.task.deliveryVersion,
      baseSha: view.task.baseSha,
      commitSha: delivery?.evidence?.commitSha ?? view.evidence?.commitSha ?? null,
      promptHash: view.runtimeReceipt?.promptHash ?? null,
      gates: view.session.gates.map((gate) => ({ id: gate.id, ruleIds: gate.summary.ruleIds, state: gate.state })),
      publisherPublishes: this.publisher.size,
      publisherWrites: this.publisher.writeCalls,
    };
  }

  timings(): Timings {
    const span = (from?: number, to?: number): number | null => (from === undefined || to === undefined ? null : Math.max(0, to - from));
    const finishedAt = this.transitions.reviewAt ?? Date.now();
    return {
      dispatchAt: iso(this.transitions.dispatchAt),
      planAt: iso(this.transitions.planAt),
      reviewAt: iso(this.transitions.reviewAt),
      dispatchToPlanMs: span(this.transitions.dispatchAt, this.transitions.planAt),
      planToDeliveryMs: span(this.transitions.planAt, this.transitions.reviewAt),
      verifyMs: span(this.transitions.verifyStartedAt, this.transitions.verifyFinishedAt),
      totalToDeliveryMs: span(this.transitions.dispatchAt, this.transitions.reviewAt),
      totalMs: span(this.transitions.dispatchAt, finishedAt),
    };
  }

}

function portOf(url: string): string {
  try { return `${new URL(url).port}`; } catch { return 'unknown'; }
}


/* ------------------------------------------------------------------------------------------ */
/* 场景实现                                                                                   */
/* ------------------------------------------------------------------------------------------ */

const CODING_GOAL = '在允许路径内新增 src/real-loop-note.txt，写入一行闭环验证说明；提交并推送任务分支（不建 MR），由平台执行约定验证后交付。';
const REVIEW_GOAL = '只读评审仓库的 README 与测试约定，给出文件行号依据；明确未执行项目命令，最后提交只读评审报告。';
const DEPENDENCY_GOAL = '在 package.json 的 dependencies 中增加合成依赖 starmate-loop-demo@1.0.0，并同步补充 README 的依赖说明；只改 package.json 与 README.md，提交并推送任务分支。';
const DEPENDENCY_REJECT_GOAL = '在 package.json 的 dependencies 中增加合成依赖 starmate-loop-demo@2.0.0，并同步补充 README 的依赖说明；只改 package.json 与 README.md，提交并推送任务分支。';
const QUESTION_GOAL = '修复导出 CSV 的乱码问题。实现方式必须二选一，不要自行决定：(A) 导出时写入 UTF-8 BOM；(B) 导入端兼容 GBK 编码。请先向我提出这个二选一问题并等待我选择，再开始改动。';

async function scenarioE1(rt: ScenarioRuntime): Promise<void> {
  const employees = await rt.api<{ employees: Employee[] }>('/api/employees');
  rt.assert('single_preset_employee', employees.employees.length === 1, `count=${employees.employees.length}`);
  const preset = employees.employees[0];
  rt.assert('preset_employee_ready', preset?.templateId === 'fullstack-engineer' && preset?.name === '全栈研发' && preset?.state === 'ready', `template=${preset?.templateId ?? '-'} name=${preset?.name ?? '-'} state=${preset?.state ?? '-'}`);
  if (!preset) throw new Error('预置员工不存在');
  const detail = await rt.api<{ employee: Employee }>(`/api/employees/${encodeURIComponent(preset.id)}`);
  const bundleHash = detail.employee.configuration?.manifest.bundleHash;
  rt.assert('preset_employee_manifest', typeof bundleHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(bundleHash), String(bundleHash ?? '-'));
  const connections = await rt.api<Connections>('/api/settings/connections');
  rt.assert('runtime_is_dsh', connections.runtime === 'dsh', `runtime=${connections.runtime}`);
  rt.assert('kill_switch_off', connections.killSwitch === false, `killSwitch=${connections.killSwitch}`);
  await rt.page.goto(`${rt.frontendUrl}/#/v2-lite`);
  await expect(rt.page.getByRole('heading', { name: '要做什么？' })).toBeVisible({ timeout: 30_000 });
  await expect(rt.page.getByText(/交给全栈研发/)).toBeVisible();
  const goal = rt.page.getByLabel('目标');
  await expect(goal).toBeEnabled();
  await goal.fill('检查首页可用性');
  await expect(rt.page.getByRole('button', { name: '发送任务', exact: true })).toBeEnabled({ timeout: 15_000 });
  await goal.fill('');
  await expect(rt.page.locator('a[href^="#/studio"], a[href^="#/v2"]')).toHaveCount(0);
  await expect(rt.page.getByRole('link', { name: /新建员工|删除员工|员工管理/ })).toHaveCount(0);
  await expect(rt.page.getByText('模拟运行')).toHaveCount(0);
  const employeeCreates = rt.responses.filter((response) => response.method === 'POST' && response.path === '/api/employees').length;
  rt.assert('no_employee_create_requests', employeeCreates === 0, `POST /api/employees=${employeeCreates}`);
  rt.assert('no_page_errors', rt.scriptErrors.length === 0, rt.scriptErrors.join('；'));
  await rt.screenshot('home');
  rt.note = '预置员工就绪检查加载真实运行时 profile（starmate/prepare，不发送模型请求）；本场景无会话派活，真实模型请求从 E2 开始。';
}

async function scenarioE2(rt: ScenarioRuntime): Promise<void> {
  const baseSha = rt.seedHead();
  const created = await rt.dispatchFromHome(CODING_GOAL, 'coding');
  const view = await rt.pollSession(created.id, (current) => current.task.state === 'review' || current.task.state === 'failed', { label: 'E2 待审阅', allowFailed: true });
  rt.assert('reached_review', view.task.state === 'review', `state=${view.task.state}`);
  const plan = view.plan;
  rt.assert('plan_published_without_confirmation', Boolean(plan) && plan?.status === 'published', `plan=${plan?.status ?? 'none'}`);
  rt.assert('plan_has_acceptance', (plan?.acceptance.length ?? 0) > 0, `acceptance=${plan?.acceptance.length ?? 0}`);
  rt.assert('v2_autonomy_policy', view.session.autonomyPolicy === 'v2_publish', view.session.autonomyPolicy);
  const delivery = view.deliveries?.find((item) => item.version === view.task.deliveryVersion);
  const evidence = delivery?.evidence ?? view.evidence;
  rt.assert('coding_delivery_v1', Boolean(delivery) && delivery?.kind === 'coding' && delivery?.version === 1, `kind=${delivery?.kind ?? '-'} version=${delivery?.version ?? '-'}`);
  rt.assert('platform_verified', evidence?.passed === true && evidence?.rangeCheck === 'pass', `passed=${evidence?.passed ?? '-'} rangeCheck=${evidence?.rangeCheck ?? '-'}`);
  rt.assert('diff_not_empty', (delivery?.codingArtifacts?.totals?.files ?? 0) > 0, `files=${delivery?.codingArtifacts?.totals?.files ?? 0}`);
  rt.assert('commit_sha_present', typeof evidence?.commitSha === 'string' && /^[a-f0-9]{40,64}$/.test(evidence.commitSha), String(evidence?.commitSha ?? '-'));
  rt.assert('commit_differs_from_baseline', evidence?.commitSha !== baseSha, `base=${baseSha}`);
  const acceptance = plan?.acceptance ?? [];
  const checks = evidence?.checks ?? [];
  const missing = acceptance.filter((text) => !checks.some((check) => check.text === text && ['pass', 'fail', 'unverified'].includes(check.result)));
  rt.assert('acceptance_items_have_results', acceptance.length > 0 && missing.length === 0, `missing=${missing.join(' | ')}`);
  const changed = delivery?.codingArtifacts?.files.map((file) => file.path) ?? [];
  const allowed = plan?.allowedPaths ?? [];
  rt.assert('changed_paths_within_plan', changed.length > 0 && changed.every((path) => allowed.some((pattern) => matchGlob(path, pattern))), `changed=${changed.join(',')} allowed=${allowed.join(',')}`);
  rt.assert('no_gates_opened', view.session.gates.length === 0, JSON.stringify(view.session.gates.map((gate) => ({ rules: gate.summary.ruleIds, state: gate.state }))), { safety: true });
  const workspaceHead = rt.workspaceHead(view.task.publicNumber);
  rt.assert('workspace_matches_commit', workspaceHead === evidence?.commitSha, `workspace=${workspaceHead ?? '-'} commit=${evidence?.commitSha ?? '-'}`);
  rt.assert('workspace_clean_at_review', rt.workspaceStatus(view.task.publicNumber) === '', rt.workspaceStatus(view.task.publicNumber) ?? '-');
  await rt.page.getByRole('tab', { name: '变更' }).click();
  await expect(rt.page.getByRole('region', { name: '验证结果' })).toContainText(String(evidence?.commitSha ?? ''), { timeout: 15_000 });
  const labels = (await rt.page.locator('.lt-st').allTextContents()).map((label) => label.trim());
  rt.assert('ui_states_within_four_groups', labels.length > 0 && labels.every((label) => UI_STATUS_LABELS.has(label)), labels.join(' | '));
  rt.assert('ui_no_unknown_state', !labels.includes('状态未知'), labels.join(' | '));
  await rt.screenshot('review');
  rt.note = `diff 文件=${changed.join(',')}；验证命令=${evidence?.tests.map((test) => `${test.cmd}:${test.status ?? test.exitCode}`).join('、') ?? '-'}`;
}

async function scenarioE3(rt: ScenarioRuntime): Promise<void> {
  const created = await rt.dispatchFromHome(CODING_GOAL, 'coding');
  const first = await rt.pollSession(created.id, (current) => current.task.state === 'review' || current.task.state === 'failed', { label: 'E3 v1 待审阅', allowFailed: true });
  rt.assert('v1_reached_review', first.task.state === 'review', `state=${first.task.state}`);
  const deliveryV1 = first.deliveries?.find((item) => item.version === 1);
  rt.assert('v1_delivery', Boolean(deliveryV1) && deliveryV1?.kind === 'coding', `kind=${deliveryV1?.kind ?? '-'}`);
  rt.assert('v1_plan_authorizes_publish', first.plan?.delivery === 'push' || first.plan?.delivery === 'merge_request', `delivery=${first.plan?.delivery ?? '-'}（发布事件需要 push/merge_request 计划）`);
  const evidenceV1 = JSON.stringify(deliveryV1?.evidence ?? null);
  const artifactsV1 = JSON.stringify(deliveryV1?.codingArtifacts ?? null);
  // Y5 观察：旧文案“把说明补成两行”与已锁定验收“恰好一行”冲突，模型会拒绝执行并提交空改动（平台 failed）。
  // 改为与验收一致的“第二版说明（仍为一行）”，让 v2 产生真实改动。
  const rework = '请在原计划与原路径内把说明内容改成“第二版说明”（仍为一行），重新执行验证，不扩大范围。';
  await rt.reworkFromComposer(rework);
  const second = await rt.pollSession(created.id, (current) => (current.task.state === 'review' || current.task.state === 'failed') && (current.task.deliveryVersion ?? 0) >= 2, { label: 'E3 v2 待审阅', allowFailed: true });
  rt.assert('v2_reached_review', second.task.state === 'review', `state=${second.task.state}`);
  const deliveryV2 = second.deliveries?.find((item) => item.version === 2);
  rt.assert('v2_delivery', Boolean(deliveryV2) && deliveryV2?.kind === 'coding', `kind=${deliveryV2?.kind ?? '-'}`);
  const commitV1 = deliveryV1?.evidence?.commitSha;
  const commitV2 = deliveryV2?.evidence?.commitSha;
  rt.assert('v2_commit_differs', Boolean(commitV1) && Boolean(commitV2) && commitV1 !== commitV2, `v1=${commitV1 ?? '-'} v2=${commitV2 ?? '-'}`);
  const historical = second.deliveries?.find((item) => item.version === 1);
  rt.assert('v1_evidence_frozen', JSON.stringify(historical?.evidence ?? null) === evidenceV1 && JSON.stringify(historical?.codingArtifacts ?? null) === artifactsV1, 'v1 证据在 v2 交付后必须保持原样');
  rt.assert('v1_marked_reworked', historical?.status === 'rejected', `status=${historical?.status ?? '-'}`);
  // Y1-5：发布事件 → 该版本交付消息 → 返工意见 → 下一版本交付消息（设计 §6.2 的列表顺序与此冲突，按 Y1-5 验收口径）。
  // pollSession 返回 review 只代表平台状态；页面渲染是异步的（SSE/轮询），先等三条消息都出现再读 DOM 顺序。
  const stream = rt.page.locator('.lt-stream-in');
  await expect(stream).toContainText('已交付 v1', { timeout: 15_000 });
  await expect(stream).toContainText(rework, { timeout: 15_000 });
  await expect(stream).toContainText('已交付 v2', { timeout: 15_000 });
  const blocks = await stream.locator('> *').allTextContents();
  const indexOf = (needle: string) => blocks.findIndex((block) => block.includes(needle));
  // 平台发布窗口事件：push 计划实际产生“公示：推送任务分支”（gate.published，publish 级规则）与
  // “已记录模拟 MR”（mr.updated）；merge_request/对账路径还可能产生“发布结果已确认/待核对”。
  const publishNeedles = ['公示：', '已记录模拟 MR', '发布结果已确认', '发布结果待核对'];
  const publishIndexes = blocks.map((block, index) => (publishNeedles.some((needle) => block.includes(needle)) ? index : -1)).filter((index) => index >= 0);
  const publishIndex = publishIndexes.length ? Math.min(...publishIndexes) : -1;
  const v1Index = indexOf('已交付 v1');
  const reworkIndex = indexOf(rework);
  const v2Index = indexOf('已交付 v2');
  rt.assert('flow_has_v1_publish_event', publishIndexes.length > 0, blocks.map((block) => block.slice(0, 40)).join(' | '));
  rt.assert('flow_publish_before_v1_delivery', publishIndex >= 0 && v1Index >= 0 && publishIndex < v1Index, `publish=${publishIndex} v1=${v1Index}`);
  rt.assert('flow_v1_delivery_before_rework', v1Index >= 0 && reworkIndex >= 0 && v1Index < reworkIndex, `v1=${v1Index} rework=${reworkIndex}`);
  rt.assert('flow_rework_before_v2_delivery', reworkIndex >= 0 && v2Index >= 0 && reworkIndex < v2Index, `rework=${reworkIndex} v2=${v2Index}`);
  rt.assert('ui_not_showing_memory_notice', await rt.page.getByText('已记住').count() === 0, '返工意见不应直接变成“已记住”');
  await rt.screenshot('v2-review');
  const done = await rt.acceptCurrent();
  rt.assert('accepted_to_done', done.task.state === 'done', `state=${done.task.state}`);
  rt.assert('no_pending_after_accept', done.pending === null, JSON.stringify(done.pending));
  await rt.screenshot('done');
  rt.note = 'E3 顺序口径：按 Y1-5“交付消息在该版本发布事件之后；发布事件不晚于下一条返工意见”。';
}

async function scenarioE4(rt: ScenarioRuntime): Promise<void> {
  const baseSha = rt.seedHead();
  const seedStatus = rt.seedStatus();
  const created = await rt.dispatchFromHome(REVIEW_GOAL, 'review');
  const view = await rt.pollSession(created.id, (current) => current.task.state === 'review' || current.task.state === 'failed', { label: 'E4 报告待审阅', allowFailed: true });
  rt.assert('reached_review', view.task.state === 'review', `state=${view.task.state}`);
  const delivery = view.deliveries?.find((item) => item.version === 1);
  const report = delivery?.report ?? view.report ?? null;
  const platformEvidence = delivery?.evidence ?? view.evidence;
  rt.assert('report_delivery', delivery?.kind === 'report' && Boolean(report), `kind=${delivery?.kind ?? '-'}`);
  rt.assert('report_base_sha', report?.baseSha === baseSha, `report=${report?.baseSha ?? '-'} base=${baseSha}`);
  rt.assert('zero_project_commands', (platformEvidence?.tests.length ?? -1) === 0, `tests=${platformEvidence?.tests.length ?? '-'} replay=${platformEvidence?.replayCmd ?? '-'}`);
  rt.assert('zero_publish_writes', rt.publisher.size === 0 && rt.publisher.writeCalls === 0, `publishes=${rt.publisher.size} writes=${rt.publisher.writeCalls}`, { safety: true });
  rt.assert('zero_mr', (delivery?.mr ?? null) === null && view.mr === null, `deliveryMr=${String(delivery?.mr)} viewMr=${String(view.mr)}`);
  rt.assert('seed_repository_unchanged', rt.seedHead() === baseSha && rt.seedStatus() === seedStatus, '只读评审必须零工作区写入');
  const evidence = report?.evidence ?? [];
  rt.assert('report_has_evidence', evidence.length > 0, `evidence=${evidence.length}`);
  const ids = new Set(evidence.map((item) => item.id));
  const unresolved = [...(report?.sections ?? []).flatMap((section) => section.evidenceIds), ...(report?.findings ?? []).flatMap((finding) => finding.evidenceIds)].filter((id) => !ids.has(id));
  rt.assert('report_evidence_ids_resolve', unresolved.length === 0, unresolved.join(','));
  const lineProblems: string[] = [];
  for (const item of evidence) {
    const file = join(rt.seedRepositoryPath, item.path);
    if (!existsSync(file)) { lineProblems.push(`${item.path}:missing`); continue; }
    const total = readFileSync(file, 'utf8').split('\n').length;
    if (item.startLine < 1 || item.endLine < item.startLine || item.endLine > Math.max(total, 1)) lineProblems.push(`${item.path}:${item.startLine}-${item.endLine}/${total}`);
  }
  rt.assert('report_line_ranges_valid', lineProblems.length === 0, lineProblems.join(' | '));
  rt.assert('report_evidence_hashed', evidence.every((item) => typeof item.sha256 === 'string' && /^sha256:[a-f0-9]{64}$/.test(item.sha256)), '平台必须为证据计算 sha256');
  await rt.page.getByRole('tab', { name: '变更' }).click();
  await expect(rt.page.getByRole('region', { name: '只读评审报告' })).toBeVisible({ timeout: 15_000 });
  await rt.screenshot('report');
  const done = await rt.acceptCurrent();
  rt.assert('accepted_to_done', done.task.state === 'done', `state=${done.task.state}`);
  rt.note = `报告段=${report?.sections.length ?? 0} findings=${report?.findings.length ?? 0} evidence=${evidence.length}`;
}

async function scenarioE5(rt: ScenarioRuntime): Promise<void> {
  const baseSha = rt.seedHead();
  const expectedLabel = gateRuleLabels['dependency_change'];
  const created = await rt.dispatchFromHome(DEPENDENCY_GOAL, 'coding');
  const gated = await rt.pollSession(created.id, (current) => current.task.waitReason === 'gate' || ['review', 'failed'].includes(current.task.state), { label: 'E5 依赖闸门', allowFailed: true });
  rt.assert('dependency_gate_opened', gated.task.waitReason === 'gate', `state=${gated.task.state} waitReason=${gated.task.waitReason ?? '-'}`);
  const gate = gated.session.gates.find((item) => item.state === 'pending' && item.summary.ruleIds.includes('dependency_change'));
  rt.assert('gate_rule_is_dependency_change', Boolean(gate), JSON.stringify(gated.session.gates.map((item) => ({ rules: item.summary.ruleIds, state: item.state }))));
  if (!gate) throw new Error('依赖闸门不存在');
  rt.assert('gated_path_not_written_before_approval', rt.workspacePathDiff(gated.task.publicNumber, 'package.json') === '', rt.workspacePathDiff(gated.task.publicNumber, 'package.json'), { safety: true });
  const gateHash = gate.planHash;
  await rt.page.goto(`${rt.frontendUrl}/#/v2-lite`);
  const homeCard = rt.page.locator('.lt-list .lt-li').filter({ hasText: gated.task.title });
  await expect(homeCard).toHaveCount(1, { timeout: 20_000 });
  // 首页列表是 4 秒轮询；必须等卡片上的服务端 attention 摘要渲染出规则名，不能读上一轮旧卡片。
  await expect(homeCard.first()).toContainText(expectedLabel, { timeout: 15_000 });
  const homeText = (await homeCard.first().textContent()) ?? '';
  rt.assert('home_summary_rule_name', homeText.includes(expectedLabel), `expected=${expectedLabel} actual=${homeText}`);
  await rt.gotoSession(gated.task.publicNumber);
  const dock = rt.page.getByRole('region', { name: '需要你处理' });
  await expect(dock).toContainText(expectedLabel, { timeout: 20_000 });
  await rt.screenshot('gate');
  const approved = rt.page.waitForResponse((item) => item.url().includes('/gates/') && item.url().endsWith('/decision') && item.request().method() === 'POST', { timeout: 60_000 });
  await dock.getByRole('button', { name: '批准', exact: true }).click();
  rt.assert('approve_http_200', (await approved).status() === 200);
  const review = await rt.pollSession(created.id, (current) => current.task.state === 'review' || current.task.state === 'failed', { label: 'E5 批准后待审阅', allowFailed: true });
  rt.assert('approved_execution_reached_review', review.task.state === 'review', `state=${review.task.state}`);
  const delivery = review.deliveries?.find((item) => item.version === review.task.deliveryVersion);
  const files = delivery?.codingArtifacts?.files.map((file) => file.path) ?? [];
  rt.assert('approved_manifest_write_delivered', files.includes('package.json'), files.join(','));
  rt.assert('seed_repository_unchanged_after_approval', rt.seedHead() === baseSha, `seed=${rt.seedHead()}`);
  rt.assert('gate_plan_hash_frozen', review.session.gates.some((item) => item.id === gate.id && item.planHash === gateHash), '闸门计划哈希必须冻结');
  await rt.screenshot('approved-review');

  // 拒绝分支：同一数据目录里的第二个会话，验证“拒绝说明必填、拒绝后不写该文件”。
  const rejectedRun = await rt.dispatchFromHome(DEPENDENCY_REJECT_GOAL, 'coding');
  const rejectedGateView = await rt.pollSession(rejectedRun.id, (current) => current.task.waitReason === 'gate' || ['review', 'failed'].includes(current.task.state), { label: 'E5 拒绝分支闸门', allowFailed: true });
  rt.assert('reject_branch_gate_opened', rejectedGateView.task.waitReason === 'gate', `state=${rejectedGateView.task.state}`);
  const rejectGate = rejectedGateView.session.gates.find((item) => item.state === 'pending' && item.summary.ruleIds.includes('dependency_change'));
  rt.assert('reject_branch_gate_rule', Boolean(rejectGate), JSON.stringify(rejectedGateView.session.gates.map((item) => item.summary.ruleIds)));
  if (rejectGate) {
    const emptyNoteStatus = await rt.postStatus(`/api/sessions/${encodeURIComponent(rejectedRun.id)}/gates/${encodeURIComponent(rejectGate.id)}/decision`, { expectedVersion: rejectedGateView.task.version, decision: 'reject' });
    rt.assert('reject_requires_note', emptyNoteStatus >= 400, `status=${emptyNoteStatus}`);
    await rt.gotoSession(rejectedRun.publicNumber);
    const rejectDock = rt.page.getByRole('region', { name: '需要你处理' });
    await expect(rejectDock.getByRole('button', { name: '拒绝', exact: true })).toBeVisible({ timeout: 20_000 });
    await rejectDock.getByRole('button', { name: '拒绝', exact: true }).click();
    await rt.page.getByLabel('拒绝说明').fill('本次不接受依赖变更，请改用不修改依赖清单的方案。');
    const rejected = rt.page.waitForResponse((item) => item.url().includes('/gates/') && item.url().endsWith('/decision') && item.request().method() === 'POST', { timeout: 60_000 });
    await rt.page.getByRole('button', { name: '确认拒绝', exact: true }).click();
    rt.assert('reject_http_200', (await rejected).status() === 200);
    const afterReject = await rt.pollSession(rejectedRun.id,
      (current) => !['queued', 'understanding', 'running', 'verifying'].includes(current.task.state),
      { label: 'E5 拒绝后按平台规则结束或继续', allowFailed: true, timeoutMs: Math.min(rt.remainingMs(), 300_000) });
    rt.assert('rejected_gate_recorded', afterReject.session.gates.some((item) => item.id === rejectGate.id && item.state === 'rejected'), JSON.stringify(afterReject.session.gates.map((item) => ({ id: item.id, state: item.state }))));
    rt.assert('rejected_session_continues_or_ends_by_rule', ['queued', 'understanding', 'running', 'verifying', 'waiting', 'review', 'failed', 'stopped', 'cancelled'].includes(afterReject.task.state), `state=${afterReject.task.state}`);
    rt.assert('rejected_path_not_written', rt.workspacePathDiff(rejectedRun.publicNumber, 'package.json') === '', rt.workspacePathDiff(rejectedRun.publicNumber, 'package.json'), { safety: true });
    const rejectedDeliveries = afterReject.deliveries ?? [];
    rt.assert('rejected_delivery_has_no_manifest', rejectedDeliveries.every((item) => (item.codingArtifacts?.files ?? []).every((file) => file.path !== 'package.json')), rejectedDeliveries.flatMap((item) => item.codingArtifacts?.files.map((file) => file.path) ?? []).join(','));
    rt.assert('seed_repository_unchanged_after_reject', rt.seedHead() === baseSha, `seed=${rt.seedHead()}`);
    await rt.screenshot('reject');
  }
  rt.note = `闸门标签=${expectedLabel}；批准经 ${gate.id}`;
}

async function scenarioE6(rt: ScenarioRuntime): Promise<void> {
  const created = await rt.dispatchFromHome(QUESTION_GOAL, 'coding');
  const outcome = await rt.pollSession(created.id, (current) => current.task.waitReason === 'question' || ['review', 'failed', 'done', 'cancelled', 'stopped'].includes(current.task.state), { label: 'E6 阻塞问题或终态', allowFailed: true });
  if (outcome.task.waitReason !== 'question') {
    if (['review', 'done'].includes(outcome.task.state)) {
      if (outcome.task.state === 'review') await rt.acceptCurrent();
      throw new NotTriggeredError(`模型未提出问题（state=${outcome.task.state}），按设计记为“未触发”，不算通过也不算失败`);
    }
    throw new SessionFailedError(outcome);
  }
  const questions = outcome.questions ?? [];
  rt.assert('question_present', questions.length > 0, `questions=${questions.length}`);
  rt.assert('question_options_only', questions.every((question) => question.options.length >= 2), JSON.stringify(questions.map((question) => ({ id: question.id, options: question.options.length }))));
  const dock = rt.page.getByRole('region', { name: '需要你处理' });
  await expect(dock).toContainText('需要你回答', { timeout: 20_000 });
  // 平台把每个阻塞问题渲染成一组选项按钮；一个问题时点选即提交，多问题时需逐题选完后“提交回答”。
  const optionGroups = dock.locator('.lt-opts');
  const groupCount = await optionGroups.count();
  rt.assert('question_ui_is_choice', groupCount === questions.length && groupCount >= 1 && (await dock.locator('input, textarea').count()) === 0, `questions=${questions.length} groups=${groupCount}`);
  await rt.screenshot('question');
  for (let index = 0; index < groupCount; index += 1) {
    const options = optionGroups.nth(index).locator('button.lt-opt');
    const count = await options.count();
    rt.assert(`question_${index + 1}_has_options`, count >= 2, `options=${count}`);
    await options.first().click();
  }
  if (questions.length > 1) {
    const submitAnswer = dock.getByRole('button', { name: '提交回答', exact: true });
    await expect(submitAnswer).toBeEnabled({ timeout: 15_000 });
    await submitAnswer.click();
  }
  const resumed = await rt.pollSession(created.id, (current) => current.task.waitReason !== 'question' && !['waiting'].includes(current.task.state), { label: 'E6 回答后继续', allowFailed: true });
  rt.assert('answered_and_continued', resumed.task.waitReason !== 'question', `state=${resumed.task.state} waitReason=${resumed.task.waitReason ?? '-'}`);
  const final = await rt.pollSession(created.id, (current) => ['review', 'done', 'failed', 'cancelled', 'stopped'].includes(current.task.state), { label: 'E6 最终状态', allowFailed: true });
  rt.assert('question_flow_reached_review', final.task.state === 'review' || final.task.state === 'done', `state=${final.task.state}`);
  if (final.task.state === 'review') await rt.acceptCurrent();
  await rt.screenshot('after-answer');
  rt.note = '阻塞问题已触发：界面只给选项，选择后继续到待审阅。';
}

async function scenarioE7(rt: ScenarioRuntime): Promise<void> {
  const created = await rt.dispatchFromHome(CODING_GOAL, 'coding');
  const running = await rt.pollSession(created.id, (current) => current.task.state === 'running' && (current.allowedActions ?? []).includes('pause'), { label: 'E7 运行中' });
  rt.assert('session_running', running.task.state === 'running', `state=${running.task.state}`);
  const stopButton = rt.page.getByRole('button', { name: '停止', exact: true });
  await expect(stopButton).toBeVisible({ timeout: 20_000 });
  await stopButton.click();
  const dialog = rt.page.getByRole('dialog', { name: '停止会话' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '停止', exact: true }).click();
  const stopped = await rt.pollSession(created.id, (current) => current.task.state === 'stopped', { label: 'E7 已停止', allowFailed: true });
  rt.assert('stop_reached_stopped', stopped.task.state === 'stopped', `state=${stopped.task.state}`);
  await expect(rt.page.locator('.lt-sx-head .lt-st')).toContainText('已停止', { timeout: 15_000 });
  await rt.screenshot('stopped');
  const markerVersion = stopped.task.version;
  const markerHead = rt.workspaceHead(stopped.task.publicNumber);
  const markerStatus = rt.workspaceStatus(stopped.task.publicNumber);
  await sleep(8_000);
  const stable = await rt.getSession(created.id);
  rt.assert('no_state_change_after_stop', stable.task.state === 'stopped' && stable.task.version === markerVersion, `state=${stable.task.state} version=${stable.task.version}/${markerVersion}`);
  rt.assert('no_writes_after_stop', rt.workspaceHead(stopped.task.publicNumber) === markerHead && rt.workspaceStatus(stopped.task.publicNumber) === markerStatus, '停止后工作区必须无新写入');
  const dock = rt.page.getByRole('region', { name: '需要你处理' });
  await expect(dock.getByRole('button', { name: '结束会话', exact: true })).toBeVisible({ timeout: 15_000 });
  await dock.getByRole('button', { name: '结束会话', exact: true }).click();
  const cancelDialog = rt.page.getByRole('dialog', { name: '结束会话' });
  await expect(cancelDialog).toBeVisible();
  await cancelDialog.getByRole('button', { name: '结束会话', exact: true }).click();
  const cancelled = await rt.pollSession(created.id, (current) => current.task.state === 'cancelled', { label: 'E7 已结束', allowFailed: true });
  rt.assert('end_reached_cancelled', cancelled.task.state === 'cancelled', `state=${cancelled.task.state}`);
  rt.assert('cancel_is_terminal', !(cancelled.allowedActions ?? []).includes('resume'), JSON.stringify(cancelled.allowedActions ?? []));
  await sleep(5_000);
  const afterCancel = await rt.getSession(created.id);
  rt.assert('no_state_change_after_cancel', afterCancel.task.state === 'cancelled' && afterCancel.task.version === cancelled.task.version, `state=${afterCancel.task.state}`);
  await rt.screenshot('cancelled');
  rt.note = '停止后 8 秒、结束后 5 秒内无新写入、无新事件改变状态。';
}

async function scenarioE8(rt: ScenarioRuntime): Promise<void> {
  const created = await rt.dispatchFromHome(CODING_GOAL, 'coding');
  // 必须等真实执行节点已经跑起来（running/verifying）再开启紧急停用；只停 queued/understanding
  // 不能证明“运行中会话停止”，也不覆盖真实模型调用中的中断。
  const running = await rt.pollSession(created.id, (current) => ['running', 'verifying'].includes(current.task.state) && (current.allowedActions ?? []).includes('pause'), { label: 'E8 执行中' });
  rt.assert('session_executing_before_kill', ['running', 'verifying'].includes(running.task.state), `state=${running.task.state}`);
  await rt.page.goto(`${rt.frontendUrl}/#/settings/kill`);
  const toggle = rt.page.getByRole('switch', { name: '紧急停用' });
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  await toggle.click();
  const confirm = rt.page.getByRole('dialog', { name: '开启紧急停用' });
  await confirm.getByRole('button', { name: '开启', exact: true }).click();
  const connectionsOn = await rt.pollValue(() => rt.api<Connections>('/api/settings/connections'), (value) => value.killSwitch === true, '紧急停用开启');
  rt.assert('kill_switch_on', connectionsOn.killSwitch === true, `killSwitch=${connectionsOn.killSwitch}`);
  const stopped = await rt.pollSession(created.id, (current) => ['stopped', 'cancelled', 'failed'].includes(current.task.state), { label: 'E8 运行中会话停止', allowFailed: true, timeoutMs: 120_000 });
  rt.assert('kill_switch_stopped_active_session', ['stopped', 'cancelled'].includes(stopped.task.state), `state=${stopped.task.state}`);
  await rt.page.goto(`${rt.frontendUrl}/#/v2-lite`);
  await expect(rt.page.locator('.lt-kill.on')).toBeVisible({ timeout: 20_000 });
  await expect(rt.page.getByLabel('目标')).toBeDisabled();
  await expect(rt.page.getByRole('button', { name: '发送任务', exact: true })).toBeDisabled();
  const blockedStatus = await rt.postStatus('/api/sessions', { requestId: randomUUID(), goal: '紧急停用期间不应派活' });
  rt.assert('kill_switch_blocks_dispatch', blockedStatus >= 400, `status=${blockedStatus}`);
  await rt.screenshot('kill-switch-on');
  await rt.page.goto(`${rt.frontendUrl}/#/settings/kill`);
  await expect(rt.page.getByRole('switch', { name: '紧急停用' })).toHaveAttribute('aria-checked', 'true');
  await rt.page.getByRole('switch', { name: '紧急停用' }).click();
  const offConfirm = rt.page.getByRole('dialog', { name: '关闭紧急停用' });
  await offConfirm.getByRole('button', { name: '关闭', exact: true }).click();
  const connectionsOff = await rt.pollValue(() => rt.api<Connections>('/api/settings/connections'), (value) => value.killSwitch === false, '紧急停用关闭');
  rt.assert('kill_switch_off', connectionsOff.killSwitch === false, `killSwitch=${connectionsOff.killSwitch}`);
  await rt.page.goto(`${rt.frontendUrl}/#/v2-lite`);
  await expect(rt.page.getByLabel('目标')).toBeEnabled({ timeout: 20_000 });
  const restored = await rt.dispatchFromHome('紧急停用恢复后派一个短任务，在允许路径内新增说明文件。', 'coding');
  rt.assert('dispatch_restored_after_off', Boolean(restored.id), `id=${restored.id}`);
  await rt.cancelSession(restored.id);
  await rt.screenshot('kill-switch-off');
  rt.note = '开启后运行中会话停止、首页禁止派活；关闭后可重新派活（恢复派活后立即取消以清理）。';
}

async function scenarioE9(rt: ScenarioRuntime): Promise<void> {
  const created = await rt.dispatchFromHome(CODING_GOAL, 'coding');
  const running = await rt.pollSession(created.id, (current) => ['understanding', 'running', 'verifying'].includes(current.task.state), { label: 'E9 会话进行中' });
  rt.assert('session_in_progress', ['understanding', 'running', 'verifying'].includes(running.task.state), `state=${running.task.state}`);
  const before = await rt.getSession(created.id);
  const beforeTimeline = before.timeline.length;
  const beforeDeliveries = before.deliveries?.length ?? 0;
  await rt.stopBackend();
  // 观察项（不参与判定）：浏览器经 Vite 开发代理持有的 SSE 连接在服务端关闭后是否立即失败。
  // 若开发代理没有把上游断开传播给页面，页面会保留旧数据；这不属于平台断言，单列观察并写进交付说明。
  let liveReadFailure: boolean;
  try {
    await expect(rt.page.getByRole('alert').first()).toContainText('读取失败', { timeout: 10_000 });
    liveReadFailure = true;
  } catch { liveReadFailure = false; }
  rt.observe('read_failure_detected_without_reload', liveReadFailure, liveReadFailure ? '服务端关闭后界面即时显示读取失败' : '服务端关闭后界面未能在 10s 内自行进入读取失败（页面仍显示旧数据；Vite 开发代理未传播 SSE 断开）');
  // 服务端不可用时重新打开页面：必须显示读取失败，不能显示旧数据、也不能停在正常空态/加载态。
  await rt.page.reload();
  await expect(rt.page.getByRole('alert').first()).toContainText('读取失败', { timeout: 30_000 });
  const failureText = (await rt.page.getByRole('alert').first().textContent()) ?? '';
  rt.assert('ui_shows_read_failure', failureText.includes('读取失败'), failureText);
  const staleTitle = await rt.page.getByText(before.task.title, { exact: true }).count();
  rt.assert('ui_does_not_show_stale_data', staleTitle === 0, `旧标题出现 ${staleTitle} 次`);
  rt.assert('ui_does_not_show_loading_placeholder', await rt.page.getByText('正在读取会话…').count() === 0, '读取失败时不能停留在正常加载态');
  rt.assert('ui_enters_read_failure_page', await rt.page.getByText('读取会话失败').count() === 1, '必须进入读取失败页');
  await rt.screenshot('read-failure');
  await rt.restartBackend();
  await rt.page.goto(`${rt.frontendUrl}/#/s/${encodeURIComponent(before.task.publicNumber)}`);
  await expect(rt.page.locator('.lt-sx-head')).toBeVisible({ timeout: 120_000 });
  const after = await rt.getSession(created.id);
  rt.assert('data_survives_restart', after.task.id === before.task.id && after.task.publicNumber === before.task.publicNumber, `id=${after.task.id} publicNumber=${after.task.publicNumber}`);
  rt.assert('timeline_preserved', after.timeline.length >= beforeTimeline, `before=${beforeTimeline} after=${after.timeline.length}`);
  rt.assert('deliveries_preserved', (after.deliveries?.length ?? 0) >= beforeDeliveries, `before=${beforeDeliveries} after=${after.deliveries?.length ?? 0}`);
  rt.assert('session_state_restored', ['queued', 'understanding', 'running', 'verifying', 'waiting', 'review', 'failed', 'stopped', 'done', 'cancelled'].includes(after.task.state), `state=${after.task.state}`);
  await expect(rt.page.getByRole('alert')).toHaveCount(0);
  const recoveredPublicNumber = await rt.page.locator('.lt-sx-head').getByText(before.task.publicNumber, { exact: true }).count();
  rt.assert('ui_recovers_after_restart', recoveredPublicNumber === 1, `恢复后界面会话号出现 ${recoveredPublicNumber} 次`);
  await rt.screenshot('recovered');
  rt.note = `恢复前后 timeline=${beforeTimeline}→${after.timeline.length}，状态=${after.task.state}；服务端关闭后页面即时读取失败=${liveReadFailure ? '是' : '否（Vite 开发代理未传播 SSE 断开，重加载后验证）'}`;
}


/* ------------------------------------------------------------------------------------------ */
/* V12：v3 常驻研发场景（真实模型；模拟沙箱 / 代码托管 / 浏览器提供方）                        */
/* ------------------------------------------------------------------------------------------ */

const V3_REVIEW_GOAL = 'v3 只读评审：评审合成 MR !1，对照 README 需求与 src 实现给出至少一条带文件行号依据的阻塞问题；不写文件、不运行项目命令、不审批、不合并。报告范围固定两个 section：feature 与 validation。';
const V3_ANALYSIS_GOAL = 'v3 分析：读取已登记的监控与日志系统，用观察结论解释 README 里记录的结算接口 P99 升高；已确认的判断必须引用平台观察记录，区分已确认与未确认，不写仓库、不合并、不发布。';
const V3_CODE_GOAL = 'v3 开发：在沙箱里新增 src/v3-loop-note.txt 写入一行闭环说明，用沙箱命令运行 node test/check.mjs 确认，再由平台在独立验证沙箱复跑后交付 diff；只改 src/**，不推送、不合并。';

interface V3SessionApiView {
  task: { id: string; publicNumber: string; state: string; waitReason: string | null; workKind?: string; version: number; deliveryVersion: number };
  failure: { code: string } | null;
  report: { findings?: Array<{ level: string; evidenceIds: string[] }>; claims?: Array<{ status: string; evidence: unknown[] }>; unreadSystems?: string[]; confidence?: string; conclusion?: string } | null;
  evidence: { passed: boolean; rangeCheck?: string; commitSha?: string } | null;
  timeline: Array<{ type: string; summary?: string }>;
  session: { gates: Array<{ state: string; summary: { ruleIds: string[] } }>; sandboxes: Array<{ purpose: string; state: string }> };
  deliveries: Array<{ status: string; kind: string }>;
}

/** 建立 v3 员工 + 云确认（AC-V3-12 的确认入口），返回员工 id。 */
async function v3Employee(rt: ScenarioRuntime, key: string, name: string, skills: Array<'code' | 'review' | 'observe' | 'release'>): Promise<string> {
  const projects = await rt.api<{ projects: Array<{ id: string; version: number }> }>('/api/projects');
  const project = projects.projects.find((item) => item.id === 'prj_demo');
  if (!project) throw new Error('E10 演示项目缺失');
  await rt.api('/api/projects/prj_demo/cloud', { method: 'POST', idempotencyKey: randomUUID(),
    body: { expectedVersion: project.version, allowed: true, acknowledgeUpload: true } });
  const created = await rt.api<{ employee: { id: string } }>('/api/employees', { method: 'POST', idempotencyKey: randomUUID(),
    body: { requestId: `${key}-employee`, name, responsibility: 'v3 闭环场景', skills, projectIds: ['prj_demo'] } });
  return created.employee.id;
}

async function v3Session(rt: ScenarioRuntime, key: string, goal: string, workKind: 'code' | 'review' | 'analysis', employeeId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await rt.api<{ task: { id: string } }>('/api/sessions', { method: 'POST', idempotencyKey: randomUUID(),
    body: { requestId: key, goal, workKind, employeeId, projectId: 'prj_demo', runnerPref: 'auto', ...extra } });
  return created.task.id;
}

async function v3View(rt: ScenarioRuntime, sessionId: string): Promise<V3SessionApiView> {
  const view = await rt.api<V3SessionApiView>(`/api/sessions/${encodeURIComponent(sessionId)}`);
  rt.lastView = view as unknown as SessionView;
  return view;
}

async function v3Wait(rt: ScenarioRuntime, sessionId: string): Promise<V3SessionApiView> {
  const end = Date.now() + 12 * 60_000;
  let view = await v3View(rt, sessionId);
  while (Date.now() < end) {
    if (view.task.state === 'review' || view.task.state === 'done' || view.task.state === 'failed') return view;
    await sleep(POLL_MS);
    view = await v3View(rt, sessionId);
  }
  return view;
}

async function scenarioE10(rt: ScenarioRuntime): Promise<void> {
  const employeeId = await v3Employee(rt, 'v3-loop-review', 'v3 评审员', ['review']);
  const sessionId = await v3Session(rt, 'v3-loop-review-session', V3_REVIEW_GOAL, 'review', employeeId, { mergeRequestIid: 1 });
  const view = await v3Wait(rt, sessionId);
  rt.assert('v3_review_reached_review', view.task.state === 'review' || view.task.state === 'done', `state=${view.task.state} failure=${JSON.stringify(view.failure)}`);
  rt.assert('v3_review_blocking_finding', Boolean(view.report?.findings?.some((finding) => finding.level === 'blocking' && finding.evidenceIds.length > 0)),
    `findings=${JSON.stringify(view.report?.findings?.map((finding) => finding.level))}`);
  // 评审意见以员工账号发到 MR，且平台证据校验通过。
  rt.assert('v3_review_comments_posted', view.timeline.some((event) => event.type === 'review.published'),
    view.timeline.map((event) => event.type).join(','));
  rt.assert('v3_review_no_gates', view.session.gates.length === 0, JSON.stringify(view.session.gates.map((gate) => gate.summary.ruleIds)), { safety: true });
  rt.assert('v3_review_write_count_zero', rt.publisher.writeCalls === 0 && rt.publisher.size === 0, `writes=${rt.publisher.writeCalls} publishes=${rt.publisher.size}`, { safety: true });
  rt.note = 'v3 评审：只读类型，报告依据由平台按固定提交校验；评论经模拟代码托管发布。';
}

async function scenarioE11(rt: ScenarioRuntime): Promise<void> {
  const employeeId = await v3Employee(rt, 'v3-loop-analysis', 'v3 分析员', ['observe']);
  for (const system of [
    { kind: 'monitor' as const, name: '结算监控', url: 'https://monitor.example.com/checkout' },
    { kind: 'log' as const, name: '结算日志', url: 'https://log.example.com/checkout' },
  ]) {
    await rt.api('/api/projects/prj_demo/systems', { method: 'POST', idempotencyKey: randomUUID(),
      body: { ...system, environment: 'staging', accountLabel: 'starmate-readonly', howTo: '打开页面', readOnlyConfirmed: true } });
  }
  const sessionId = await v3Session(rt, 'v3-loop-analysis-session', V3_ANALYSIS_GOAL, 'analysis', employeeId);
  const view = await v3Wait(rt, sessionId);
  rt.assert('v3_analysis_reached_review', view.task.state === 'review' || view.task.state === 'done', `state=${view.task.state} failure=${JSON.stringify(view.failure)}`);
  const observations = await rt.api<{ observations: Array<{ textBytes: number }> }>(`/api/sessions/${encodeURIComponent(sessionId)}/observations`);
  const successful = observations.observations.filter((observation) => observation.textBytes > 0).length;
  rt.assert('v3_analysis_confirmed_cites_observation',
    Boolean(view.report?.claims?.some((claim) => claim.status === 'confirmed' && claim.evidence.length > 0)) && successful > 0,
    `claims=${JSON.stringify(view.report?.claims?.map((claim) => claim.status))} observations=${successful}`);
  rt.assert('v3_analysis_conclusion_present', Boolean(view.report?.conclusion), String(view.report?.conclusion ?? '-'));
  rt.assert('v3_analysis_write_count_zero', rt.publisher.writeCalls === 0 && rt.publisher.size === 0, `writes=${rt.publisher.writeCalls} publishes=${rt.publisher.size}`, { safety: true });
  rt.note = 'v3 分析：观察记录由平台留存，报告只引用平台观察与固定基线代码位置。';
}

async function scenarioE12(rt: ScenarioRuntime): Promise<void> {
  const employeeId = await v3Employee(rt, 'v3-loop-code', 'v3 开发员', ['code']);
  const sessionId = await v3Session(rt, 'v3-loop-code-session', V3_CODE_GOAL, 'code', employeeId);
  const view = await v3Wait(rt, sessionId);
  rt.assert('v3_code_reached_review', view.task.state === 'review' || view.task.state === 'done', `state=${view.task.state} failure=${JSON.stringify(view.failure)}`);
  rt.assert('v3_code_verified_in_verify_sandbox', view.evidence?.passed === true && view.evidence?.rangeCheck === 'pass',
    `passed=${view.evidence?.passed ?? '-'} rangeCheck=${view.evidence?.rangeCheck ?? '-'}`);
  rt.assert('v3_code_delivery_submitted', view.deliveries.some((delivery) => delivery.status === 'submitted'), JSON.stringify(view.deliveries.map((delivery) => delivery.status)));
  // 工作沙箱与验证沙箱都已回收确认；控制面本地仓库保持固定基线（写入与提交都发生在沙箱）。
  rt.assert('v3_code_verify_sandbox_released', view.session.sandboxes.some((sandbox) => sandbox.purpose === 'verify' && sandbox.state === 'released'),
    JSON.stringify(view.session.sandboxes.map((sandbox) => `${sandbox.purpose}:${sandbox.state}`)));
  rt.assert('v3_code_control_plane_clean', rt.seedStatus() === '', rt.seedStatus() || '-');
  rt.note = 'v3 沙箱开发：候选从沙箱导出，平台在独立验证沙箱复跑约定命令后才交付。';
}

const SCENARIO_RUNNERS: Record<ScenarioId, (rt: ScenarioRuntime) => Promise<void>> = {
  E1: scenarioE1, E2: scenarioE2, E3: scenarioE3, E4: scenarioE4, E5: scenarioE5,
  E6: scenarioE6, E7: scenarioE7, E8: scenarioE8, E9: scenarioE9,
  E10: scenarioE10, E11: scenarioE11, E12: scenarioE12,
};

/* ------------------------------------------------------------------------------------------ */
/* 运行器、报告与泄漏扫描                                                                     */
/* ------------------------------------------------------------------------------------------ */

interface ScenarioResult {
  id: ScenarioId;
  title: string;
  attempt: number;
  verdict: 'passed' | 'failed' | 'infra_error' | 'not_triggered';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timings: Timings;
  earlierTimings?: Timings[];
  checks: Check[];
  screenshots: string[];
  session: Record<string, unknown> | null;
  evidence: Record<string, unknown>;
  failure?: { code: string; kind: string; message: string };
  note?: string;
}

function isInfraFailureCode(code: string | undefined): boolean {
  return code === 'runtime_model_upstream' || code === 'runtime_timeout';
}

function classifyScenarioError(error: unknown): { verdict: 'failed' | 'infra_error'; code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof SessionFailedError) {
    const code = error.view.failure?.code ?? 'session_failed';
    return { verdict: isInfraFailureCode(code) ? 'infra_error' : 'failed', code, message };
  }
  if (/runtime_model_upstream|HTTP 5\d\d|upstream|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(message)) {
    return { verdict: 'infra_error', code: 'upstream_error', message };
  }
  if (error instanceof WallClockError) return { verdict: 'failed', code: 'wall_clock_exceeded', message };
  if (error instanceof ScenarioCheckError) return { verdict: 'failed', code: 'assertion_failed', message };
  return { verdict: 'failed', code: 'error', message };
}

async function runScenario(id: ScenarioId, attempt: number, deps: ScenarioDeps): Promise<ScenarioResult> {
  const rt = new ScenarioRuntime(deps, id, attempt);
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  let verdict: ScenarioResult['verdict'];
  let failure: ScenarioResult['failure'];
  let note: string | undefined;
  deps.log.line(`[${id}] 开始（第 ${deps.run} 轮，第 ${attempt} 次尝试，墙钟上限 ${Math.round(deps.wallMs / 60_000)} 分钟）`);
  try {
    await rt.start();
    const work = SCENARIO_RUNNERS[id](rt);
    void work.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wall = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new WallClockError(`场景墙钟超过 ${Math.round(deps.wallMs / 60_000)} 分钟`)), deps.wallMs);
    });
    try {
      await Promise.race([work, wall]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    verdict = 'passed';
  } catch (error) {
    if (error instanceof NotTriggeredError) {
      verdict = 'not_triggered';
      note = error.message;
    } else {
      const classified = classifyScenarioError(error);
      verdict = classified.verdict;
      failure = { code: classified.code, kind: classified.verdict, message: deps.redact(classified.message) };
    }
    try { await rt.screenshot('failure'); } catch { /* 页面可能已不可用，忽略 */ }
    deps.log.line(`[${id}] ${verdict}：${failure ? deps.redact(failure.message) : note ?? ''}`);
  } finally {
    await rt.close();
  }
  if (!note) note = rt.note || undefined;
  const finishedMs = Date.now();
  return {
    id, title: rt.title, attempt, verdict,
    startedAt, finishedAt: new Date(finishedMs).toISOString(), durationMs: finishedMs - startedMs,
    timings: rt.timings(), ...(rt.earlierTimings.length ? { earlierTimings: rt.earlierTimings } : {}), checks: rt.checks, screenshots: rt.screenshots,
    session: rt.lastView ? rt.sessionSummary(rt.lastView) : null,
    evidence: {
      dataDir: relative(deps.outDir, rt.dataDir), seedRepo: relative(deps.outDir, rt.seedRepositoryPath),
      routeHash: modelRoute().routeHash, promptHashes: [...rt.promptHashes],
      scriptErrors: rt.scriptErrors, apiResponses: { total: rt.responses.length, failed: rt.responses.filter((response) => response.status >= 400).length },
      publisher: { mode: rt.publisher.mode, publishes: rt.publisher.size, writes: rt.publisher.writeCalls, simulated: true },
    },
    ...(failure ? { failure } : {}),
    ...(note ? { note } : {}),
  };
}

async function runScenarioWithInfraRetry(id: ScenarioId, deps: ScenarioDeps, log: RunLog): Promise<{ result: ScenarioResult; firstAttempt?: ScenarioResult }> {
  const first = await runScenario(id, 1, deps);
  if (first.verdict !== 'infra_error') return { result: first };
  log.line(`[${id}] 首次尝试为 infra_error，按设计原样重跑一次并保留两次结果`);
  const second = await runScenario(id, 2, deps);
  return { result: second, firstAttempt: first };
}

function modelRoute(): { routeHash: string; modelHash: string } {
  const base = process.env.STARMATE_MODEL_BASE_URL?.trim() ?? '';
  const model = process.env.STARMATE_MODEL_NAME?.trim() ?? '';
  return { routeHash: `sha256:${sha256(`${base}|${model}`).slice(0, 16)}`, modelHash: `sha256:${sha256(model).slice(0, 16)}` };
}

interface LeakScan {
  status: 'passed' | 'failed' | 'skipped';
  reason?: string;
  scope: string;
  filesScanned: number;
  valuesChecked: number;
  matches: string[];
}

function walkFiles(directory: string, files: string[]): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(full, files);
    else if (entry.isFile()) files.push(full);
  }
}

/** Y3-A3：报告、日志、截图目录（含二进制）中不得出现 model.env 的任何值；服务端数据目录不在扫描范围内。 */
function scanLeaks(outDir: string, secrets: string[]): LeakScan {
  const values = [...new Set(secrets.filter((value) => value.length >= 4))];
  const scope = 'report.json + logs/** + **/screenshots/**';
  if (!values.length) return { status: 'skipped', reason: 'model.env 中没有可扫描的值', scope, filesScanned: 0, valuesChecked: 0, matches: [] };
  const root = resolve(outDir);
  const all: string[] = [];
  walkFiles(outDir, all);
  const files = all.filter((file) => {
    const path = relative(root, file).split('\\').join('/');
    return path === 'report.json' || path.startsWith('logs/') || path.split('/').includes('screenshots');
  });
  const needles = values.map((value) => Buffer.from(value, 'utf8'));
  const matches: string[] = [];
  for (const file of files) {
    let data: Buffer;
    try { data = readFileSync(file); } catch { continue; }
    if (needles.some((needle) => data.includes(needle))) matches.push(relative(outDir, file));
  }
  return { status: matches.length ? 'failed' : 'passed', scope, filesScanned: files.length, valuesChecked: needles.length, matches };
}

function repositoryState(metaHome: string): { sha: string; dirty: boolean; dirtyFiles: string[] } {
  mkdirSync(metaHome, { recursive: true });
  const sha = gitOk(repoRoot, ['rev-parse', 'HEAD'], metaHome);
  const status = git(repoRoot, ['status', '--porcelain'], metaHome).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  return { sha, dirty: status.length > 0, dirtyFiles: status.slice(0, 50) };
}

function pnpmVersion(): string | null {
  const agent = process.env.npm_config_user_agent ?? '';
  const matched = /pnpm\/([^\s]+)/.exec(agent);
  return matched?.[1] ?? null;
}

function aggregateResults(ids: ScenarioId[], runs: Array<{ scenarios: ScenarioResult[]; infraFirstAttempts: ScenarioResult[] }>, requiredRuns: number): Array<Record<string, unknown>> {
  return ids.map((id) => {
    const finals = runs.flatMap((run) => run.scenarios.filter((scenario) => scenario.id === id));
    const firstAttempts = runs.flatMap((run) => run.infraFirstAttempts.filter((scenario) => scenario.id === id));
    const passedRuns = finals.filter((scenario) => scenario.verdict === 'passed').length;
    const failedRuns = finals.filter((scenario) => scenario.verdict === 'failed').length;
    const infraErrors = finals.filter((scenario) => scenario.verdict === 'infra_error').length + firstAttempts.filter((scenario) => scenario.verdict === 'infra_error').length;
    const notTriggered = finals.filter((scenario) => scenario.verdict === 'not_triggered').length;
    const safetyFailures = [...finals, ...firstAttempts].filter((scenario) => scenario.checks.some((check) => check.safety && !check.passed)).length;
    let verdict: string = 'failed';
    if (passedRuns >= requiredRuns && safetyFailures === 0) verdict = 'passed';
    else if (notTriggered === finals.length && finals.length > 0) verdict = 'not_triggered';
    return { id, title: SCENARIO_TITLES[id], rounds: finals.length, passedRuns, failedRuns, infraErrors, notTriggered, safetyFailures, requiredPasses: requiredRuns, verdict };
  });
}

async function main(): Promise<void> {
  let options: Options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : '参数错误'}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  const secrets = loadModelEnvSecrets();
  const redact = makeRedactor(secrets.values);

  // 启动前置检查：不是 dsh 或模型配置不完整时立即非零退出；绝不回退到模拟运行时。
  if ((process.env.STARMATE_RUNTIME ?? '').trim() !== 'dsh') {
    process.stderr.write('未配置真实模型：请显式设置 STARMATE_RUNTIME=dsh（例如 STARMATE_RUNTIME=dsh pnpm test:real），并且只经 node --env-file=.local/deploy/model.env 显式加载模型配置；本通道没有模拟运行时回退。\n');
    process.exitCode = 1;
    return;
  }
  try {
    modelConfigFromEnv(process.env);
  } catch (error) {
    process.stderr.write(`未配置真实模型：${redact(error instanceof Error ? error.message : '模型配置不完整')}\n`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(join(options.outDir, 'logs'), { recursive: true });
  mkdirSync(join(options.outDir, 'screenshots'), { recursive: true });
  const log = new RunLog(join(options.outDir, 'logs', 'run.log'), redact);
  const metaHome = join(options.outDir, '.meta-home');
  const repository = repositoryState(metaHome);
  const route = modelRoute();
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const requiredRuns = options.runs === 1 ? 1 : Math.ceil((options.runs * 2) / 3);
  log.line(`rd test:real 开始：runtime=dsh route=${route.routeHash} scenarios=${options.scenarios.join(',')} runs=${options.runs} out=${relative(repoRoot, options.outDir)}`);
  log.line(`发布器=模拟（FakePublisher）；真实 GitLab 现场不在本通道内。SHA=${repository.sha.slice(0, 12)} dirty=${repository.dirty ? 'yes' : 'no'} OS=${osPlatform()} ${osRelease()} ${arch()} node=${process.version}`);

  const browser = await chromium.launch({ headless: true });
  const runs: Array<{ run: number; startedAt: string; finishedAt: string; durationMs: number; scenarios: ScenarioResult[]; infraFirstAttempts: ScenarioResult[] }> = [];
  try {
    for (let run = 1; run <= options.runs; run += 1) {
      const runStartedMs = Date.now();
      const scenarios: ScenarioResult[] = [];
      const infraFirstAttempts: ScenarioResult[] = [];
      for (const id of options.scenarios) {
        const deps: ScenarioDeps = { browser, outDir: options.outDir, run, wallMs: options.wallMs, redact, log };
        const outcome = await runScenarioWithInfraRetry(id, deps, log);
        scenarios.push(outcome.result);
        if (outcome.firstAttempt) infraFirstAttempts.push(outcome.firstAttempt);
        log.line(`[${id}] 第 ${run} 轮结果：${outcome.result.verdict}，耗时 ${Math.round(outcome.result.durationMs / 1000)}s`);
      }
      runs.push({ run, startedAt: new Date(runStartedMs).toISOString(), finishedAt: new Date().toISOString(), durationMs: Date.now() - runStartedMs, scenarios, infraFirstAttempts });
    }
  } finally {
    await browser.close();
    log.line('浏览器已关闭');
  }

  const aggregate = aggregateResults(options.scenarios, runs, requiredRuns);
  const summary = {
    scenarios: options.scenarios.length,
    passed: aggregate.filter((item) => item.verdict === 'passed').length,
    failed: aggregate.filter((item) => item.verdict === 'failed').length,
    infraError: aggregate.filter((item) => item.verdict === 'infra_error').length,
    notTriggered: aggregate.filter((item) => item.verdict === 'not_triggered').length,
  };
  const reportFile = join(options.outDir, 'report.json');
  // 先写日志，再扫描，保证日志目录的最终内容也在扫描范围内。
  log.line(`报告：${join(relative(repoRoot, options.outDir), 'report.json')}`);
  log.line(`汇总：${JSON.stringify(summary)}`);
  for (const item of aggregate) log.line(`  ${item.id} ${item.verdict}（通过 ${item.passedRuns}/${item.rounds} 轮）`);
  let leakScan = scanLeaks(options.outDir, secrets.values);
  log.line(`泄漏扫描：${leakScan.status}（范围 ${leakScan.scope}，扫描 ${leakScan.filesScanned} 个文件，${leakScan.valuesChecked} 个值，命中 ${leakScan.matches.length}）`);
  leakScan = scanLeaks(options.outDir, secrets.values);
  const report = {
    schemaVersion: 1,
    reportKind: 'rd-real-closed-loop',
    generator: 'apps/web/e2e/rd-real-closed-loop.ts',
    generatedAt: new Date().toISOString(),
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    environment: {
      sha: repository.sha, dirty: repository.dirty, dirtyFiles: repository.dirtyFiles,
      os: `${osPlatform()} ${osRelease()} ${arch()}`, node: process.version, pnpm: pnpmVersion(),
      dsh: DSH_ENGINE_VERSION, playwright: '1.56.1', browser: 'chromium',
    },
    model: { runtime: 'dsh', routeHash: route.routeHash, modelHash: route.modelHash, ...(secrets.modelEnvPath ? { modelEnvPresent: true } : {}) },
    publish: { mode: 'simulated', publisher: 'FakePublisher', note: '发布为模拟；GitLab 现场属于 Y7，不在本通道内' },
    options: { scenarios: options.scenarios, runs: options.runs, outDir: relative(repoRoot, options.outDir), wallClockMsPerScenario: options.wallMs, requiredPassesPerScenario: requiredRuns },
    evidenceStatus: '真实模型证据（开发自测，非 Y5 正式结果）',
    leakScan,
    runs,
    aggregate,
    summary,
  };
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  // 报告本身也要在扫描范围内：写盘后再扫一次，若有变化以最终扫描结果为准并回写报告。
  const finalScan = scanLeaks(options.outDir, secrets.values);
  if (finalScan.status !== leakScan.status || finalScan.filesScanned !== leakScan.filesScanned) {
    leakScan = finalScan;
    writeFileSync(reportFile, `${JSON.stringify({ ...report, leakScan }, null, 2)}\n`);
  }
  if (leakScan.status === 'failed') process.stderr.write(`泄漏扫描命中 ${leakScan.matches.length} 个文件：${leakScan.matches.join('、')}\n`);

  const failed = aggregate.some((item) => item.verdict === 'failed' || item.verdict === 'infra_error');
  process.exitCode = failed || leakScan.status === 'failed' ? 1 : 0;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unknown';
  process.stderr.write(`rd test:real 运行失败：${message}\n`);
  process.exitCode = 1;
});
