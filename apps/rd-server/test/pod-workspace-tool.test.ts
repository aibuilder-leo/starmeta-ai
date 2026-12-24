import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { gitOk } from '../src/git';
import { exportBundle, importCandidate } from '../src/runners/bundle';
import { ensureSeedRepo } from '../src/workspace';

const entry = fileURLToPath(new URL('../../../deploy/sandbox/workspace-tool.mjs', import.meta.url));
const hash = (bytes: Buffer | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const run = (root: string, operation: string, args: string[], bytes?: Buffer) =>
  spawnSync(process.execPath, [entry, root, operation, ...args], { input: bytes?.toString('base64'), encoding: 'utf8' });

describe('P0-D packaged Pod workspace helper', () => {
  it('restores offline packages for matching manifests only, without adding them to the candidate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-helper-offline-'));
    try {
      const seed = ensureSeedRepo(join(dir, 'seed'));
      const tool = join(dir, 'workspace-tool.mjs'), work = join(dir, 'work');
      copyFileSync(entry, tool);
      mkdirSync(work);
      const manifest = '{"name":"fixture","dependencies":{"example":"1.0.0"}}';
      const lock = 'lockfileVersion: 9';
      const key = [manifest,lock].map(data => hash(data).slice(7)).join('-');
      const cached = join(dir, 'offline', key, 'example');
      mkdirSync(cached, { recursive:true });
      writeFileSync(join(cached,'index.js'),'module.exports = 123');
      writeFileSync(join(seed.path,'package.json'),manifest);
      writeFileSync(join(seed.path,'.gitignore'),'node_modules/\n');
      for (const version of [lock, lock+'\n# changed']) {
        writeFileSync(join(seed.path,'pnpm-lock.yaml'),version);
        const git = (...args:string[]) => gitOk(seed.path,args,dir);
        git('add','-A');
        git('commit','-m','fixture');
        const head = git('rev-parse','HEAD');
        const bundle = exportBundle(seed.path,dir,dir,head,head);
        const input = readFileSync(bundle.path).toString('base64');
        const result = spawnSync(process.execPath,[tool,work,'import',head,bundle.digest,head,String(input.length)],{input,encoding:'utf8'});
        expect(result.stdout).toBe(head);
        expect(existsSync(join(work,'node_modules','example','index.js'))).toBe(version === lock);
        expect(gitOk(work,['status','--porcelain'],dir)).toBe('');
      }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });

  it('returns the command exit status and preserves both output channels', () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-helper-exec-'));
    try {
      const result = run(root, 'run', ['.', process.execPath, '-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 17']);
      expect([result.status, result.stdout, result.stderr]).toEqual([17, 'out', 'err']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('passes paths and search data both literally and through bounded regex/glob semantics', () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-helper-'));
    try {
      mkdirSync(join(root, 'nested'));
      const name = 'nested/[price].txt';
      const original = 'price £42 [unit]';
      const write = run(root, 'write', [name, ''], Buffer.from(original));
      expect(write.status).toBe(0);
      const read = run(root, 'read', [name, '1', '', '50']);
      expect(JSON.parse(read.stdout)).toEqual({ text: original, truncated: false });
      const search = run(root, 'search', ['^PRICE', JSON.stringify({ regex: true, glob: '**/*.txt', ignoreCase: true, maxResults: 2 }), '.']);
      expect(JSON.parse(search.stdout)).toEqual({ matches: [{ path: name, line: 1, text: original }], truncated: false });
      expect(run(root, 'write', [name, hash('changed')], Buffer.from('new')).status).toBe(42);
      expect(readFileSync(join(root, name), 'utf8')).toBe(original);
      expect(run(root, 'write', [name, hash(original)], Buffer.from('updated')).status).toBe(0);
      expect(readFileSync(join(root, name), 'utf8')).toBe('updated');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('writes framed content, including an empty file, with stdin still open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-helper-framed-'));
    try {
      for (const [name, content] of [['body.txt', 'synthetic £\n'.repeat(8000)], ['empty.txt', '']] as const) {
        const payload = Buffer.from(content).toString('base64');
        const child = spawn(process.execPath, [entry, root, 'write', name, '', String(payload.length)], {
          stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
        });
        const result = new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', resolve);
          child.stdin.once('error', reject);
        });
        try {
          if (payload.length) child.stdin.write(payload);
          expect(await result).toBe(0);
          expect(readFileSync(join(root, name), 'utf8')).toBe(content);
        } finally { child.stdin.destroy(); }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 12_000);

  it('rejects truncated or oversized framed writes and keeps the existing file', () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-helper-framed-invalid-'));
    try {
      const path = join(root, 'existing.txt');
      const maxBytes = 512 * 1024;
      writeFileSync(path, 'original');
      const assertRejected = (length: string, bytes?: Buffer) => {
        const result = run(root, 'write', ['existing.txt', hash('original'), length], bytes);
        expect(result.status).toBe(1);
        expect(readFileSync(path, 'utf8')).toBe('original');
      };
      assertRejected('8', Buffer.from('x'));
      assertRejected('4', Buffer.from('extra input'));
      assertRejected(String(Math.ceil(maxBytes / 3) * 4 + 4));
      const oversized = Buffer.alloc(maxBytes + 1, 42);
      assertRejected(String(oversized.toString('base64').length), oversized);
      const maximum = oversized.subarray(0, maxBytes);
      const length = String(maximum.toString('base64').length);
      expect(run(root, 'write', ['existing.txt', hash('other'), length], maximum).status).toBe(42);
      expect(run(root, 'write', ['existing.txt', hash('original'), length], maximum).status).toBe(0);
      expect(readFileSync(path).equals(maximum)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('matches Pod regex against physical LF-delimited lines and permits the normalized pattern bound', () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-helper-regex-'));
    try {
      writeFileSync(join(root, 'lines.txt'), 'z\r\nnext\u2028value\n' + 'A'.repeat(150) + '\n');
      writeFileSync(join(root, 'empty.txt'), '');
      const options = JSON.stringify({ regex: true });
      const search = (pattern: string) => JSON.parse(run(root, 'search', [pattern, options, '.']).stdout);
      expect(search('z$').matches).toEqual([]);
      expect(search('next.value').matches).toMatchObject([{ path: 'lines.txt', line: 2 }]);
      expect(search('^$').matches).toEqual([]);
      expect(search('[aA]'.repeat(150)).matches).toMatchObject([{ path: 'lines.txt', line: 3 }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rechecks checkpointed source bytes and Git metadata without rejecting generated prepare output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-checkpoint-proof-'));
    try {
      const seed = ensureSeedRepo(join(dir, 'seed'));
      const sandboxTmp = join(dir, 'verify-tmp');
      mkdirSync(sandboxTmp);
      const proof = (operation: string, input: string) => spawnSync(process.execPath, [entry, seed.path, operation, input], {
        encoding: 'utf8', env: { ...process.env, TMPDIR: sandboxTmp, TMP: sandboxTmp, TEMP: sandboxTmp },
      });
      const captured = proof('checkpoint', seed.sha);
      expect(captured.status).toBe(0);
      expect(captured.stdout).toMatch(/^[0-9a-f-]{36}:sha256:[0-9a-f]{64}$/);
      const recheck = () => proof('verify-checkpoint', captured.stdout).stdout;

      mkdirSync(join(seed.path, 'node_modules'));
      writeFileSync(join(seed.path, 'node_modules', 'prepared.txt'), 'generated');
      expect(recheck()).toBe('match');

      const tracked = join(seed.path, 'test', 'check.mjs');
      const saved = readFileSync(tracked);
      writeFileSync(tracked, 'changed candidate bytes');
      expect(recheck()).toBe('mismatch');
      writeFileSync(tracked, saved);
      expect(recheck()).toBe('match');

      const configuration = join(seed.path, '.git', 'config');
      writeFileSync(configuration, '\n# local metadata change\n', { flag: 'a' });
      expect(recheck()).toBe('mismatch');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('omits history before a frozen repair base without truncating the checkout or losing verification ancestry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-helper-shallow-'));
    try {
      const seed = ensureSeedRepo(join(dir, 'seed'));
      const work = join(dir,'work'), verify = join(dir,'verify');
      mkdirSync(work);
      mkdirSync(verify);
      const head = (repo:string) => gitOk(repo,['rev-parse','HEAD'],dir);
      const count = (repo:string) => gitOk(repo,['rev-list','--count','HEAD'],dir);
      const commit = (repo:string) => gitOk(repo,['commit','--allow-empty','-m','revision'],dir);
      const load = (path:string, sha:string, base:string) => {
        const bundle=exportBundle(seed.path,dir,dir,sha,base);
        const bytes=readFileSync(bundle.path);
        return run(path,'import',[sha,bundle.digest,base,String(bytes.toString('base64').length)],bytes);
      };
      commit(seed.path);
      const base=head(seed.path);
      expect(load(work,base,base).stdout).toBe(base);
      // Counting commits alone would miss a bundle that still shipped the entire history.
      expect(()=>gitOk(work,['cat-file','-e',seed.sha],dir)).toThrow();
      expect(count(work)).toBe('1');
      expect(count(seed.path)).toBe('2');
      commit(work);
      const sha=head(work);
      const exported=run(work,'export',[base]);
      const bytes=Buffer.from(exported.stdout.split('\n')[1]!,'base64');
      const path=join(dir,'candidate.bundle');
      writeFileSync(path,bytes);
      expect(importCandidate({path,digest:hash(bytes),cwd:seed.path,home:dir,expectedCurrent:base})).toBe(sha);
      expect(load(verify,sha,base).stdout).toBe(sha);
      expect(count(verify)).toBe('2');
      expect(count(seed.path)).toBe('3');
      expect(()=>exportBundle(seed.path,dir,dir,base,sha)).toThrow('invalid_base');
    } finally { rmSync(dir, { recursive:true,force:true }); }
  });

  it('round-trips a fixed baseline and candidate bundle through the platform ref format', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-helper-bundle-'));
    try {
      const seed = ensureSeedRepo(join(dir, 'seed'));
      const home = join(dir, 'home');
      mkdirSync(home);
      const root = join(dir, 'work');
      mkdirSync(root);
      const baseline = exportBundle(seed.path, home, dir, seed.sha);
      const baselineBytes = readFileSync(baseline.path);
      const length = String(baselineBytes.toString('base64').length);
      expect(run(root, 'import', [seed.sha, baseline.digest, String(Number(length) + 4)], baselineBytes).status).toBe(1);
      expect(run(root, 'import', [seed.sha, hash('other'), length], baselineBytes).status).toBe(1);
      const imported = run(root, 'import', [seed.sha, baseline.digest, length], baselineBytes);
      expect(imported.status).toBe(0);
      expect(imported.stdout).toBe(seed.sha);
      writeFileSync(join(root, 'src/helper-change.txt'), 'candidate');
      gitOk(root, ['add', 'src/helper-change.txt'], home);
      gitOk(root, ['-c', 'user.name=StarMate', '-c', 'user.email=unit@example.test', 'commit', '-m', 'candidate'], home);
      const exported = run(root, 'export', [seed.sha]);
      expect(exported.status).toBe(0);
      const [headSha, body] = exported.stdout.split('\n');
      const bytes = Buffer.from(body!, 'base64');
      const path = join(dir, 'candidate.bundle');
      writeFileSync(path, bytes);
      expect(importCandidate({ path, digest: hash(bytes), cwd: seed.path, home, expectedCurrent: seed.sha })).toBe(headSha);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
