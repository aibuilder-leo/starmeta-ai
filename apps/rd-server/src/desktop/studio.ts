import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { DesktopProof, GitCommitSha } from '@starmeta-ai/contracts/rd';
import { changedRepositoryPaths, gitEnv, gitOk } from '../git';
import type { DshModelConfig } from '../dsh-coding';
import { checkHost, exercise, type StudioPlan } from './studio-ui';
import { DesktopBlocked, digest, now, requireDesktop, studioFile } from './recipes';
import { openTurn } from './turn';

const exec = promisify(execFile);
export const StudioConfig = z.strictObject({
  projectId: z.string().min(1), baseSha: GitCommitSha, app: z.string().startsWith('/'),
  modules: z.string().startsWith('/'), isolated: z.literal(true),
});
export type StudioConfig = z.infer<typeof StudioConfig>;
export type Trial = {
  repo: string; sha: string; phase: DesktopProof['phase']; plan: StudioPlan;
  save: (frame: Buffer) => Promise<string>; signal: AbortSignal;
};
export interface DesktopDriver {
  config: StudioConfig;
  environment(): Promise<string>;
  run(trial: Trial): Promise<DesktopProof>;
}

const plugin = 'node_modules/@kingsoftcloud/agentkit-studio';
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as { version: string };

// The runner is only for an operator-provisioned test Mac. Never run a build
// script from a submitted commit. Only transplant reviewed renderer source
// files into a clean archive of the operator-pinned *base*.
async function build(config: StudioConfig, root: string, dsh: string, trial: Trial) {
  const { repo, sha, signal } = trial;
  const env = gitEnv(root);
  const base = config.baseSha;
  requireDesktop(GitCommitSha.safeParse(sha).success && gitOk(repo, ['rev-parse', sha + '^{commit}'], root) === sha,
    '候选提交无法唯一解析');
  const paths = changedRepositoryPaths(repo, root, base, sha);
  requireDesktop(paths.length <= 24 && paths.every(studioFile),
    '试点只允许 Studio 界面代码与回归用例，需重新核定范围');
  const cwd = join(root, 'build');
  await mkdir(cwd);
  const options = { cwd, env, signal, timeout: 90_000 };
  const archive = join(root, 'baseline.tar');
  await exec('git', ['archive', '--format=tar', '--output=' + archive, base, 'src', 'assets', 'packages', 'package.json',
    'scripts/build-client.mjs', 'scripts/client-private-properties.mjs'], { ...options, cwd: repo });
  await exec('/usr/bin/tar', ['-xf', archive], options);
  for (const p of paths.filter(p => p.startsWith('src/'))) {
    requireDesktop(gitOk(repo, ['ls-tree', sha, '--', p], root).startsWith('100644 blob '),
      '试点不执行链接、被删除的入口或可执行脚本');
    const content = await exec('git', ['show', sha + ':' + p], { ...options, cwd: repo, encoding: 'buffer' });
    const target = join(cwd, p);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content.stdout);
  }
  // Keep historical UI cases on the current Host, including the version
  // reported by the build. The operator supplies modules from the same pin.
  await copyFile(join(dsh, plugin, 'dsh-pin.json'), join(cwd, 'dsh-pin.json'));
  await symlink(config.modules, join(cwd, 'node_modules'), 'dir');
  await exec(process.execPath, ['scripts/build-client.mjs'], options);
  return readFile(join(cwd, 'dist/client.js'));
}

export class StudioDriver implements DesktopDriver {
  private readonly resources: string;
  private readonly source: string;
  private readonly exe: string;
  constructor(readonly config: StudioConfig, private readonly model: DshModelConfig) {
    this.resources = join(config.app, 'Contents/Resources');
    this.source = join(this.resources, 'app/dsh');
    this.exe = join(config.app, 'Contents/MacOS/Electron');
  }

  async environment() {
    const files = [this.exe, join(this.resources, 'app/lib/main.js'), join(this.resources, 'app/package.json'),
      join(this.source, 'desktop-runtime.json'), join(this.source, plugin, 'src/index.mjs'),
      join(this.source, plugin, 'package.json'), join(this.source, plugin, 'dsh-pin.json'),
      ...['esbuild', 'terser', '@deepseek-ai/dsh-util-values'].map(pkg => join(this.config.modules, pkg, 'package.json'))];
    return digest(JSON.stringify([this.config.baseSha, this.model.model,
      ...await Promise.all(files.map(async file => digest(await readFile(file))))]));
  }

