import { spawnSync } from 'node:child_process';

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** 工作区 git 只带最小环境。不继承父进程环境，避免把令牌带进命令。 */
export function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
    GIT_CONFIG_KEY_1: 'user.email',
    GIT_CONFIG_VALUE_1: 'starmate@localhost',
    GIT_CONFIG_KEY_2: 'user.name',
    GIT_CONFIG_VALUE_2: 'starmate',
    GIT_AUTHOR_NAME: 'starmate',
    GIT_AUTHOR_EMAIL: 'starmate@localhost',
    GIT_COMMITTER_NAME: 'starmate',
    GIT_COMMITTER_EMAIL: 'starmate@localhost',
  };
}

export function git(cwd: string, args: string[], home: string): GitResult {
  const result = spawnSync('git', args, { cwd, env: gitEnv(home), encoding: 'utf8' });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr || (result.error ? String(result.error.message) : ''),
  };
}

export function gitOk(cwd: string, args: string[], home: string): string {
  const result = git(cwd, args, home);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout.trim();
}

/** Keep paths byte-for-byte up to Git's NUL delimiter, including initial and trailing spaces. */
export function changedRepositoryPaths(repo: string, home: string, base: string, candidate: string): string[] {
  const result = git(repo, ['diff', '--no-renames', '--name-only', '-z', base + '..' + candidate], home);
  if (result.status) throw Error('无法读取固定候选的变更路径');
  return result.stdout.split('\0').filter(Boolean);
}
