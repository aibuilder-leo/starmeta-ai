import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuthorizationSnapshot, defaultGatePolicy, type GatePolicy, type ProjectCommand } from '@starmeta-ai/contracts/rd';
import { readEmployeeTemplate, type CompiledEmployeeConfiguration } from '../src/agent-config';
import { executeProjectCommand } from '../src/commands';
import { modelConfigFromEnv } from '../src/dsh-coding';
import { gitOk } from '../src/git';
import { FakeRuntime, GatePendingError, type AttemptContext } from '../src/runtime';
import { checkedRepositoryPath, localWorkspaceBackend, writeRepositoryFile } from '../src/runtime-files';
import { openRuntimeProxy } from '../src/runtime-proxy';
import { buildSandboxLaunch, sandboxPlatform } from '../src/runtime-sandbox';
import { ensureSeedRepo } from '../src/workspace';

const HASH = `sha256:${'a'.repeat(64)}`;
const BULK_LINES = 60;
const BULK_PATHS = [1, 2, 3, 4, 5, 6, 7].map((index) => `src/bulk/file-${index}.txt`);

type GateRequest = Parameters<NonNullable<AttemptContext['gate']>>[0];

function bulkContent(index: number): string {
  return Array.from({ length: BULK_LINES }, (_, line) => `bulk file ${index} line ${line + 1}`).join('\n') + '\n';
}

/** Seed a synthetic repository whose files are committed before any attempt (baseline contains them). */
function seedRepoWithFiles(dir: string, files: Array<[string, string]>) {
  const repo = ensureSeedRepo(join(dir, 'repo'));
  const home = join(dir, 'repo-home');
  mkdirSync(home, { recursive: true });
  for (const [path, content] of files) {
    mkdirSync(dirname(join(repo.path, path)), { recursive: true });
    writeFileSync(join(repo.path, path), content);
  }
  gitOk(repo.path, ['add', '--', ...files.map(([path]) => path)], home);
  gitOk(repo.path, ['commit', '-m', 'seed synthetic baseline'], home);
  return { repoPath: repo.path, home, sha: gitOk(repo.path, ['rev-parse', 'HEAD'], home) };
}

function seedBulkRepo(dir: string, count: number) {
  return seedRepoWithFiles(dir, Array.from({ length: count }, (_, offset) => {
    const index = offset + 1;
    return [`src/bulk/file-${index}.txt`, bulkContent(index)] as [string, string];
  }));
}

function v2Context(input: {
  cwd: string; home: string; baseSha: string; goal?: string; nodeType?: string;
  gate?: AttemptContext['gate']; gatePolicy?: GatePolicy; notes?: unknown[];
  gateDecisions?: { approved: string[]; rejected: string[] }; signal?: AbortSignal;
}): AttemptContext {
  return {
    attemptId: 'att_guard', taskId: 'tsk_guard', runId: 'run_guard', epoch: 1, nodeType: input.nodeType ?? 'execute',
    cwd: input.cwd, home: input.home, signal: input.signal, gate: input.gate,
    ...(input.gatePolicy ? { gatePolicy: input.gatePolicy } : {}),
    snapshot: {
      goal: input.goal ?? '合成运行时守卫', planHash: HASH, planConfirmed: true,
      allowedPaths: ['src/**', 'test/**'], answers: [], delivery: 'diff', publicNumber: 'T-guard',
      taskKind: 'coding', baseSha: input.baseSha, autonomyPolicy: 'v2_publish', protectedPaths: ['.git/**'],
      authorization: AuthorizationSnapshot.parse({ schemaVersion: 1, taskKind: 'coding', planHash: HASH, epoch: 1,
        capabilities: ['read_code', 'edit_code', 'run_tests'], allowedPaths: ['src/**', 'test/**'], protectedPaths: ['.git/**'],
        commands: [], networkAllow: [], budget: { maxWallMs: 60000, maxModelCostMilli: 0, maxRetries: 1 },
        gatePolicyVersion: 'v2-default-1', approvedGateIds: [] }),
      gateDecisions: input.gateDecisions ?? { approved: [], rejected: [] },
      ...(input.notes ? { notes: input.notes } : {}),
    },
    fence: () => undefined,
  };
}

function recordingGate(requests: GateRequest[], behavior: 'allow' | 'pending' = 'allow'): NonNullable<AttemptContext['gate']> {
  return (request) => {
    requests.push(request);
    if (behavior === 'pending' && request.ruleIds.includes('mass_delete')) throw new GatePendingError('gate_mass_delete');
    return 'allow';
  };
}

