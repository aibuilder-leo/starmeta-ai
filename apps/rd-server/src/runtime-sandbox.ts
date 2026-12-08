import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path';

export interface SandboxLaunchOptions {
  executable: string;
  args: string[];
  cwd: string;
  home: string;
  /** Explicit trusted paths, files or directories; no ambient home or whole checkout. */
  readRoots: string[];
  writeRoots: string[];
  network: 'none' | 'loopback-proxy';
  proxyPort?: number;
  /** Coding commands may execute programs inside these roots; DSH needs only its Node binary. */
  executableRoots?: string[];
  hiddenReadRoots?: string[];
  deniedReadRoots?: string[];
  deniedWriteRoots?: string[];
  /** Lock directory inodes (rename/unlink/chmod), while allowing child creation. */
  lockedDirectories?: string[];
  /** Default denies fork/posix_spawn at the OS boundary. Only the trusted DSH loader may opt in. */
  allowFork?: boolean;
  /** Linux：模型代理的 unix socket 路径；提供时把它绑定进网络命名空间（TCP 回环不被放行）。 */
  loopbackSocketPath?: string;
}

/** 当前平台的 OS 隔离实现；`null` 表示不可用（真实运行时必须拒绝启动）。 */
export type SandboxPlatform = 'macos-seatbelt' | 'linux-bwrap';

const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];

function bwrapPath(): string | null {
  return BWRAP_CANDIDATES.find((path) => existsSync(path)) ?? null;
}

/**
 * 平台隔离实现。macOS 用 Seatbelt（`sandbox-exec`），Linux 容器用 bubblewrap（`bwrap`）。
 * 两者都没有时返回 `null`：真实运行时**拒绝启动**，不回退到无隔离执行。
 */
export function sandboxPlatform(): SandboxPlatform | null {
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) return 'macos-seatbelt';
  if (process.platform === 'linux' && bwrapPath() !== null) return 'linux-bwrap';
  return null;
}

export function sandboxAvailable(): boolean {
  return sandboxPlatform() !== null;
}

function canonical(path: string): string {
  if (!isAbsolute(path) || path.includes('\0')) throw new Error('runtime.invalid_sandbox_path');
  return realpathSync(path);
}

function rule(path: string): string {
  return `(${statSync(path).isDirectory() ? 'subpath' : 'literal'} ${JSON.stringify(path)})`;
}

function deniedRule(path: string): string {
  if (!isAbsolute(path) || path.includes('\0')) throw new Error('runtime.invalid_sandbox_path');
  // A protected path may not yet exist; its future descendants are still protected.
  return `(subpath ${JSON.stringify(resolve(path))})`;
}

/** The ancestor directory itself is needed by dyld/Node; its contents are not recursively granted. */
function ancestors(paths: string[]): string[] {
  const result = new Set<string>();
  for (const path of paths) {
    let parent = dirname(path);
    while (true) {
      result.add(parent);
      if (parent === parse(parent).root) break;
      parent = dirname(parent);
    }
  }
  return [...result].map((path) => `(literal ${JSON.stringify(path)})`);
}

export function buildSandboxLaunch(options: SandboxLaunchOptions): { command: string; args: string[]; policy: string } {
  const platform = sandboxPlatform();
  if (platform === 'linux-bwrap') return buildBwrapLaunch(options);
  if (platform !== 'macos-seatbelt') throw new Error('runtime.os_sandbox_unavailable');
  const executable = canonical(options.executable);
  const systemRead = ['/System', '/usr/lib', '/usr/share', '/Library/Apple/System', '/dev'].filter(existsSync);
  const read = [...new Set([...systemRead, executable, options.cwd, options.home, ...options.readRoots, ...options.writeRoots].map(canonical))];
  const write = [...new Set(options.writeRoots.map(canonical))];
  const exec = [...new Set([executable, ...(options.executableRoots ?? [])].map(canonical))];
  if (options.network === 'loopback-proxy' && (!Number.isInteger(options.proxyPort) || options.proxyPort! < 1 || options.proxyPort! > 65535)) {
    throw new Error('runtime.invalid_proxy_port');
  }
  const policy = [
    '(version 1)',
    '(allow default)',
    // Denying outside a whitelist avoids an unconditional deny overriding a later allow.
    `(deny file-read-data (require-not (require-any ${[...read.map(rule), ...ancestors(read)].join(' ')})))`,
    `(deny file-write* (require-not (require-any (literal "/dev/null") ${write.map(rule).join(' ')})))`,
    `(deny process-exec (require-not (require-any ${exec.map(rule).join(' ')})))`,
    ...(options.allowFork === true ? [] : [
      '(deny process-fork)', '(deny signal)', '(deny process-info*)', '(deny mach-lookup)', '(deny mach-task*)',
      // macOS 26 CI permits task_name_for_pid despite mach-task*. Block its entry point
      // and task_for_pid directly as well. XNU osfmk/kern/syscall_sw.c assigns traps 44/45:
      // https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/syscall_sw.c
      '(deny syscall-mach (machtrap-number 44 45))',
    ]),
    '(deny network-inbound)',
    options.network === 'none' ? '(deny network-outbound)' : `(deny network-outbound (require-not (remote ip "localhost:${options.proxyPort}")))`,
    ...(options.hiddenReadRoots ?? []).map((path) => `(deny file-read* ${deniedRule(path)})`),
    ...(options.deniedReadRoots ?? []).map((path) => `(deny file-read-data ${deniedRule(path)})`),
    ...(options.deniedWriteRoots ?? []).map((path) => `(deny file-write* ${deniedRule(path)})`),
    ...(options.lockedDirectories ?? []).map((path) => `(deny file-write* (literal ${JSON.stringify(canonical(path))}))`),
  ].join('\n');
  return { command: '/usr/bin/sandbox-exec', args: ['-p', policy, executable, ...options.args], policy };
}

