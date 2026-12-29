import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCodes, RdError, requestHash, type CheckoutProgress } from '@starmeta-ai/contracts/rd';
import { git, gitEnv } from '../git';

export const githubTransferMs = 600_000;
const unavailable = () => new RdError(ErrorCodes.not_ready, 'GitHub 完整检出失败，请检查网络或稍后重试');
const busy = new Set<string>();
type Progress = (phase: CheckoutProgress['phase']) => void;

// Only retry read requests. In particular do not replay OAuth, pushes or PR creation.
export async function githubRead(request: typeof fetch, url: string, init: RequestInit) {
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(12_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      const res = await request(url, { ...init, method: 'GET', redirect: 'error', signal });
      if (attempt >= 2 || ![408, 502, 503, 504].includes(res.status) || res.headers.has('retry-after')) return res;
      await res.body?.cancel();
    } catch (e) {
      if (attempt >= 2 || init.signal?.aborted) throw e;
    }
    await delay(400 * (attempt + 1), undefined, { signal: init.signal ?? undefined });
  }
}

async function gitTransfer(home: string, args: string[], signal: AbortSignal, authorization?: string) {
  signal.throwIfAborted();
  const env = gitEnv(home);
  if (authorization)
    Object.assign(env, {
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_3: 'http.extraHeader',
      GIT_CONFIG_VALUE_3: authorization,
    });
  // git-remote-https and index-pack must stop with their parent before a retry touches the same directory.
  const grouped = process.platform !== 'win32';
  const { code, message } = await new Promise<{ code: number | null; message: string }>((resolve, reject) => {
    const proc = spawn(
      'git',
      [
        '-c',
        'protocol.version=0',
        '-c',
        'http.followRedirects=false',
        '-c',
        'credential.helper=',
        '-c',
        'http.lowSpeedLimit=1',
        '-c',
        'http.lowSpeedTime=180',
        '-c',
        'fetch.fsckObjects=true',
        '-c',
        'gc.auto=0',
        ...args,
      ],
      { env, cwd: home, detached: grouped, stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let message = '';
    proc.stderr.on('data', (data: Buffer) => {
      message = (message + data.toString()).slice(-4096);
    });
    const stop = () => {
      if (!proc.pid) return;
      try {
        if (grouped) process.kill(-proc.pid, 'SIGKILL');
        else proc.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    proc.once('error', reject);
    proc.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      resolve({ code, message });
    });
  });
  signal.throwIfAborted();
  if (code === 0) return true;
  if (
    /authentication failed|could not read username|access denied|not found|returned error: (401|403|404|429)|couldn't find remote ref|certificate verification failed/i.test(
      message
    )
  )
    throw new RdError(ErrorCodes.unauthorized_action, '请核对 GitHub 令牌、仓库权限和基线分支');
  if (
    /timed? out|too slow|GnuTLS|SSL_ERROR|TLS connection|early EOF|unexpected disconnect|connection (?:reset|closed|refused)|failed to connect|could not resolve|HTTP\/2|returned error: (408|50[0234])|RPC failed|empty reply/i.test(
      message
    )
  )
    return false;
  throw unavailable();
}

interface Checkout {
  root: string;
  actor: string;
  repositoryId: string;
  branch: string;
  sha: string;
  remote: string;
  home: string;
  destination: string;
  authorization?: string;
  signal?: AbortSignal;
  guard?: () => void;
  progress?: Progress;
}

// Single control-plane writer. Only cache objects from a trusted upstream, never from a project workspace.
async function prune(root: string, current: string) {
  const entries = await Promise.all(
    (await readdir(root))
      .filter((name) => /^[a-f0-9]{64}$/.test(name))
      .map(async (name) => {
        const path = join(root, name);
        return { path, time: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 };
      })
  );
  let retained = 0;
  for (const item of entries.sort((a, b) => b.time - a.time)) {
    const own = item.path === current;
    if (Date.now() - item.time <= 86_400_000 && (own || ++retained < 12)) continue;
    if (!own && busy.has(item.path)) continue;
    busy.add(item.path);
    try {
      // A parallel checkout may have refreshed the directory since the scan.
      if ((await stat(item.path).catch(() => undefined))?.mtimeMs === item.time)
        await rm(item.path, { recursive: true, force: true });
    } finally {
      if (!own) busy.delete(item.path);
    }
  }
}

export async function checkoutGithub(input: Checkout) {
  const { root, actor, repositoryId, branch, sha, remote, home, destination, authorization, guard, progress } = input;
  if (
    !/^[0-9a-f]{40}$/.test(sha) ||
    !repositoryId ||
    !actor ||
    branch.startsWith('-') ||
    git(home, ['check-ref-format', 'refs/heads/' + branch], home).status !== 0
  )
    throw new RdError(ErrorCodes.validation, 'GitHub 基线无效');
  const cache = join(root, requestHash([actor, repositoryId, branch]));
  if (busy.has(cache)) throw new RdError(ErrorCodes.conflict, '正在同步同一仓库的基线，请稍后重试');
  busy.add(cache);
  const timeout = AbortSignal.timeout(githubTransferMs);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  const ref = 'refs/heads/' + branch;
  const tip = (dir: string) => git(dir, ['rev-parse', '--verify', ref + '^{commit}'], home).stdout.trim();
  try {
    guard?.();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await prune(root, cache);
    if (!(await gitTransfer(home, ['init', '--bare', '--quiet', cache], signal))) throw unavailable();
    const hit = tip(cache) === sha;
    if (hit) progress?.('cached');
    else {
      for (let attempt = 0; attempt < 3; attempt++) {
        guard?.();
        progress?.(attempt ? 'retrying' : 'downloading');
        if (attempt) await delay(1000 * attempt, undefined, { signal });
        if (
          await gitTransfer(
            home,
            [
              '-C',
              cache,
              'fetch',
              '--quiet',
              '--force',
              '--no-tags',
              '--no-recurse-submodules',
              '--no-write-fetch-head',
              '--',
              remote,
              ref + ':' + ref,
            ],
            signal,
            authorization
          )
        )
          break;
        if (attempt === 2) throw unavailable();
      }
    }
    guard?.();
    if (tip(cache) !== sha) throw new RdError(ErrorCodes.conflict, 'GitHub 分支已更新，请重新接入');
    await utimes(cache, new Date(), new Date());
    // Use the local Git transport, not hardlinks or alternates. Only reachable objects enter the project.
    if (
      !(await gitTransfer(
        home,
        [
          'clone',
          '--bare',
          '--quiet',
          '--no-local',
          '--single-branch',
          '--no-tags',
          '--branch=' + branch,
          '--',
          cache,
          destination,
        ],
        signal
      )) ||
      tip(destination) !== sha ||
      git(destination, ['rev-parse', '--is-shallow-repository'], home).stdout.trim() !== 'false' ||
      git(destination, ['remote', 'set-url', 'origin', remote], home).status !== 0
    )
      throw unavailable();
    signal.throwIfAborted();
    return hit ? 'hit' : 'fetched';
  } catch (e) {
    if (timeout.aborted) throw new RdError(ErrorCodes.not_ready, 'GitHub 检出超过 600 秒，请稍后重试');
    if (e instanceof RdError) throw e;
    throw unavailable();
  } finally {
    busy.delete(cache);
  }
}
