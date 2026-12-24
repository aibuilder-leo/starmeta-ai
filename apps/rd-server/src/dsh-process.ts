import { createRequire } from 'node:module';
import { lstatSync } from 'node:fs';
import { mkdir, readFile, readlink, rename, symlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { buildSandboxLaunch, minimalChildEnvironment } from './runtime-sandbox';

const require = createRequire(import.meta.url);
export const DSH_ENGINE_VERSION: string = require('../package.json').dependencies['@deepseek-ai/dsh'];
export const dshSourceRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(dshSourceRoot, '../../..');
export const disabledSdkPlugins = ['sdk-jsonrpc-server', 'deepseek-llm-api-extensions', 'session-log-deepseek', 'plugin-package-inventory-deepseek', 'llm-deepseek', 'sandbox', 'sandbox-policy', 'subprocess', 'pty', 'terminal-bash', 'terminal-pwsh', 'llm-retry', 'jobs', 'persistent-bash', 'persistent-pwsh'];

// DSH enumerates optional packages using Node's ancestor lookup paths. Locate
// them only within this installation, even when the developer has ~/node_modules.
function ancestorNodeModules(): string[] {
  const paths: string[] = [];
  for (let parent = dirname(repoRoot); ; parent = dirname(parent)) {
    paths.push(join(parent, 'node_modules'));
    if (dirname(parent) === parent) return paths;
  }
}

/**
 * Give each private profile the exact SDK dependencies from this installation.
 * This also covers data directories outside Node's ambient workspace lookup.
 */
async function linkSdkDependencies(profileDir: string, dshManifest: string): Promise<void> {
  const dsh = createRequire(dshManifest);
  const sdkManifest = dsh.resolve('@deepseek-ai/dsh-sdk-minimal/package.json');
  const sdk = createRequire(sdkManifest);
  // The coding profile adds these plugins in cordis.patch.yml. They are not in sdk-minimal.
  // Link them from this install too, so a data directory outside the checkout can load the profile.
  const dependencies = new Set([
    ...Object.keys((sdk(sdkManifest) as { dependencies: Record<string, string> }).dependencies),
    '@deepseek-ai/dsh-agent-preset', '@deepseek-ai/dsh-agent-preset-registry', '@deepseek-ai/dsh-persona',
    '@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-compaction-tool-result-pruner',
  ]);
  const installed = join(repoRoot, 'node_modules');
  await Promise.all([...dependencies].map(async (name) => {
    const target = dirname(sdk.resolve(`${name}/package.json`));
    const offset = relative(installed, target);
    if (!offset || offset.startsWith('..') || isAbsolute(offset)) throw new Error('runtime.sdk_dependency_outside_installation');
    const link = join(profileDir, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true, mode: 0o700 });
    const previous = lstatSync(link, { throwIfNoEntry: false });
    if (previous && !previous.isSymbolicLink()) throw new Error('runtime.sdk_dependency_conflict');
    if (previous && await readlink(link) === target) return;
    const next = join(profileDir, `.sdk-link-${randomUUID()}`);
    await symlink(target, next, 'dir');
    await rename(next, link);
  }));
}

interface DshLaunchOptions {
  home: string;
  profile: string;
  proxy: { port: number; socketPath?: string };
  readRoots?: string[];
  signal?: AbortSignal;
}

export async function launchDsh({ home, profile, proxy, signal, readRoots = [] }: DshLaunchOptions) {
  signal?.throwIfAborted();
  const pkgPath = require.resolve('@deepseek-ai/dsh/package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version: string };
  if (pkg.version !== DSH_ENGINE_VERSION) throw new Error('runtime.engine_version_mismatch');
  await linkSdkDependencies(join(home, 'profiles', profile), pkgPath);
  const tsx = require.resolve('tsx/esm');
  const tsxRequire = createRequire(require.resolve('tsx/package.json'));
  const esbuildRequire = createRequire(tsxRequire.resolve('esbuild/package.json'));
  const esbuild = esbuildRequire.resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
  const roots = [join(repoRoot, 'node_modules'), dshSourceRoot, join(repoRoot, 'packages/contracts'),
    join(repoRoot, 'package.json'), join(repoRoot, 'tsconfig.base.json'), join(repoRoot, 'apps/rd-server/package.json'),
    join(repoRoot, 'apps/rd-server/tsconfig.json'), ...readRoots];
  if (process.platform === 'linux') roots.push(join(repoRoot, 'apps/rd-server/node_modules'));
  // The trusted profile may launch tsx's pinned esbuild helper. Its model-facing shell tools are disabled.
  const args = ['--import', tsx, ...(proxy.socketPath ? ['--import', join(dshSourceRoot, 'dsh-socket-bridge.ts')] : []),
    join(dirname(pkgPath), 'lib/bin.js'), '--profile', profile];
  const command = buildSandboxLaunch({ executable: process.execPath, args, cwd: home, home, readRoots: roots,
    writeRoots: [home], hiddenReadRoots: ancestorNodeModules(), network: 'loopback-proxy', proxyPort: proxy.port,
    ...(proxy.socketPath ? { loopbackSocketPath: proxy.socketPath } : {}), executableRoots: [esbuild], allowFork: true });
  const child = spawn(command.command, command.args, { cwd: home, env: minimalChildEnvironment(home), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  // The worker's stderr can contain model or plugin diagnostics.
  child.stderr.resume();
  const transport = new JsonRpcLineTransport(child.stdout, child.stdin);
  child.stdin.on('error', () => transport.close());
  child.once('exit', () => transport.close());
  child.once('error', () => transport.close());
  transport.start();
  const request = (method: string, params: object = {}, timeoutMs = 20_000) => transport.request(method, params,
    signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
  let closing: Promise<void> | undefined;
  return { child, transport, request, close: () => closing ??= closeChild(child, transport) };
}

export async function closeChild(child: ChildProcess, transport: JsonRpcLineTransport): Promise<void> {
  const killRemainder = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already reaped */ } };
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) { killRemainder(); transport.close(); return; }
  const exited = once(child, 'exit').then(() => true, () => true);
  const wait = async (ms: number) => Promise.race([exited, new Promise<false>((resolve) => { const timer = setTimeout(() => resolve(false), ms); timer.unref(); })]);
  try { await transport.request('shutdown', {}, AbortSignal.timeout(1000)); } catch { /* bounded escalation below */ }
  if (!await wait(1000)) {
    child.stdin?.end();
    if (!await wait(300)) {
      try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      if (!await wait(1000)) { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } await exited; }
    }
  }
  killRemainder();
  transport.close();
}
