import { closeSync, fstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { git, gitOk } from '../git';

// The chunk is divisible by three so the concatenated base64 frames are canonical.
export function* bundleChunks(path: string, maxBytes = Infinity) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (!size || size > maxBytes) throw new Error('bundle.invalid_size');
    const bytes = Buffer.allocUnsafe(24 * 1024);
    for (let offset = 0; offset < size;) {
      const length = Math.min(size - offset, bytes.length);
      let used = 0;
      while (used < length) {
        const n = readSync(fd, bytes, used, length - used, null);
        if (!n) throw new Error('bundle.truncated');
        used += n;
      }
      yield bytes.subarray(0, length);
      offset += length;
    }
  } finally { closeSync(fd); }
}

export function bundleDigest(path: string) {
  const hash = createHash('sha256');
  for (const chunk of bundleChunks(path)) hash.update(chunk);
  return 'sha256:' + hash.digest('hex');
}

export function exportBundle(cwd: string, home: string, dataDir: string, sha: string, shallowBase?: string) {
  const dir = join(dataDir, 'execution-bundles');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = randomUUID(); const ref = `refs/starmate/export/${key}`;
  const path = join(dir, `${key}.bundle`);
  const view = shallowBase ? join(dir, key + '.git') : cwd;
  if (shallowBase && (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(shallowBase) ||
      git(cwd, ['merge-base', '--is-ancestor', shallowBase, sha], home).status !== 0))
    throw new Error('bundle.invalid_base');
  try {
    if (shallowBase) {
      // Git 2.39 does not pass --shallow-file to bundle's pack-objects subprocess.
      // A private bare view gives both processes the same boundary without changing the source.
      const objects = gitOk(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], home);
      if (/[\r\n]/.test(objects)) throw new Error('bundle.invalid_objects');
      gitOk(cwd, ['init','-q','--bare','--object-format='+(sha.length===64?'sha256':'sha1'),view],home);
      writeFileSync(join(view,'objects','info','alternates'),objects+'\n',{ flag:'wx',mode:0o600 });
      writeFileSync(join(view,'shallow'),shallowBase+'\n',{ flag:'wx',mode:0o600 });
    }
    gitOk(view, ['update-ref', ref, sha], home);
    gitOk(view, ['bundle', 'create', path, ref], home);
    return { path, digest: bundleDigest(path), ...(shallowBase ? { shallowBase } : {}) };
  } finally {
    if (shallowBase) rmSync(view,{recursive:true,force:true});
    else gitOk(cwd, ['update-ref', '-d', ref, sha], home);
  }
}

export function importBundle(input: { path: string; expectedDigest: string; cwd: string; home: string; expectedHead?: string }): string {
  if (bundleDigest(input.path) !== input.expectedDigest) throw new Error('bundle.digest_mismatch');
  const heads = gitOk(input.cwd, ['bundle', 'list-heads', input.path], input.home).split('\n').filter(Boolean);
  if (heads.length !== 1) throw new Error('bundle.invalid_refs');
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/starmate\/export\/[0-9a-f-]+)$/.exec(heads[0]!);
  if (!match) throw new Error('bundle.invalid_ref');
  if (input.expectedHead && match[1] !== input.expectedHead) throw new Error('bundle.head_mismatch');
  gitOk(input.cwd, ['fetch', '--no-tags', '--', input.path, match[2]!], input.home);
  const fetched = gitOk(input.cwd, ['rev-parse', 'FETCH_HEAD^{commit}'], input.home);
  if (fetched !== match[1]) throw new Error('bundle.object_mismatch');
  return fetched;
}

export function initializeFromBundle(input: { path: string; digest: string; cwd: string; home: string; expectedHead?: string }): void {
  mkdirSync(dirname(input.cwd), { recursive: true, mode: 0o700 });
  mkdirSync(input.cwd, { recursive: true, mode: 0o700 });
  mkdirSync(input.home, { recursive: true, mode: 0o700 });
  gitOk(input.cwd, ['init', '--quiet'], input.home);
  gitOk(input.cwd, ['config', 'core.hooksPath', '/dev/null'], input.home);
  const sha = importBundle({ path: input.path, expectedDigest: input.digest, cwd: input.cwd, home: input.home, expectedHead: input.expectedHead });
  gitOk(input.cwd, ['checkout', '--detach', sha], input.home);
}

export function importCandidate(input: { path: string; digest: string; cwd: string; home: string; expectedCurrent: string }): string {
  const current = gitOk(input.cwd, ['rev-parse', 'HEAD'], input.home);
  if (gitOk(input.cwd, ['status', '--porcelain'], input.home)) throw new Error('bundle.local_workspace_changed');
  const candidate = importBundle({ path: input.path, expectedDigest: input.digest, cwd: input.cwd, home: input.home });
  if (current === candidate) return current;
  if (current !== input.expectedCurrent) throw new Error('bundle.local_workspace_changed');
  if (git(input.cwd, ['merge-base', '--is-ancestor', current, candidate], input.home).status !== 0) throw new Error('bundle.not_descendant');
  gitOk(input.cwd, ['merge', '--ff-only', candidate], input.home);
  return gitOk(input.cwd, ['rev-parse', 'HEAD'], input.home);
}
