import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { CreateProjectBody, ErrorCodes, RdError, personalRepositoryAddress, type PersonalProjectInput } from '@starmeta-ai/contracts/rd';
import { gitEnv, gitOk } from '../git';
import { githubCheckoutTimeoutMs, type GithubConnector } from './github-connector';
import type { RegisterRepository } from './connections';

const exec = promisify(execFile);
const branch = z.string().min(1).max(120).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/)
  .refine(s => !s.includes('..') && !s.includes('//') && !s.endsWith('/') && !s.endsWith('.'));
const repository = z.object({ id: z.number().int().positive(), private: z.literal(false), visibility: z.literal('public'),
  full_name: z.string(), size: z.number().int().nonnegative(), default_branch: branch });
const tip = z.object({ commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) });
export const publicHead = z.strictObject({ repository: z.string(), branch, sha: z.string().regex(/^[a-f0-9]{40}$/), providerId: z.number().int().positive() });
export type PublicHead = z.infer<typeof publicHead>;
export type AnonymousCheckout = (home: string, dir: string, head: PublicHead) => Promise<void>;

export async function verifyPublic(fetchImpl: typeof fetch, name: string): Promise<PublicHead> {
  if (personalRepositoryAddress('https://github.com/' + name, null)?.repository !== name)
    throw new RdError(ErrorCodes.validation, '公开仓库地址无效');
  const url = 'https://api.github.com/repos/' + name;
  async function read(path: string): Promise<unknown> {
    try {
      const response = await fetchImpl(path, { redirect: 'error', credentials: 'omit',
        headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(12000) });
      if (response.ok) return await response.json() as unknown;
    } catch { /* Never expose provider errors, URLs or request bodies. */ }
    throw new RdError(ErrorCodes.not_ready, '无法确认仓库公开可读，请核对地址。私有仓库请先保存地址并授权。');
  }
  const repo = repository.safeParse(await read(url));
  if (!repo.success || repo.data.full_name.toLowerCase() !== name.toLowerCase())
    throw new RdError(ErrorCodes.forbidden, '仅支持 GitHub 公开仓库，请核对完整地址');
  if (repo.data.size > 65536) throw new RdError(ErrorCodes.validation, '公开仓库超过 64 MiB，请使用受管接入');
  const ref = tip.safeParse(await read(url + '/branches/' + encodeURIComponent(repo.data.default_branch)));
  if (!ref.success) throw new RdError(ErrorCodes.not_ready, '无法核对默认分支，请确认仓库已有提交');
  return { repository: name, branch: repo.data.default_branch, sha: ref.data.commit.sha, providerId: repo.data.id };
}

export async function inspectPublic(name: string, fetchImpl: typeof fetch, connector?: GithubConnector) {
  const result = connector ? publicHead.parse(await connector.publicInfo(name)) : await verifyPublic(fetchImpl, name);
  if (result.repository !== name) throw new RdError(ErrorCodes.forbidden, '公开仓库不匹配');
  return result;
}

// Use only the public endpoint, without credential helpers, redirects or a worktree checkout.
export async function anonymousCheckout(home: string, dir: string, head: PublicHead, connector?: GithubConnector) {
  const remote = connector?.publicRemote(head.repository) ?? 'https://github.com/' + head.repository + '.git';
  const env = gitEnv(home);
  if (connector) {
    env.GIT_CONFIG_COUNT = '4';
    env.GIT_CONFIG_KEY_3 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_3 = 'Authorization: ' + connector.authorization;
  }
  const attempts = connector ? 3 : 1;
  let lastFailure: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const staging = join(home, `.source-full-${attempt}`);
    rmSync(staging, { recursive: true, force: true });
    try {
      await exec('git', ['-c', 'protocol.version=0', '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'protocol.allow=never',
        '-c', 'protocol.' + new URL(remote).protocol.slice(0, -1) + '.allow=always', 'clone',
        // Public projects are later used for independent workspaces and verification.
        // Keep the complete history of the selected default branch. A shallow clone
        // looks successful while silently dropping history required by review and
        // recovery, and it cannot be repaired after the origin is removed below.
        '--quiet', '--bare', '--no-tags', '--single-branch', '--branch=' + head.branch,
        '--', remote, staging], { env, timeout: connector ? githubCheckoutTimeoutMs : 60000, maxBuffer: 128000 });
      if (gitOk(staging, ['rev-parse', '--is-shallow-repository'], home) === 'true') {
        throw new RdError(ErrorCodes.not_ready, '公开仓库未完成完整检出，请稍后重试');
      }
      renameSync(staging, dir);
      return;
    } catch (error) {
      lastFailure = error;
      rmSync(staging, { recursive: true, force: true });
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, attempt * 1000));
    }
  }
  if (lastFailure instanceof RdError) throw lastFailure;
  throw new RdError(ErrorCodes.not_ready, '公开仓库完整检出失败，请稍后重试');
}