  async run(trial: Trial): Promise<DesktopProof> {
    requireDesktop(process.platform === 'darwin' && process.arch === 'arm64', '试点需要独立的 Apple Silicon 测试机');
    const startedAt = now();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sky-studio-')));
    const lifetime = new AbortController();
    const signal = AbortSignal.any([trial.signal, lifetime.signal, AbortSignal.timeout(300_000)]);
    let stage = '准备隔离工作区';
    try {
      const home = join(root, 'home'), userData = join(root, 'profile'), cwd = join(home, 'Studio');
      const dsh = join(root, 'project'), primary = join(this.resources, 'runtime/primary-runtime');
      await Promise.all([userData, cwd, join(home, '.dsh'), join(home, '.agentkit'), join(home, '.codex'), join(root, 'tmp')]
        .map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
      stage = '构建指定提交的 Studio 客户端';
      const client = await build(this.config, root, this.source, { ...trial, signal });
      stage = '装载本版插件';
      await exec('/bin/cp', ['-cR', this.source, dsh], { signal, env: gitEnv(root), timeout: 80_000 });
      await writeFile(join(dsh, plugin, 'dist/client.js'), client);
      const version = (await json(join(dsh, plugin, 'package.json'))).version;
      const pin = (await json(join(dsh, plugin, 'dsh-pin.json'))).version;
      requireDesktop(pin === '0.4.0-rc.1' && pin === (await json(join(this.config.modules, '@deepseek-ai/dsh-util-values/package.json'))).version,
        'Studio Host 和构建依赖需要相同的 DSH 0.4.0-rc.1');
      const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' &&
        /^(PATH|USER|LOGNAME|SHELL|TERM|__CF_USER_TEXT_ENCODING|STUDIO_QA_OWNER|NODE_OPTIONS|XPC_FLAGS|XPC_SERVICE_NAME|SECURITYSESSIONID)$/.test(entry[0])));
      const relay = await openTurn(this.model, signal);
      try {
        Object.assign(env, relay.env, { HOME: home, CFFIXED_USER_HOME: home, DSH_HOME: join(home, '.dsh'),
          AGENTKIT_HOME: join(home, '.agentkit'), AGENTKIT_USER_HOME: home, CODEX_HOME: join(home, '.codex'),
          TMPDIR: join(root, 'tmp') + '/', AGENTKIT_STUDIO_WORKSPACE: cwd, AGENTKIT_STUDIO_INHERIT_LEGACY_CONFIG: '0',
          DSH_TELEMETRY_DISABLED: '1', DSH_DESKTOP_OPEN_DEVTOOLS: '0', DSH_DESKTOP_PRODUCT_NAME: 'AgentKit Studio',
          DSH_DESKTOP_PRIMARY_RUNTIME_DIR: primary, DSH_DESKTOP_DSH_DIR: dsh, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8',
          DSH_DESKTOP_PNPM_ENTRY: join(primary, 'dependencies/pnpm/bin/pnpm.mjs') });
        const { _electron } = await import('playwright-core');
        stage = '启动本地 Studio 桌面窗口';
        signal.throwIfAborted();
        const app = await _electron.launch({ executablePath: this.exe, args: ['--user-data-dir=' + userData, '--lang=zh-CN'], cwd, env, timeout: 60_000 });
        const child = app.process();
        const stop = () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); };
        signal.addEventListener('abort', stop, { once: true });
        try {
          signal.throwIfAborted();
          let response = '', loaded = '', failed = false;
          const downloads: Promise<void>[] = [];
          app.context().on('response', r => {
            if (!r.url().startsWith('dsh-app://app/plugins/')) return;
            downloads.push(r.body().then(bytes => {
              const offset = bytes.indexOf(client);
              if (offset >= 0) {
                response = digest(bytes);
                loaded = digest(bytes.subarray(offset, offset + client.length));
              }
            }).catch(() => {}));
          });
          const actual = await app.evaluate(({ app }) => ({ path: process.execPath, host: app.getVersion(), pid: process.pid,
            profile: app.getPath('userData'), arch: process.arch, electron: process.versions.electron, dir: process.env.DSH_DESKTOP_DSH_DIR }));
          requireDesktop(actual.pid === child.pid && actual.arch === 'arm64' && actual.dir === dsh
            && await realpath(actual.profile) === userData && await realpath(actual.path) === await realpath(this.exe),
          '实际启动的进程或配置目录与试点不符');
          const page = await app.firstWindow({ timeout: 60_000 });
          page.setDefaultTimeout(15_000);
          page.on('pageerror', () => { failed = true; });
          page.on('crash', () => { failed = true; });
          stage = '等待独立工作区和 Studio 入口就绪';
          await page.locator('.studio-agent-trigger').first().waitFor({ timeout: 110_000 });
          stage = '核对 Studio 窗口与真实 Host';
          const host = await checkHost(page);
          await Promise.all(downloads);
          requireDesktop(host === pin && loaded === digest(client) && response, '实际加载的 Host 或插件字节与本版不符');
          stage = '执行桌面走查';
          const result = await exercise(page, trial.plan, relay, trial.save, signal);
          signal.throwIfAborted();
          requireDesktop(!failed, 'Studio 渲染异常，未能核定结果');
          return DesktopProof.parse({ id: randomUUID(), phase: trial.phase, sha: trial.sha, startedAt, endedAt: now(),
            host: actual.host, plugin: version, dsh: host, electron: actual.electron, arch: actual.arch, processId: actual.pid,
            profile: digest(userData), client: digest(client), loaded, response, ...result });
        } finally {
          signal.removeEventListener('abort', stop);
          const timer = setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); }, 15_000);
          try { await app.close(); } finally { clearTimeout(timer); stop(); }
        }
      } finally { lifetime.abort(); await relay.close(); }
    } catch (error) {
      trial.signal.throwIfAborted();
      if (error instanceof DesktopBlocked) throw error;
      throw new DesktopBlocked(stage + '失败，需核对测试机，未计入代码返工');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
}