export function minimalChildEnvironment(home: string): NodeJS.ProcessEnv {
  const realHome = canonical(resolve(home));
  return { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: realHome, TMPDIR: realHome, DSH_HOME: realHome, DSH_TELEMETRY_DISABLED: '1', LOG_LEVEL: 'warn', LANG: 'en_US.UTF-8' };
}

/**
 * Linux 容器内的 OS 隔离（`bwrap`）：新建 user/pid/ipc/uts/net 命名空间，只读绑定
 * 系统与检出目录，可写绑定只有明确白名单，`--clearenv` 后只注入最小环境。
 *
 * 网络：`bwrap` 无法按端口做「只能访问本机模型代理」的策略，因此
 * - `network: 'none'`：`--unshare-net`，完全断网；
 * - `network: 'loopback-proxy'`：**只有**给出 `loopbackSocketPath`（模型代理的 unix socket）
 *   时才把该 socket 绑定进沙箱；否则拒绝启动（`runtime.linux_loopback_proxy_unsupported`），
 *   绝不把「只能访问代理端口」降级成「可访问全部回环」。
 */
export function buildBwrapLaunch(options: SandboxLaunchOptions): { command: string; args: string[]; policy: string } {
  const bwrap = bwrapPath();
  if (!bwrap) throw new Error('runtime.os_sandbox_unavailable');
  const launch = bwrapLaunchArgs(options);
  if (options.network === 'loopback-proxy' && options.loopbackSocketPath &&
    !statSync(options.loopbackSocketPath, { throwIfNoEntry: false })?.isSocket()) {
    throw new Error('runtime.linux_loopback_proxy_unsupported');
  }
  return { command: bwrap, ...launch };
}

/** 纯函数：不解码平台可用性，便于在任意平台上单测参数生成与拒绝边界。 */
export function bwrapLaunchArgs(options: SandboxLaunchOptions): { args: string[]; policy: string } {
  const socketPath = options.network === 'loopback-proxy' ? options.loopbackSocketPath : undefined;
  if (options.network === 'loopback-proxy' && !socketPath) throw new Error('runtime.linux_loopback_proxy_unsupported');
  if (socketPath && (!isAbsolute(socketPath) || socketPath.includes('\0') || resolve(socketPath) === parse(socketPath).root)) {
    throw new Error('runtime.invalid_sandbox_path');
  }
  const paths = [options.cwd, options.executable, ...(options.executableRoots ?? []), ...options.readRoots, ...options.writeRoots];
  const declaredPaths = new Map(paths.map((path) => [resolve(path), canonical(path)]));
  const read = [...new Set(declaredPaths.values())].sort();
  const write = [...new Set(options.writeRoots.map(canonical))].sort();
  if (read.some((path) => path === parse(path).root)) throw new Error('runtime.invalid_sandbox_path');
  const systemRead = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/resolv.conf', '/etc/passwd', '/etc/group'].filter(existsSync);
  const args: string[] = [
    '--die-with-parent', '--new-session', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup',
    // 网络命名空间：无论哪种模式都不共享宿主网络（unix socket 经文件系统绑定进入）。
    '--unshare-net',
    // A pod can mask entries under /proc, which prevents mounting a new procfs
    // in the nested user namespace. The sandbox needs no process filesystem.
    '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv',
  ];
  // Bubblewrap creates any missing destination parents inside the sandbox.
  for (const path of [...new Set([...systemRead, ...read])]) {
    if (!write.includes(path)) args.push('--ro-bind', path, path);
  }
  for (const path of write) args.push('--bind', path, path);
  // Preserve explicitly requested symlink paths without mounting their host ancestors.
  const mounted = new Set([...systemRead, ...read]);
  for (const [path, target] of [...declaredPaths].sort(([a], [b]) => a.length - b.length)) {
    if ([...mounted].some((entry) => path === entry || path.startsWith(entry + sep))) continue;
    args.push('--symlink', target, path);
    mounted.add(path);
  }
  if (socketPath) {
    args.push('--bind', socketPath, socketPath);
    if (options.proxyPort) {
      args.push('--setenv', 'STARMATE_PROXY_SOCKET', socketPath);
      args.push('--setenv', 'STARMATE_PROXY_PORT', String(options.proxyPort));
    }
  }
  // 只注入最小环境；控制面的环境变量（凭证、模型密钥）不会进入沙箱。
  for (const [key, value] of Object.entries(minimalChildEnvironment(options.home))) {
    if (value !== undefined) args.push('--setenv', key, value);
  }
  args.push('--chdir', canonical(options.cwd), '--', canonical(options.executable), ...options.args);
  const policy = JSON.stringify({
    platform: 'linux-bwrap', network: options.network, read, write,
    loopbackSocketPath: socketPath ?? null, allowFork: options.allowFork === true,
  });
  return { args, policy };
}