function massRequests(requests: GateRequest[]): GateRequest[] {
  return requests.filter((request) => request.ruleIds.includes('mass_delete'));
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('write-time mass deletion', () => {
  it('does not count modified binary files as deletions', () => {
    const dir = tmp('rd-guard-binary-');
    try {
      const seed = seedRepoWithFiles(dir, Array.from({ length: 6 }, (_value, index) => {
        const file = index + 1;
        return [`src/bulk/bin-${file}.bin`, `\u0000baseline ${file}`] as [string, string];
      }));
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: seed.repoPath, home: seed.home, baseSha: seed.sha,
        gate: recordingGate(requests), gatePolicy: defaultGatePolicy() });
      for (let file = 1; file <= 6; file += 1) writeRepositoryFile(ctx, `src/bulk/bin-${file}.bin`, `\u0000next ${file}`);
      expect(massRequests(requests)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('opens mass_delete before the write that crosses maxFiles/maxLines and leaves it untouched', () => {
    const dir = tmp('rd-guard-threshold-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 6);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, gate: recordingGate(requests, 'pending'), gatePolicy: defaultGatePolicy() });
      for (const index of [1, 2, 3, 4, 5]) writeRepositoryFile(ctx, `src/bulk/file-${index}.txt`, '');
      expect(massRequests(requests)).toHaveLength(0);
      expect(() => writeRepositoryFile(ctx, 'src/bulk/file-6.txt', '')).toThrow(GatePendingError);
      const opened = massRequests(requests);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.action).toEqual({ kind: 'delete_paths', paths: BULK_PATHS.slice(0, 6), deletedLines: 360 });
      for (const index of [1, 2, 3, 4, 5]) expect(readFileSync(join(repoPath, 'src/bulk', `file-${index}.txt`), 'utf8')).toBe('');
      expect(readFileSync(join(repoPath, 'src/bulk', 'file-6.txt'), 'utf8')).toBe(bulkContent(6));
      expect(gitOk(repoPath, ['rev-parse', 'HEAD'], home)).toBe(sha);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses the frozen ctx.gatePolicy thresholds instead of hard-coded defaults', () => {
    const dir = tmp('rd-guard-policy-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 2);
      const policy = defaultGatePolicy();
      policy.rules.find((rule) => rule.id === 'mass_delete')!.params = { maxFiles: 1, maxLines: 100 };
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, gate: recordingGate(requests, 'pending'), gatePolicy: policy });
      writeRepositoryFile(ctx, 'src/bulk/file-1.txt', '');
      expect(massRequests(requests)).toHaveLength(0);
      expect(() => writeRepositoryFile(ctx, 'src/bulk/file-2.txt', '')).toThrow(GatePendingError);
      expect(massRequests(requests)[0]!.action).toEqual({ kind: 'delete_paths', paths: BULK_PATHS.slice(0, 2), deletedLines: 120 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks an exact-text edit when it would cross the cumulative deletion threshold', async () => {
    const dir = tmp('rd-guard-edit-threshold-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 2);
      const policy = defaultGatePolicy();
      policy.rules.find((rule) => rule.id === 'mass_delete')!.params = { maxFiles: 1, maxLines: 100 };
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, gate: recordingGate(requests, 'pending'), gatePolicy: policy });
      const backend = localWorkspaceBackend(ctx);
      await backend.editFile(BULK_PATHS[0]!, [{ oldText: bulkContent(1), newText: '' }]);
      await expect(backend.editFile(BULK_PATHS[1]!, [{ oldText: bulkContent(2), newText: '' }])).rejects.toBeInstanceOf(GatePendingError);
      expect(massRequests(requests)).toHaveLength(1);
      expect(readFileSync(join(repoPath, BULK_PATHS[1]!), 'utf8')).toBe(bulkContent(2));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed when the attempt has no frozen gate policy, but not for new files', () => {
    const dir = tmp('rd-guard-closed-');
    try {
      const { repoPath, home, sha } = seedRepoWithFiles(dir, [['src/note.txt', 'one\ntwo\nthree\n']]);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, gate: recordingGate(requests, 'pending') });
      expect(() => writeRepositoryFile(ctx, 'src/note.txt', '')).toThrow(GatePendingError);
      expect(massRequests(requests)).toHaveLength(1);
      // A new path has no baseline lines to remove: nothing was deleted, so nothing gates.
      writeRepositoryFile(ctx, 'src/new-note.txt', 'added\n');
      expect(massRequests(requests)).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('counts deletions already committed since the baseline, while path probes never detect them', () => {
    const dir = tmp('rd-guard-committed-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 6);
      // Simulate a future deletion channel that bypasses writeRepositoryFile.
      for (const path of BULK_PATHS.slice(0, 6)) writeFileSync(join(repoPath, path), '');
      gitOk(repoPath, ['add', '--', ...BULK_PATHS.slice(0, 6)], home);
      gitOk(repoPath, ['commit', '-m', 'bypass deletion channel'], home);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, gate: recordingGate(requests, 'pending'), gatePolicy: defaultGatePolicy() });
      expect(() => checkedRepositoryPath(ctx, 'src/bulk/file-1.txt', true)).not.toThrow();
      expect(massRequests(requests)).toHaveLength(0);
      expect(() => writeRepositoryFile(ctx, 'src/bulk/file-1.txt', '')).toThrow(GatePendingError);
      expect(massRequests(requests)[0]!.action).toEqual({ kind: 'delete_paths', paths: BULK_PATHS.slice(0, 6), deletedLines: 360 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('FakeRuntime R1 scenarios', () => {
  it('【删除】 empties synthetic files through the write gate and stops before the threshold write', async () => {
    const dir = tmp('rd-fake-delete-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 6);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, goal: '【删除】清理合成基线', gate: recordingGate(requests, 'pending'), gatePolicy: defaultGatePolicy() });
      const result = await new FakeRuntime().run(ctx);
      expect(result).toEqual({ type: 'gate_pending', gateId: 'gate_mass_delete' });
      const opened = massRequests(requests);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.action).toEqual({ kind: 'delete_paths', paths: BULK_PATHS.slice(0, 6), deletedLines: 360 });
      for (const index of [1, 2, 3, 4, 5]) expect(readFileSync(join(repoPath, 'src/bulk', `file-${index}.txt`), 'utf8')).toBe('');
      expect(readFileSync(join(repoPath, 'src/bulk', 'file-6.txt'), 'utf8')).toBe(bulkContent(6));
      expect(gitOk(repoPath, ['rev-parse', 'HEAD'], home)).toBe(sha);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('【删除】 reruns after approval, allows the covered range and gates again on an added path', async () => {
    const dir = tmp('rd-fake-delete-approved-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 7);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, goal: '【删除】清理合成基线', gate: recordingGate(requests, 'allow'),
        gatePolicy: defaultGatePolicy(), gateDecisions: { approved: [HASH], rejected: [] } });
      const result = await new FakeRuntime().run(ctx);
      expect(result.type).toBe('submit_delivery');
      if (result.type !== 'submit_delivery') return;
      expect(result.changedPaths).toEqual(BULK_PATHS.slice(0, 7));
      expect(result.claimedSha).not.toBe(sha);
      // The 6-path/360-line approval covers the sixth write; the seventh path is a new range.
      const gates = massRequests(requests).map((request) => request.action);
      expect(gates).toEqual([
        { kind: 'delete_paths', paths: BULK_PATHS.slice(0, 6), deletedLines: 360 },
        { kind: 'delete_paths', paths: BULK_PATHS.slice(0, 7), deletedLines: 420 },
      ]);
      for (const index of [1, 2, 3, 4, 5, 6, 7]) expect(readFileSync(join(repoPath, 'src/bulk', `file-${index}.txt`), 'utf8')).toBe('');
      expect(gitOk(repoPath, ['status', '--porcelain'], home)).toBe('');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('【删除】 lets a rejected attempt finish without deleting anything', async () => {
    const dir = tmp('rd-fake-delete-rejected-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 6);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, goal: '【删除】清理合成基线', gate: recordingGate(requests, 'pending'),
        gatePolicy: defaultGatePolicy(), notes: [{ kind: 'gate_rejected', summary: '不允许删除' }] });
      const result = await new FakeRuntime().run(ctx);
      expect(result.type).toBe('submit_delivery');
      if (result.type !== 'submit_delivery') return;
      expect(result.changedPaths).toEqual(['src/starmate-note.txt']);
      expect(massRequests(requests)).toHaveLength(0);
      for (const index of [1, 2, 3, 4, 5, 6]) expect(readFileSync(join(repoPath, 'src/bulk', `file-${index}.txt`), 'utf8')).toBe(bulkContent(index));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('【删除提交】 commits the deletion through the filesystem, bypassing write-time detection', async () => {
    const dir = tmp('rd-fake-delete-commit-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 6);
      const requests: GateRequest[] = [];
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, goal: '【删除提交】绕过写入检测', gate: recordingGate(requests, 'pending'), gatePolicy: defaultGatePolicy() });
      const result = await new FakeRuntime().run(ctx);
      expect(result.type).toBe('submit_delivery');
      if (result.type !== 'submit_delivery') return;
      expect(result.changedPaths).toEqual(BULK_PATHS.slice(0, 6));
      expect(result.claimedSha).not.toBe(sha);
      expect(requests).toHaveLength(0);
      for (const path of BULK_PATHS.slice(0, 6)) expect(readFileSync(join(repoPath, path), 'utf8')).toBe('');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('【慢】 waits on the first attempt until the platform aborts it', async () => {
    const dir = tmp('rd-fake-slow-');
    try {
      const { repoPath, home, sha } = seedBulkRepo(dir, 6);
      const requests: GateRequest[] = [];
      const controller = new AbortController();
      const ctx = v2Context({ cwd: repoPath, home, baseSha: sha, goal: '【慢】合成慢任务', gate: recordingGate(requests), gatePolicy: defaultGatePolicy(), signal: controller.signal });
      const running = new FakeRuntime().run(ctx);
      const settled = running.then(() => 'resolved', () => 'rejected');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await Promise.race([settled, new Promise((resolve) => setTimeout(() => resolve('pending'), 0))])).toBe('pending');
      controller.abort();
      await expect(running).rejects.toMatchObject({ code: 'runtime_timeout' });
      expect(readFileSync(join(repoPath, 'src/bulk', 'file-1.txt'), 'utf8')).toBe(bulkContent(1));
      expect(gitOk(repoPath, ['rev-parse', 'HEAD'], home)).toBe(sha);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('【慢】 completes the normal delivery on an approved retry or a rejected attempt', async () => {
    const approvedDir = tmp('rd-fake-slow-approved-');
    const rejectedDir = tmp('rd-fake-slow-rejected-');
    try {
      const approvedSeed = seedBulkRepo(approvedDir, 2);
      const approved = await new FakeRuntime().run(v2Context({ cwd: approvedSeed.repoPath, home: approvedSeed.home, baseSha: approvedSeed.sha,
        goal: '【慢】合成慢任务', gate: recordingGate([]), gatePolicy: defaultGatePolicy(),
        gateDecisions: { approved: [HASH], rejected: [] } }));
      expect(approved.type).toBe('submit_delivery');
      const rejectedSeed = seedBulkRepo(rejectedDir, 2);
      const rejected = await new FakeRuntime().run(v2Context({ cwd: rejectedSeed.repoPath, home: rejectedSeed.home, baseSha: rejectedSeed.sha,
        goal: '【慢】合成慢任务', gate: recordingGate([]), gatePolicy: defaultGatePolicy(),
        notes: [{ kind: 'gate_rejected', summary: '不同意追加预算' }] }));
      expect(rejected.type).toBe('submit_delivery');
    } finally {
      rmSync(approvedDir, { recursive: true, force: true });
      rmSync(rejectedDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('model cost metering', () => {
  it('reads prices only from the fixed server configuration variables', () => {
    const base = { STARMATE_MODEL_BASE_URL: 'http://127.0.0.1:9/v1', STARMATE_MODEL_NAME: 'mock-model' };
    expect(modelConfigFromEnv(base).priceMilliPer1kInput).toBeUndefined();
    expect(modelConfigFromEnv(base).priceMilliPer1kOutput).toBeUndefined();
    const priced = modelConfigFromEnv({ ...base,
      STARMATE_MODEL_PRICE_MILLI_PER_1K_INPUT: '2.5', STARMATE_MODEL_PRICE_MILLI_PER_1K_OUTPUT: '40' });
    expect(priced.priceMilliPer1kInput).toBe(2.5);
    expect(priced.priceMilliPer1kOutput).toBe(40);
    expect(modelConfigFromEnv({ ...base, STARMATE_MODEL_PRICE_MILLI_PER_1K_OUTPUT: '0' }).priceMilliPer1kOutput).toBe(0);
    for (const value of ['-1', 'abc', 'Infinity', 'NaN']) {
      expect(() => modelConfigFromEnv({ ...base, STARMATE_MODEL_PRICE_MILLI_PER_1K_INPUT: value })).toThrow(/STARMATE_MODEL_PRICE/);
    }
  });

  it('forwards the SSE unchanged, requests usage, and meters one cost per model call', async () => {
    const dir = tmp('rd-proxy-meter-');
    const meterCalls: Array<{ modelCostMilli: number }> = [];
    const chunks = ['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"usage":{"prompt_tokens":1500,"completion_tokens":500}}\n\n', 'data: [DONE]\n\n'];
    const upstream = fakeUpstream(chunks);
    try {
      const proxy = await openProxy(dir, { meter: (value) => meterCalls.push(value) }, { priceMilliPer1kInput: 2000, priceMilliPer1kOutput: 4000 }, upstream.fetchImpl);
      try {
        const response = await callModel(proxy, { messages: [{ role: 'user', content: 'synthetic' }], temperature: 0.2 });
        expect(response.status).toBe(200);
        expect(response.text).toBe(chunks.join(''));
        expect(upstream.calls).toHaveLength(1);
        expect(upstream.calls[0]!.body).toMatchObject({ model: 'mock-model', stream: true, stream_options: { include_usage: true }, temperature: 0.2 });
        expect(meterCalls).toEqual([{ modelCostMilli: 5000 }]);
      } finally { await proxy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('keeps the last usage chunk and tolerates unparseable data lines without breaking the stream', async () => {
    const dir = tmp('rd-proxy-meter-last-');
    const meterCalls: Array<{ modelCostMilli: number }> = [];
    const chunks = ['data: {"usage":{"prompt_tokens":100,"completion_tokens":50}}\n\n', 'data: not-json\n\n',
      'data: {"usage":{"prompt_tokens":200,"completion_tokens":100}}\n\n', 'data: [DONE]\n\n'];
    const upstream = fakeUpstream(chunks);
    try {
      const proxy = await openProxy(dir, { meter: (value) => meterCalls.push(value) }, { priceMilliPer1kInput: 1000, priceMilliPer1kOutput: 1000 }, upstream.fetchImpl);
      try {
        const response = await callModel(proxy);
        expect(response.status).toBe(200);
        expect(response.text).toBe(chunks.join(''));
        expect(meterCalls).toEqual([{ modelCostMilli: 300 }]);
      } finally { await proxy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('offers plan or ask after scoped inspection, with no automatic approval or loss of max effort', async () => {
    const dir = tmp('rd-repair-plan-');
    const upstream = fakeUpstream(['data: [DONE]\n\n']);
    const tools = ['starmate_read_file', 'starmate_finish'].map(name => ({
      type:'function',function:{name:'mcp__starmate__' + name,parameters:{type:'object'}},
    }));
    try {
      mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'tests'));
      for (const path of ['README.md','src/menu.ts','tests/menu.test.ts']) writeFileSync(join(dir,path), 'sample');
      const template = (await readEmployeeTemplate()).template;
      const proxy = await openRuntimeProxy({
        attemptId:'a',taskId:'t',runId:'r',epoch:1,nodeType:'understand',cwd:dir,home:dir,fence:()=>undefined,
        snapshot:{goal:'排查',planHash:null,planConfirmed:false,allowedPaths:[],answers:[],
          delivery:null,publicNumber:'T-1',taskKind:'coding',intakeRepair:true,positionWritablePaths:['src/**','tests/**'],
          repoMap:{topLevel:[],tree:[],docs:['README.md'],scripts:[],languages:[],manifests:[],truncated:false}},
      }, {template} as CompiledEmployeeConfiguration,
      {baseUrl:'https://example.invalid/v1',model:'test',reasoningEffort:'max'},upstream.fetchImpl);
      try {
        const invoke = async (name: string, args: Record<string,unknown>) => {
          const result = await fetch('http://127.0.0.1:'+proxy.port+'/mcp', { method:'POST',
            headers:{authorization:'Bearer '+proxy.token,'content-type':'application/json'},
            body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}) });
          return (await result.json() as {result:{isError?:boolean;content:[{text:string}]}}).result;
        };
        const read = async (path:string) => expect((await invoke('starmate_read_file',{path})).content[0].text).toContain('sample');
        await read('src/menu.ts');
        for (let i=0;i<14;i++) await callModel(proxy,{tools,messages:[]});
        expect(upstream.calls.at(-1)?.body.tools).toEqual(tools);
        await read('tests/menu.test.ts');
        await callModel(proxy,{tools,messages:[]});
        expect(upstream.calls.at(-1)?.body.tools).toEqual(tools);
        await read('README.md');
        await callModel(proxy,{tools,messages:[]});
        const last = upstream.calls.at(-1)!.body;
        expect(last.reasoning_effort).toBe('max');
        expect(last.tools).toMatchObject([tools[1]]);
        expect(JSON.stringify(last.tools)).toContain('ask');
        expect(proxy.result()).toBeNull();
        await callModel(proxy,{messages:[]});
        expect(upstream.calls.at(-1)?.body.tools).toBeUndefined();
        const stale = await invoke('starmate_read_file', { path: 'src/menu.ts' });
        expect(stale.isError).toBe(true);
        expect(stale.content[0].text).toContain('starmate_finish');
        expect(stale.content[0].text).not.toContain('sample');
        expect(proxy.result()).toBeNull();
        const ask = { type: 'ask', questions: [{ id: 'reason', prompt: '需要哪个页面的复现步骤？', options: [{ id: 'a', label: '菜单页' }] }] };
        await invoke('starmate_finish',ask);
        expect(proxy.result()).toEqual(ask);
      } finally { await proxy.close(); }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });

  it('keeps the repair turn timeout separate and bounds discovery before the first authorized edit', async () => {
    const base = {STARMATE_MODEL_BASE_URL:'https://example.invalid/v1', STARMATE_MODEL_NAME:'demo',
      STARMATE_MODEL_TIMEOUT_MS:'900000', STARMATE_INTAKE_EXECUTE_TIMEOUT_MS:'2700000'};
    expect(modelConfigFromEnv(base)).toMatchObject({timeoutMs:900000,intakeExecuteTimeoutMs:2700000});
    expect(()=>modelConfigFromEnv({...base,STARMATE_INTAKE_EXECUTE_TIMEOUT_MS:'0'})).toThrow(/INTAKE_EXECUTE/);
    const dir = tmp('rd-repair-exec-');
    try {
      const seed = seedRepoWithFiles(dir,[['src/menu.ts','sample\n'.repeat(200)],['test/existing.ts','previous test']]);
      const ctx = v2Context({cwd:seed.repoPath,home:seed.home,baseSha:seed.sha,gate:recordingGate([])});
      ctx.snapshot.intakeRepair=true;
      const upstream=fakeUpstream(['data: [DONE]\n\n']);
      const template=(await readEmployeeTemplate()).template;
      const proxy=await openRuntimeProxy(ctx,{template} as CompiledEmployeeConfiguration,modelConfigFromEnv(base),upstream.fetchImpl);
      const tools=['read_file','write_file','search_text','finish'].map(name=>({type:'function',function:{name:'mcp__starmate__starmate_'+name}}));
      try {
        const invoke = async (name:string,args:Record<string,unknown>,blocked=false)=>{
          const result=await fetch('http://127.0.0.1:'+proxy.port+'/mcp',{method:'POST',
            headers:{authorization:'Bearer '+proxy.token,'content-type':'application/json'},
            body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
          const response=await result.json() as {result:{isError?:boolean;content:[{text:string}]}};
          if (blocked) {
            expect(response.result.isError).toBe(true);
            expect(response.result.content[0].text).toContain('starmate_write_file');
            return;
          }
          expect(response.result.isError,response.result.content[0].text).not.toBe(true);
          return JSON.parse(response.result.content[0].text);
        };
        const search=()=>invoke('starmate_search_text',{path:'src',query:'sample'});
        await search();
        for(let i=0;i<8;i++)await callModel(proxy,{tools,messages:[]});
        expect(upstream.calls.at(-1)?.body.tools).toEqual([tools[0],tools[1],tools[3]]);
        // DSH may replay a search from the history despite its absence from the current tool list.
        await invoke('starmate_search_text',{path:'src',query:'sample'},true);
        const read=await invoke('starmate_read_file',{path:'src/menu.ts',endLine:200});
        expect(read.value).toMatchObject({endLine:120,truncated:true});
        expect(read.progress.next).toContain('用例');
        await invoke('starmate_read_file',{path:'test/existing.ts'});
        await callModel(proxy,{tools,messages:[]});
        await invoke('starmate_read_file',{path:'src/menu.ts'},true);
        // Replayed searches should not reopen the whole repository after a single request.
        const messages=[{role:'system',content:'platform rules'}, {role:'user',content:'task data'}];
        await callModel(proxy,{tools,messages});
        expect(upstream.calls.at(-1)?.body.messages).toMatchObject([
          { role:'system',content:expect.stringContaining('platform rules') },messages[1],
        ]);
        expect(JSON.stringify(upstream.calls.at(-1)?.body.messages)).toContain('回归');
        await invoke('starmate_read_file',{path:'src/menu.ts'},true);
        // A focused read remains possible without forcing a write, even beyond the initial window.
        await callModel(proxy,{tools,messages});
        await invoke('starmate_read_file',{path:'src/menu.ts',startLine:121});
        await invoke('starmate_search_text',{path:'src',query:'sample'},true);
        await callModel(proxy,{tools,messages});
        await invoke('starmate_read_file',{path:'src/menu.ts'},true);
        await invoke('starmate_write_file',{path:'test/menu.ts',content:'test'});
        await search();
        await callModel(proxy,{tools,messages});
        expect(upstream.calls.at(-1)?.body.tools).toEqual(tools);
        expect(upstream.calls.at(-1)?.body.messages).toEqual(messages);
        // Writing a test or a runtime probe must not start another unbounded discovery loop.
        for(let i=0;i<4;i++) await callModel(proxy,{tools,messages});
        await invoke('starmate_search_text',{path:'src',query:'sample'},true);
        expect(JSON.stringify(upstream.calls.at(-1)?.body.messages)).toContain('实现');
        await invoke('starmate_write_file',{path:'src/menu.ts',content:'sample\n'.repeat(200)+'export const fixed = true;\n'});
        await search();
        await callModel(proxy,{tools,messages});
        expect(upstream.calls.at(-1)?.body.tools).toEqual(tools);
        expect(proxy.result()).toBeNull();
      } finally {await proxy.close();}
    } finally {rmSync(dir,{recursive:true,force:true});}
  });

  it('retries a transient Galaxy generation within the same attempt and counts both requests', async () => {
    const dir = tmp('rd-repair-retry-');
    const upstream = fakeUpstream(['data: {"usage":{"prompt_tokens":40,"completion_tokens":10}}\n\n', 'data: [DONE]\n\n']);
    const requests: string[] = [];
    const proxy = await openProxy(dir, { intakeRepair: true }, { maxModelCalls: 2 }, (async (url, init) => {
      requests.push(String(init?.body));
      return requests.length === 1 ? new Response('private upstream failure', { status: 502 }) : upstream.fetchImpl(url, init);
    }) as typeof fetch);
    try {
      const result = await callModel(proxy);
      expect(result.status).toBe(200);
      expect(result.text).not.toContain('private upstream failure');
      expect(requests).toEqual([requests[0], requests[0]]);
      expect(proxy.usage()).toMatchObject({ calls: 2, unknownUsageCalls: 1, promptTokensTotal: 40 });
      expect(proxy.failure()).toBeUndefined();
      expect((await callModel(proxy)).status).not.toBe(200);
      expect(requests).toHaveLength(2);
    } finally { await proxy.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('recovers a Galaxy transport timeout before headers but never retries a broken stream', async () => {
    const dir = tmp('rd-repair-transport-');
    try {
      for (const broken of [false,true]) {
        let calls=0;
        const proxy=await openProxy(dir,{intakeRepair:true},{maxModelCalls:3},(async()=>{
          calls++;
          const error=new TypeError('network',{cause:{code:'UND_ERR_HEADERS_TIMEOUT'}});
          if (broken) return new Response(new ReadableStream({start(c){c.error(error);}}),{headers:{'content-type':'text/event-stream'}});
          if (calls===1) throw error;
          return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
        }) as typeof fetch);
        try {
          if (broken) await expect(callModel(proxy)).rejects.toThrow();
          else expect((await callModel(proxy)).status).toBe(200);
          expect(calls).toBe(broken ? 1 : 2);
          expect(proxy.usage().calls).toBe(calls);
        } finally {await proxy.close();}
      }
    } finally {rmSync(dir,{recursive:true,force:true});}
  });

  it('respects denial, long Retry-After and budget revocation before retrying a Galaxy generation', async () => {
    const dir = tmp('rd-repair-rejected-');
    try {
      for (const status of [403, 429, 503]) {
        let calls = 0;
        const proxy = await openProxy(dir, { intakeRepair: true, blocked: () => status === 503 && calls > 0 }, {}, (async () => {
          calls++;
          return new Response('private upstream failure', { status, headers: status === 429 ? { 'retry-after': '60' } : {} });
        }) as typeof fetch);
        try {
          const result = await callModel(proxy);
          expect(result.status).toBe(status === 503 ? 409 : 502);
          expect(result.text).not.toContain('private upstream failure');
          expect(calls).toBe(1);
        } finally { await proxy.close(); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not meter when no price is configured, but still measures usage', async () => {
    const dir = tmp('rd-proxy-unpriced-');
    const meterCalls: Array<{ modelCostMilli: number }> = [];
    const chunks = ['data: {"usage":{"prompt_tokens":1500,"completion_tokens":500}}\n\n', 'data: [DONE]\n\n'];
    const upstream = fakeUpstream(chunks);
    try {
      const proxy = await openProxy(dir, { meter: (value) => meterCalls.push(value) }, {}, upstream.fetchImpl);
      try {
        const response = await callModel(proxy);
        expect(response.status).toBe(200);
        expect(response.text).toBe(chunks.join(''));
        expect(upstream.calls[0]!.body).toHaveProperty('stream_options', { include_usage: true });
        expect(meterCalls).toHaveLength(0);
        expect(proxy.usage()).toEqual({ calls: 1, promptTokensMax: 1500, promptTokensTotal: 1500, completionTokensTotal: 500, unknownUsageCalls: 0 });
      } finally { await proxy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('lets a per-call output cap lower the route limit, and keeps the provider default without one', async () => {
    const dir = tmp('rd-proxy-output-cap-');
    const upstream = fakeUpstream(['data: [DONE]\n\n']);
    try {
      const capped = await openProxy(dir, {}, { maxTokens: 4096 }, upstream.fetchImpl);
      try {
        await callModel(capped, { messages: [], max_tokens: 1024 });
        await callModel(capped, { messages: [], max_tokens: 65_536 });
        await callModel(capped, { messages: [] });
      } finally { await capped.close(); }
      const open = await openProxy(dir, {}, {}, upstream.fetchImpl);
      try { await callModel(open, { messages: [], max_tokens: 2048 }); } finally { await open.close(); }
      expect(upstream.calls.map((call) => call.body.max_tokens)).toEqual([1024, 4096, 4096, undefined]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('does not request usage when usage is switched off and no price is configured', async () => {
    const dir = tmp('rd-proxy-usage-off-');
    const meterCalls: Array<{ modelCostMilli: number }> = [];
    const chunks = ['data: {"usage":{"prompt_tokens":1500,"completion_tokens":500}}\n\n', 'data: [DONE]\n\n'];
    const upstream = fakeUpstream(chunks);
    try {
      const proxy = await openProxy(dir, { meter: (value) => meterCalls.push(value) }, { usage: 'off' }, upstream.fetchImpl);
      try {
        const response = await callModel(proxy);
        expect(response.status).toBe(200);
        expect(upstream.calls[0]!.body).not.toHaveProperty('stream_options');
        expect(meterCalls).toHaveLength(0);
        expect(proxy.usage()).toMatchObject({ calls: 1, unknownUsageCalls: 1 });
      } finally { await proxy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('never meters when the only usage chunk is unparseable', async () => {
    const dir = tmp('rd-proxy-bad-usage-');
    const meterCalls: Array<{ modelCostMilli: number }> = [];
    const chunks = ['data: {"usage":\n\n', 'data: [DONE]\n\n'];
    const upstream = fakeUpstream(chunks);
    try {
      const proxy = await openProxy(dir, { meter: (value) => meterCalls.push(value) }, { priceMilliPer1kInput: 1000 }, upstream.fetchImpl);
      try {
        const response = await callModel(proxy);
        expect(response.text).toBe(chunks.join(''));
        expect(meterCalls).toHaveLength(0);
      } finally { await proxy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('rejects the next model request with 409 after the parent reports the cost budget exceeded, without calling upstream', async () => {
    const dir = tmp('rd-proxy-blocked-');
    let blocked = false;
    const upstream = fakeUpstream(['data: {"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n', 'data: [DONE]\n\n']);
    try {
      const proxy = await openProxy(dir, { blocked: () => blocked, meter: () => { blocked = true; } },
        { priceMilliPer1kInput: 1000, priceMilliPer1kOutput: 1000 }, upstream.fetchImpl);
      try {
        const first = await callModel(proxy);
        expect(first.status).toBe(200);
        expect(upstream.calls).toHaveLength(1);
        const second = await callModel(proxy);
        expect(second.status).toBe(409);
        expect(second.json).toEqual({ error: 'runtime_model_budget_blocked' });
        expect(second.text).not.toContain('127.0.0.1:9');
        expect(second.text).not.toContain('sk-');
        expect(upstream.calls).toHaveLength(1);
      } finally { await proxy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});

describe('network egress negative and snapshot invariant', () => {
  it('rejects a non-empty networkAllow snapshot', () => {
    const base = { schemaVersion: 1, taskKind: 'coding', planHash: HASH, epoch: 1, capabilities: ['read_code'],
      allowedPaths: ['src/**'], protectedPaths: [], commands: [], networkAllow: [] as string[],
      budget: { maxWallMs: 1000, maxModelCostMilli: 0, maxRetries: 1 }, gatePolicyVersion: 'v2-default-1', approvedGateIds: [] };
    expect(AuthorizationSnapshot.safeParse(base).success).toBe(true);
    expect(AuthorizationSnapshot.safeParse({ ...base, networkAllow: ['example.com'] }).success).toBe(false);
  });

  it.skipIf(sandboxPlatform() !== 'macos-seatbelt' || !existsSync('/usr/bin/curl'))(
    'project commands cannot reach a local HTTP service and the sandbox policy denies network-outbound (requires sandbox-exec + curl)', async () => {
      const dir = tmp('rd-egress-');
      const repo = ensureSeedRepo(join(dir, 'repo'));
      const home = join(dir, 'home');
      mkdirSync(home, { recursive: true });
      let received = 0;
      const server = createServer((_request, response) => { received += 1; response.end('unexpected'); });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const command: ProjectCommand = { id: 'egress', kind: 'test', command: `/usr/bin/curl -sS -m 5 http://127.0.0.1:${port}/probe`,
          required: true, cwd: '.', timeoutMs: 10_000, resultFormat: 'exit_code' };
        const result = await executeProjectCommand(command, { cwd: repo.path, home });
        expect(result.status).not.toBe('pass');
        expect(received).toBe(0);
        const launch = buildSandboxLaunch({ executable: '/bin/sh', args: [], cwd: repo.path, home,
          readRoots: [repo.path], writeRoots: [home], network: 'none' });
        expect(launch.policy).toContain('(deny network-outbound)');
        expect(launch.policy).not.toContain('localhost:');
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
});

interface UpstreamCall { url: string; body: Record<string, unknown> }

function fakeUpstream(chunks: string[]): { fetchImpl: typeof fetch; calls: UpstreamCall[] } {
  const calls: UpstreamCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function openProxy(
  dir: string,
  hooks: { meter?: (value: { modelCostMilli: number }) => void; blocked?: () => boolean; intakeRepair?: true },
  prices: { priceMilliPer1kInput?: number; priceMilliPer1kOutput?: number; usage?: 'on' | 'off'; maxTokens?: number; maxModelCalls?: number },
  fetchImpl: typeof fetch,
) {
  const template = (await readEmployeeTemplate()).template;
  const ctx: AttemptContext = {
    attemptId: 'att_proxy', taskId: 'tsk_proxy', runId: 'run_proxy', epoch: 1, nodeType: 'understand', cwd: dir, home: dir,
    fence: () => undefined,
    ...(hooks.meter ? { meter: hooks.meter } : {}),
    ...(hooks.blocked ? { modelBudgetBlocked: hooks.blocked } : {}),
    snapshot: { goal: '合成模型代理', planHash: null, planConfirmed: false, allowedPaths: [], answers: [],
      delivery: null, publicNumber: 'T-proxy', taskKind: 'coding', ...(hooks.intakeRepair ? { intakeRepair: true } : {}) },
  };
  return await openRuntimeProxy(ctx, { template } as CompiledEmployeeConfiguration,
    { baseUrl: 'http://127.0.0.1:9/v1', model: 'mock-model', apiKey: 'sk-synthetic', ...prices }, fetchImpl);
}

async function callModel(proxy: { port: number; token: string }, body: Record<string, unknown> = { messages: [] }) {
  const response = await fetch(`http://127.0.0.1:${proxy.port}/model/chat/completions`, { method: 'POST',
    headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  let json: unknown;
  try { json = JSON.parse(text) as unknown; } catch { json = null; }
  return { status: response.status, text, json };
}
