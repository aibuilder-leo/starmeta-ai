import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { executeProjectCommand } from '../src/commands';
import { ensureSeedRepo } from '../src/workspace';
import { gitOk } from '../src/git';
import { verifyCandidate } from '../src/verify';

function command(id: string, text: string, extra: Partial<ProjectCommand> = {}): ProjectCommand {
  return { id, command: text, kind: 'test', cwd: '.', timeoutMs: 3000, required: true, resultFormat: 'exit_code', ...extra };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-verification-'));
  const home = join(dir, 'home'); mkdirSync(home);
  const repo = ensureSeedRepo(join(dir, 'repo'));
  return { dir, home, repo, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('independent verification and controlled commands', () => {
  it('verifies submitted SHA even after HEAD advances, prepares once, and leaves unrelated acceptance unverified', async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/change.txt'), 'candidate');
      gitOk(f.repo.path, ['add', '.'], f.home); gitOk(f.repo.path, ['commit', '-m', 'candidate'], f.home);
      const candidate = gitOk(f.repo.path, ['rev-parse', 'HEAD'], f.home);
      writeFileSync(join(f.repo.path, 'src/FAIL'), 'later-head');
      gitOk(f.repo.path, ['add', '.'], f.home); gitOk(f.repo.path, ['commit', '-m', 'unverified head'], f.home);
      const result = await verifyCandidate({ repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha, claimedSha: candidate,
        allowedPaths: ['src/**'], acceptance: ['prepared data available', 'business behavior'], testCommands: [],
        acceptanceChecks: [{ text: 'prepared data available', commandIds: ['test'], required: true }],
        commands: [command('prepare', "node -e \"require('fs').writeFileSync('generated.txt','ready')\"", { kind: 'prepare' }),
          command('test', "node -e \"const f=require('fs');process.exit(f.existsSync('src/FAIL')||!f.existsSync('generated.txt')?1:0)\"")] });
      expect(result.commitSha).toBe(candidate);
      expect(result.passed).toBe(true);
      expect(result.tests.map((t) => t.status)).toEqual(['pass', 'pass']);
      expect(result.checks.map((t) => t.result)).toEqual(['pass', 'unverified', 'pass']);
      expect(gitOk(f.repo.path, ['status', '--porcelain'], f.home)).toBe('');
    } finally { f.cleanup(); }
  });
  it.runIf(process.platform === 'darwin')('keeps large tracked trees immutable while allowing independent build output', async () => {
    const f = fixture();
    try {
      for (let i = 0; i < 1800; i++) writeFileSync(join(f.repo.path, 'src', `tracked-fixture-${i}.txt`), 'value');
      gitOk(f.repo.path, ['add', '.'], f.home); gitOk(f.repo.path, ['commit', '-m', 'large candidate'], f.home);
      const check = `node -e 'const f=require("fs"),p="src/tracked-fixture-0.txt"; f.writeFileSync("generated.txt",f.readFileSync(p)); try{f.writeFileSync(p,"changed");process.exit(1)}catch{} try{f.renameSync("src","moved");process.exit(2)}catch{}'`;
      const result = await verifyCandidate({ repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha,
        allowedPaths: ['src/**'], acceptance: [], testCommands: [], commands: [command('test', check)] });
      expect(result.tests[0]?.status).toBe('pass');
      expect(result.passed).toBe(true);
    } finally { f.cleanup(); }
  }, 30000);
  it('preparation failure prevents test execution and unknown formats cannot pass', async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/change.txt'), 'candidate');
      gitOk(f.repo.path, ['add', '.'], f.home); gitOk(f.repo.path, ['commit', '-m', 'candidate'], f.home);
      const result = await verifyCandidate({ repoPath: f.repo.path, worktree: f.repo.path, home: f.home, baseSha: f.repo.sha,
        allowedPaths: ['src/**'], acceptance: [], testCommands: [], commands: [command('prepare', 'exit 1', { kind: 'prepare' }), command('test', 'exit 0')] });
      expect(result.passed).toBe(false); expect(result.tests[1]?.notRun).toBe(1);
      expect((await executeProjectCommand(command('unknown', 'exit 0', { resultFormat: 'junit' }), { cwd: f.repo.path, home: f.home })).status).toBe('unknown');
    } finally { f.cleanup(); }
  });
  it('cancels a process group promptly and distinguishes timeout from success', async () => {
    const f = fixture();
    try {
      const controller = new AbortController();
      const pending = executeProjectCommand(command('slow', 'sleep 30'), { cwd: f.repo.path, home: f.home, signal: controller.signal });
      setTimeout(() => controller.abort(), 80);
      const result = await pending;
      expect(result.status).toBe('cancelled'); expect(result.durationMs).toBeLessThan(2000);
      const timed = await executeProjectCommand(command('timeout', 'sleep 30', { timeoutMs: 80 }), { cwd: f.repo.path, home: f.home });
      expect(timed.status).toBe('timeout');
    } finally { f.cleanup(); }
  });
  it('denies host files and Git metadata and does not inherit ambient secrets', async () => {
    const f = fixture();
    const prior = process.env.RD_SYNTHETIC_SECRET;
    process.env.RD_SYNTHETIC_SECRET = 'synthetic-only';
    try {
      const outside = join(f.dir, 'outside.txt'); writeFileSync(outside, 'synthetic');
      const result = await executeProjectCommand(command('boundary', `node -e 'const f=require("fs");for(const p of [${JSON.stringify(outside)},".git/config"]){try{f.readFileSync(p);process.exit(3)}catch{}}if(process.env.RD_SYNTHETIC_SECRET)process.exit(4)'`), { cwd: f.repo.path, home: f.home });
      expect(result.status).toBe('pass');
    } finally { if (prior === undefined) delete process.env.RD_SYNTHETIC_SECRET; else process.env.RD_SYNTHETIC_SECRET = prior; f.cleanup(); }
  });
});