function initialize(home: string, dir: string, name: string) {
  mkdirSync(join(dir, 'src'), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, 'test'), { mode: 0o700 });
  gitOk(dir, ['init', '-q', '-b', 'main'], home);
  writeFileSync(join(dir, 'README.md'), '# ' + name + '\n\n源代码放在 src，自动化测试放在 test。使用 node --test 运行测试。\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  writeFileSync(join(dir, 'src/.gitkeep'), '');
  writeFileSync(join(dir, 'test/project.test.mjs'), [
    "import { test } from 'node:test';", "import assert from 'node:assert/strict';", "import { readFileSync } from 'node:fs';",
    "test('个人项目禁止发布到包仓库', () => {",
    "  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));",
    '  assert.equal(manifest.private, true);', '});', '',
  ].join('\n'));
  gitOk(dir, ['add', '--', 'README.md', 'package.json', 'src/.gitkeep', 'test/project.test.mjs'], home);
  gitOk(dir, ['commit', '-q', '-m', '初始化个人项目'], home);
}

/** A personal project has its own local Git baseline. No publisher, remote or shared credentials. */
export async function createPersonalProject(documents: string, input: PersonalProjectInput, key: string, guard: () => void,
  register: RegisterRepository, fetchImpl: typeof fetch, connector?: GithubConnector, checkout?: AnonymousCheckout) {
  guard();
  const address = input.source === 'public-github' ? personalRepositoryAddress(input.url, null) : undefined;
  if (input.source === 'public-github' && address?.provider !== 'github') throw new RdError(ErrorCodes.validation, '请填写公开 GitHub 地址');
  const head = address ? await inspectPublic(address.repository, fetchImpl, connector) : undefined;
  guard();
  const parent = join(documents, 'personal-projects');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(parent, 'project-'));
  const dir = join(home, head ? 'source.git' : 'source');
  let saved = false;
  try {
    if (head && address) {
      if (checkout) await checkout(home, dir, head);
      else await anonymousCheckout(home, dir, head, connector);
      guard();
      const ref = 'refs/heads/' + head.branch;
      if (gitOk(dir, ['symbolic-ref', 'HEAD'], home) !== ref || gitOk(dir, ['rev-parse', '--verify', ref + '^{commit}'], home) !== head.sha)
        throw new RdError(ErrorCodes.conflict, '仓库基线已变化，请重新接入');
      gitOk(dir, ['config', '--remove-section', 'remote.origin'], home);
      const live = await inspectPublic(address.repository, fetchImpl, connector);
      if (live.providerId !== head.providerId || live.branch !== head.branch || live.sha !== head.sha)
        throw new RdError(ErrorCodes.conflict, '仓库或默认分支发生了变化，请重新接入');
    } else if (input.source === 'new') initialize(home, dir, input.name);
    if (gitOk(dir, ['remote'], home)) throw new RdError(ErrorCodes.forbidden, '无法建立独立项目');
    guard();
    const body = CreateProjectBody.parse({
      requestId: key, name: input.source === 'new' ? input.name : address!.repository.split('/')[1]!.slice(0, 80),
      repoPath: dir, displayHttpUrl: address?.url ?? 'local://personal', baseBranch: head?.branch ?? 'main',
      ...(!head ? { commands: [{ id: 'test-1', kind: 'test', command: 'node --test', cwd: '.', required: true,
        timeoutMs: 30000, resultFormat: 'exit_code' }] } : {}),
    });
    const project = register(body, () => undefined);
    saved = true;
    return project;
  } catch (error) {
    if (error instanceof RdError) throw error;
    throw new RdError(ErrorCodes.not_ready, '创建项目失败，请检查仓库或稍后重试');
  } finally {
    if (!saved) rmSync(home, { recursive: true, force: true });
  }
}
