import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { describe, expect, it } from 'vitest';
import { buildSandboxLaunch, minimalChildEnvironment, sandboxPlatform } from '../src/runtime-sandbox';
import { checkedRepositoryPath, readRepositoryFile, writeRepositoryFile } from '../src/runtime-files';
import { FakeRuntime, type AttemptContext } from '../src/runtime';
import { ensureSeedRepo, Workspace } from '../src/workspace';
import { gitOk } from '../src/git';
import { closeChild } from '../src/dsh-coding';

function context(cwd: string, home: string): AttemptContext { return { attemptId: 'a', taskId: 't', runId: 'r', epoch: 1, nodeType: 'execute', cwd, home, snapshot: { goal: 'synthetic', planHash: 'hash', planConfirmed: true, allowedPaths: ['src/**'], answers: [], delivery: 'diff', publicNumber: 'T-boundary' }, fence: () => undefined }; }

describe('runtime filesystem and OS boundaries', () => {
  it('rejects symlink files/directories, metadata, traversal and review writes before any filesystem mutation', () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-path-'));
    const cwd = join(root, 'workspace'); const home = join(root, 'home');
    mkdirSync(join(cwd, 'src'), { recursive: true }); mkdirSync(home);
    const external = join(root, 'credential'); writeFileSync(external, 'synthetic-private');
    symlinkSync(external, join(cwd, 'src', 'link')); symlinkSync(root, join(cwd, 'src', 'dirlink'));
    const ctx = context(cwd, home);
    try {
      for (const path of ['src/link', 'src/dirlink/credential', '../credential', '.git/config', '.env', 'test/file']) expect(() => writeRepositoryFile(ctx, path, 'bad')).toThrow();
      for (const path of ['src/link', 'src/dirlink/credential', '../credential']) expect(() => readRepositoryFile(ctx, path)).toThrow();
      expect(readFileSync(external, 'utf8')).toBe('synthetic-private');
      ctx.snapshot.allowedPaths = ['**'];
      expect(() => checkedRepositoryPath(ctx, '.git/config', true)).toThrow(/保护/);
      ctx.snapshot.taskKind = 'review'; ctx.snapshot.allowedPaths = [];
      expect(() => writeRepositoryFile(ctx, 'src/new', 'bad')).toThrow(/写权限/);
      expect(existsSync(join(cwd, 'src/new'))).toBe(false);
      writeFileSync(join(cwd, 'src/readable'), 'a\nb\nc\n');
      expect(readRepositoryFile(ctx, 'src/readable', 2, 2).text).toBe('2: b');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('FakeRuntime respects confirmed test-only write scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-fake-scope-'));
    try {
      const repo = ensureSeedRepo(join(dir, 'repo'));
      const place = new Workspace(dir).prepare({ repoPath: repo.path, publicNumber: 'T-12', branch: 'starmate/T-12' });
      const ctx = context(place.cwd, place.home); ctx.snapshot.allowedPaths = ['test/**'];
      const result = await new FakeRuntime().run(ctx);
      expect(result.type).toBe('submit_delivery');
      expect(existsSync(join(place.cwd, 'src/starmate-note.txt'))).toBe(false);
      expect(gitOk(place.cwd, ['show', '--format=', '--name-only', 'HEAD'], place.home)).toBe('test/starmate-note.txt');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(sandboxPlatform() !== 'macos-seatbelt')('Seatbelt denies outside/symlink/metadata writes and all network except the exact proxy port', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-seatbelt-'));
    const cwd = join(root, 'workspace'); const home = join(root, 'home');
    mkdirSync(cwd); mkdirSync(home); mkdirSync(join(cwd, '.git'));
    writeFileSync(join(cwd, 'allowed'), 'allowed'); writeFileSync(join(root, 'credential'), 'synthetic-private');
    symlinkSync(join(root, 'credential'), join(cwd, 'link'));
    const allowedServer = createServer((_req, res) => res.end('ok'));
    const deniedServer = createServer((_req, res) => res.end('denied'));
    await new Promise<void>((resolve) => allowedServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => deniedServer.listen(0, '127.0.0.1', resolve));
    const port = (allowedServer.address() as { port: number }).port;
    const other = (deniedServer.address() as { port: number }).port;
    const script = `const fs=require('fs');const http=require('http');const r={env:process.env.STARMATE_MODEL_API_KEY??null};for(const[k,p]of Object.entries(${JSON.stringify({ allowed: join(cwd, 'allowed'), outside: join(root, 'credential'), symlink: join(cwd, 'link') })})){try{r[k]=fs.readFileSync(p,'utf8')}catch(e){r[k]=e.code}}for(const[k,p]of Object.entries(${JSON.stringify({ write: join(cwd, 'new'), git: join(cwd, '.git/config'), home: join(home, 'ok') })})){try{fs.writeFileSync(p,'x');r[k]='ok'}catch(e){r[k]=e.code}}const req=p=>new Promise(d=>{const q=http.get('http://127.0.0.1:'+p,s=>{s.resume();d(s.statusCode)});q.on('error',e=>d(e.code));q.setTimeout(1000,()=>{q.destroy();d('timeout')})});Promise.all([req(${port}),req(${other})]).then(n=>{r.network=n;console.log(JSON.stringify(r))})`;
    try {
      const launch = buildSandboxLaunch({ executable: process.execPath, args: ['-e', script], cwd, home, readRoots: [dirname(dirname(process.execPath))], writeRoots: [home], network: 'loopback-proxy', proxyPort: port, deniedWriteRoots: [join(cwd, '.git')] });
      const child = spawn(launch.command, launch.args, { cwd, env: minimalChildEnvironment(home), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = ''; child.stdout.on('data', (bytes) => { stdout += String(bytes); }); child.stderr.on('data', (bytes) => { stderr += String(bytes); });
      const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(JSON.parse(stdout)).toEqual({ env: null, allowed: 'allowed', outside: 'EPERM', symlink: 'EPERM', write: 'EPERM', git: 'EPERM', home: 'ok', network: [200, 'EPERM'] });
    } finally { allowedServer.closeAllConnections(); deniedServer.closeAllConnections(); await Promise.all([new Promise<void>((resolve) => allowedServer.close(() => resolve())), new Promise<void>((resolve) => deniedServer.close(() => resolve()))]); chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(sandboxPlatform() !== 'macos-seatbelt')('default OS policy denies both ordinary and detached subprocesses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-no-fork-'));
    const cwd = join(root, 'workspace'); const home = join(root, 'home');
    mkdirSync(cwd); mkdirSync(home);
    // The child executable itself is allowed: refusal must come from process-fork,
    // including posix_spawn(SETSID), rather than an executable or file deny rule.
    const script = `const cp=require('child_process');const outcomes=[];for(const detached of [false,true]){try{const c=cp.spawn(process.execPath,['-e','process.exit(0)'],{detached,stdio:'ignore'});c.on('error',e=>{outcomes.push(e.code);if(outcomes.length===2)console.log(JSON.stringify(outcomes))})}catch(e){outcomes.push(e.code)}}if(outcomes.length===2)console.log(JSON.stringify(outcomes))`;
    try {
      const launch = buildSandboxLaunch({ executable: process.execPath, args: ['-e', script], cwd, home, readRoots: [dirname(dirname(process.execPath))], writeRoots: [home], network: 'none' });
      const child = spawn(launch.command, launch.args, { cwd, env: minimalChildEnvironment(home), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = ''; child.stdout.on('data', (bytes) => { stdout += String(bytes); }); child.stderr.on('data', (bytes) => { stderr += String(bytes); });
      const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(JSON.parse(stdout)).toEqual(['EPERM', 'EPERM']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(sandboxPlatform() !== 'macos-seatbelt')('untrusted commands cannot signal a process outside their sandbox', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-signal-'));
    const cwd = join(root, 'workspace'); const home = join(root, 'home');
    mkdirSync(cwd); mkdirSync(home);
    // A disposable fixture process, never a server or a user-owned process.
    const victim = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    const victimExit = new Promise<void>((resolve) => victim.once('exit', () => resolve()));
    const script = `try{process.kill(${victim.pid},'SIGTERM');console.log('sent')}catch(e){console.log(e.code)}`;
    try {
      const launch = buildSandboxLaunch({ executable: process.execPath, args: ['-e', script], cwd, home, readRoots: [dirname(dirname(process.execPath))], writeRoots: [home], network: 'none' });
      const child = spawn(launch.command, launch.args, { cwd, env: minimalChildEnvironment(home), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = ''; child.stdout.on('data', (bytes) => { stdout += String(bytes); }); child.stderr.on('data', (bytes) => { stderr += String(bytes); });
      const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
      expect({ code, stderr, stdout: stdout.trim() }).toEqual({ code: 0, stderr: '', stdout: 'EPERM' });
      expect(victim.exitCode).toBe(null); expect(victim.signalCode).toBe(null);
      expect(() => process.kill(victim.pid!, 0)).not.toThrow();
    } finally { victim.kill('SIGKILL'); await victimExit; rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(sandboxPlatform() !== 'macos-seatbelt')('denies peer process information, task ports and private Mach service lookup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-mach-'));
    const executable = join(root, 'probe'); const home = join(root, 'home'); mkdirSync(home);
    const source = fileURLToPath(new URL('./fixtures/sandbox-process-probe.c', import.meta.url));
    const compiled = spawnSync('/usr/bin/clang', ['-Wno-deprecated-declarations', source, '-o', executable], { encoding: 'utf8', timeout: 30_000 });
    expect(compiled.error, 'Clang could not compile the isolation test fixture').toBeUndefined();
    expect({ code: compiled.status, signal: compiled.signal, stderr: compiled.stderr })
      .toEqual({ code: 0, signal: null, stderr: '' });
    const service = `com.starmate.synthetic.${process.pid}.${Date.now()}`;
    const victim = spawn(executable, ['serve', service], { env: minimalChildEnvironment(home), stdio: ['ignore', 'pipe', 'ignore'] });
    const victimExit = new Promise<void>((resolve) => victim.once('exit', () => resolve()));
    try {
      const ready = await new Promise<string>((resolve) => { let output = ''; victim.stdout.on('data', (bytes) => { output += String(bytes); if (output.includes('\n')) resolve(output); }); });
      expect(JSON.parse(ready).registered).toBe(0);
      const args = ['probe', String(victim.pid), service];
      const baseline = spawnSync(executable, args, { env: minimalChildEnvironment(home), encoding: 'utf8', timeout: 5000 });
      expect(baseline.status).toBe(0);
      const allowed = JSON.parse(baseline.stdout) as { infoBytes: number; taskStatus: number; selfControlStatus: number; lookupStatus: number };
      expect(allowed.infoBytes).toBeGreaterThan(0);
      expect(allowed.taskStatus).toBe(0);
      expect(allowed.selfControlStatus).toBe(0);
      expect(allowed.lookupStatus).toBe(0);
      const launch = buildSandboxLaunch({ executable, args, cwd: root, home, readRoots: [], writeRoots: [home], network: 'none' });
      const denied = spawnSync(launch.command, launch.args, { env: minimalChildEnvironment(home), encoding: 'utf8', timeout: 5000 });
      expect({ code: denied.status, stderr: denied.stderr }).toEqual({ code: 0, stderr: '' });
      const actual = JSON.parse(denied.stdout) as { infoBytes: number; infoErrno: number; taskStatus: number; selfControlStatus: number; lookupStatus: number };
      expect(actual.infoBytes).toBe(0);
      expect(actual.infoErrno).toBe(1);
      expect(actual.taskStatus).not.toBe(0);
      expect(actual.selfControlStatus).not.toBe(0);
      expect(actual.lookupStatus).not.toBe(0);
      // Reproduce the CI failure's missing category enforcement on every supported host:
      // the direct trap filter must independently deny both APIs, even without mach-task*.
      const directPolicy = launch.policy.replace('(deny mach-task*)\n', '');
      expect(directPolicy).not.toBe(launch.policy);
      const direct = spawnSync(launch.command, ['-p', directPolicy, executable, ...args], { env: minimalChildEnvironment(home), encoding: 'utf8', timeout: 5000 });
      expect({ code: direct.status, stderr: direct.stderr }).toEqual({ code: 0, stderr: '' });
      const directResult = JSON.parse(direct.stdout) as { taskStatus: number; selfControlStatus: number };
      expect(directResult.taskStatus).not.toBe(0);
      expect(directResult.selfControlStatus).not.toBe(0);
    } finally { victim.kill('SIGKILL'); await victimExit; rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === 'win32')('cleans the trusted SDK process group even after its leader has exited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rd-sdk-group-'));
    const marker = join(root, 'late.txt');
    const descendant = `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'late'),400);setTimeout(()=>process.exit(0),650)`;
    const leader = spawn(process.execPath, ['-e', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'}).unref()`], { detached: true, stdio: 'ignore' });
    const transport = new JsonRpcLineTransport(new PassThrough(), new PassThrough());
    try {
      await once(leader, 'exit');
      await closeChild(leader, transport);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(existsSync(marker)).toBe(false);
    } finally {
      try { if (leader.pid) process.kill(-leader.pid, 'SIGKILL'); } catch { /* already empty */ }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
