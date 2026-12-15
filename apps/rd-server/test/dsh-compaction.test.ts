import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeBinding } from '@starmeta-ai/contracts/rd';
import { compileEmployeeConfiguration } from '../src/agent-config';
import { buildTaskContract, compactionSettings, DshCodingRuntime, modelConfigFromEnv, type DshModelConfig } from '../src/dsh-coding';
import { isContextOverflowText } from '../src/runtime-proxy';
import type { AttemptContext, ContextCompaction, ModelUsageSummary, PlanDraft } from '../src/runtime';
import { ensureSeedRepo, Workspace } from '../src/workspace';
import { sseText, sseToolCall, startMockModel, type MockModelHandle, type ModelBody } from './helpers/mock-model';

const SECRET = 'sk-compaction-secret';
const OVERFLOW_BODY = '{"error":{"message":"This model\'s maximum context length is 16384 tokens","code":"context_length_exceeded","detail":"provider-private-detail"}}';
const configurationDir = mkdtempSync(join(tmpdir(), 'starmate-compaction-config-'));
let binding: RuntimeBinding;

const plan: PlanDraft = {
  goal: '写说明', context: {}, stages: [{ name: '编码', detail: '只写允许路径' }],
  acceptance: ['说明文件包含 compaction-ok'], allowedPaths: ['src/**'], forbidden: ['部署'], delivery: 'diff',
};

const base = { STARMATE_MODEL_BASE_URL: 'http://127.0.0.1:9/v1', STARMATE_MODEL_NAME: 'demo-model' };

describe('压缩配置', () => {
  it('不配置窗口时不启用压缩，也不请求关闭用量', () => {
    const config = modelConfigFromEnv(base);
    expect(config.contextWindows).toBeUndefined();
    expect(config.usage).toBeUndefined();
    expect(compactionSettings(config)).toBeUndefined();
  });

  it('按模型登记窗口并推导余量与摘要上限', () => {
    const config = modelConfigFromEnv({ ...base, STARMATE_MODEL_CONTEXT_WINDOW: '131072', STARMATE_EMPLOYEE_MODELS: '["small-model"]',
      STARMATE_MODEL_CONTEXT_WINDOWS: '{"small-model":32768}', STARMATE_MODEL_USAGE: 'off' });
    expect(config.contextWindows).toEqual({ 'demo-model': 131072, 'small-model': 32768 });
    expect(config.usage).toBe('off');
    expect(compactionSettings(config)).toEqual({ contextWindow: 131072, headroomTokens: 26214, summaryMaxTokens: 8192 });
    expect(compactionSettings({ ...config, model: 'small-model' })).toEqual({ contextWindow: 32768, headroomTokens: 6553, summaryMaxTokens: 6553 });
    expect(compactionSettings({ ...config, model: 'unlisted-model' })).toBeUndefined();
    expect(compactionSettings({ ...config, compactionHeadroom: 999_999 })).toMatchObject({ headroomTokens: 65536 });
  });

  it('同一全局余量作用于大小窗口时，按路由下调余量，保留量始终低于触发阈值', () => {
    const shared = { baseUrl: '', contextWindows: { large: 131072, small: 32768, capped: 65536 }, compactionHeadroom: 30_000 };
    const valid = (settings: ReturnType<typeof compactionSettings>, reserve = 0) => {
      const budget = settings!.contextWindow - reserve;
      const threshold = Math.floor(Math.min(settings!.contextWindow * 0.75, budget - settings!.headroomTokens));
      return Math.floor(budget * 0.16) < threshold;
    };
    const large = compactionSettings({ ...shared, model: 'large' });
    const small = compactionSettings({ ...shared, model: 'small' });
    const capped = compactionSettings({ ...shared, model: 'capped', maxTokens: 32768 });
    expect(large).toMatchObject({ headroomTokens: 30_000 });
    expect(small).toMatchObject({ headroomTokens: 16_384 });
    expect(capped).toMatchObject({ headroomTokens: 16_384, summaryMaxTokens: 8192 });
    expect(valid(large) && valid(small) && valid(capped, 32768)).toBe(true);
    expect(compactionSettings({ ...shared, model: 'small', maxTokens: 32768 })).toBeUndefined();
  });

  it.each([
    [{ STARMATE_MODEL_CONTEXT_WINDOW: '1000' }, /STARMATE_MODEL_CONTEXT_WINDOW/],
    [{ STARMATE_MODEL_CONTEXT_WINDOW: 'abc' }, /STARMATE_MODEL_CONTEXT_WINDOW/],
    [{ STARMATE_MODEL_CONTEXT_WINDOWS: '{"unknown-model":65536}' }, /已配置的模型/],
    [{ STARMATE_MODEL_CONTEXT_WINDOWS: '[65536]' }, /JSON 对象/],
    [{ STARMATE_MODEL_COMPACTION_HEADROOM: '-1' }, /HEADROOM/],
    [{ STARMATE_MODEL_USAGE: 'sometimes' }, /STARMATE_MODEL_USAGE/],
  ])('拒绝无效配置 %o', (extra, message) => {
    expect(() => modelConfigFromEnv({ ...base, ...extra })).toThrow(message);
  });

  it('识别实测的提供方超窗错误，不误判其他 400', () => {
    // 2026-12-14 实测原文：DeepSeek 官方接口与金山云模型网关（vLLM 预填充）。
    expect(isContextOverflowText('{"error":{"message":"This model\'s maximum context length is 1048576 tokens. However, you requested 1200036 tokens (1200031 in the messages, 5 in the completion).","type":"invalid_request_error","code":"invalid_request_error"}}')).toBe(true);
    expect(isContextOverflowText('{"error":{"type":"Internal Server Error","message":"Prefill server error (400 Bad Request): {\\"object\\":\\"error\\",\\"message\\":\\"The input (1200031 tokens) is longer than the model\'s context length (1048320 tokens).\\",\\"code\\":400}"}}')).toBe(true);
    expect(isContextOverflowText('{"error":{"message":"Insufficient Balance","type":"insufficient_balance_error"}}')).toBe(false);
    expect(isContextOverflowText('{"error":{"message":"The supported API model names are deepseek-flash, deepseek-v4-pro","type":"invalid_request_error"}}')).toBe(false);
  });

  it('任务契约只在计划确认后带上计划，并限制在 8 KB 内', () => {
    const understand = buildTaskContract(attempt({ nodeType: 'understand', planConfirmed: false }));
    expect(understand).toContain('L0.5 TASK CONTRACT');
    expect(understand).not.toContain('confirmedPlan');
    const execute = buildTaskContract(attempt({ nodeType: 'execute', planConfirmed: true }));
    expect(execute).toContain('"allowedPaths":["src/**"]');
    expect(execute).toContain('说明文件包含 compaction-ok');
    const crowded = attempt({ nodeType: 'execute', planConfirmed: true });
    crowded.snapshot.answers = Array.from({ length: 40 }, (_, index) => ({ questionId: `q${index}`, text: '很长的回答'.repeat(400) }));
    const contract = buildTaskContract(crowded);
    expect(Buffer.byteLength(contract)).toBeLessThanOrEqual(8192);
    expect(contract).toContain('"allowedPaths":["src/**"]');
  });
});

describe('DSH 原生压缩', () => {
  let mock: MockModelHandle;
  let handler: (body: ModelBody) => unknown[] = () => sseText();
  let reject: (body: ModelBody) => number | undefined = () => undefined;
  const dirs: string[] = [];

  beforeAll(async () => {
    const compiled = await compileEmployeeConfiguration({ employeeId: 'employee_compaction', revisionId: 'revision_compaction', name: '压缩测试员工', outputRoot: configurationDir });
    binding = { employeeId: compiled.manifest.employeeId, revisionId: compiled.manifest.revisionId, bundlePath: compiled.bundlePath, bundleHash: compiled.manifest.bundleHash };
    mock = await startMockModel({ frames: (body) => handler(body), reject: (body) => reject(body), rejectBody: () => OVERFLOW_BODY });
  });

  beforeEach(() => { reject = () => undefined; });

  afterAll(async () => {
    await mock.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    const unlock = (path: string) => { chmodSync(path, 0o700); for (const item of readdirSync(path, { withFileTypes: true })) if (item.isDirectory()) unlock(join(path, item.name)); };
    unlock(configurationDir);
    rmSync(configurationDir, { recursive: true, force: true });
  });

  function workspace(name: string) {
    const dir = mkdtempSync(join(tmpdir(), `starmate-${name}-`));
    dirs.push(dir);
    const repo = ensureSeedRepo(join(dir, 'repo'));
    return new Workspace(dir).prepare({ repoPath: repo.path, publicNumber: `T-${name}`, branch: `starmate/T-${name}` });
  }

  function runtimeWith(extra: Partial<DshModelConfig> = {}) {
    return new DshCodingRuntime({ baseUrl: mock.baseUrl, model: 'mock-model', apiKey: SECRET, timeoutMs: 30_000, ...extra });
  }

  function profileRows(home: string): Array<{ id?: string; config?: Record<string, unknown>; insert?: Array<{ id: string; config?: Record<string, unknown> }> }> {
    const root = join(home, 'dsh');
    const session = readdirSync(root, { withFileTypes: true }).find((entry) => entry.isDirectory())!;
    return JSON.parse(readFileSync(join(root, session.name, 'profiles', 'starmate-sdk-v1', 'cordis.patch.yml'), 'utf8'));
  }

  const isSummary = (body: ModelBody) => JSON.stringify(body.messages.at(-1)?.content ?? '').includes('Output only the checkpoint text');
  const usageFrame = (prompt: number) => ({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: 12 } });

  /** Reads README a few times, then writes the note and finishes; summary requests get a checkpoint. */
  function deliveryScript(options: { reads?: number; prompt?: (call: number) => number; path?: string } = {}) {
    let calls = 0;
    return (body: ModelBody): unknown[] => {
      if (isSummary(body)) return [...sseText('## Current Work\n- write src/compaction-note.txt'), usageFrame(500)];
      calls += 1;
      const reads = options.reads ?? 0;
      const usage = usageFrame(options.prompt?.(calls) ?? 1000 + calls);
      if (calls <= reads) return [...sseToolCall('starmate_read_file', { path: options.path ?? 'README.md' }, `read-${calls}`), usage];
      if (calls === reads + 1) return [...sseToolCall('starmate_write_file', { path: 'src/compaction-note.txt', content: 'compaction-ok\n' }, `write-${calls}`), usage];
      if (calls === reads + 2) return [...sseToolCall('starmate_finish', { type: 'submit_delivery' }, `finish-${calls}`), usage];
      return [...sseText(), usage];
    };
  }

  it('不配置窗口时保持原有配置行，系统提示带任务契约，并按尝试汇总用量', async () => {
    const place = workspace('plain');
    handler = deliveryScript();
    const usages: ModelUsageSummary[] = [];
    const runtime = runtimeWith();
    const before = mock.seen.length;
    try {
      const ctx = attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_plain' });
      ctx.onModelUsage = (usage) => usages.push(usage);
      const result = await runtime.run(ctx);
      expect(result.type).toBe('submit_delivery');
    } finally { await runtime.close(); }
    const rows = profileRows(place.home);
    expect(rows.filter((row) => row.id === 'compaction-basic').map((row) => row.config)).toEqual([{ auto: false }]);
    expect(JSON.stringify(rows)).not.toContain('tool-result-pruner');
    const requests = mock.seen.slice(before);
    const system = requests[0]!.body.messages.find((message) => message.role === 'system');
    expect(JSON.stringify(system?.content)).toContain('L0.5 TASK CONTRACT');
    expect(JSON.stringify(system?.content)).toContain('说明文件包含 compaction-ok');
    expect((requests[0]!.body as unknown as { stream_options?: unknown }).stream_options).toEqual({ include_usage: true });
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ calls: requests.length, unknownUsageCalls: 0, completionTokensTotal: 12 * requests.length });
    expect(usages[0]!.promptTokensMax).toBe(1000 + requests.length);
  });

  it('关闭用量时不请求 stream_options', async () => {
    const place = workspace('nousage');
    handler = deliveryScript();
    const runtime = runtimeWith({ usage: 'off' });
    const before = mock.seen.length;
    try { await runtime.run(attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_nousage' })); }
    finally { await runtime.close(); }
    expect((mock.seen[before]!.body as unknown as { stream_options?: unknown }).stream_options).toBeUndefined();
  });

  it('配置窗口后挂载修剪器并配置压缩阈值', async () => {
    const place = workspace('sized');
    handler = deliveryScript();
    const runtime = runtimeWith({ contextWindows: { 'mock-model': 131072 } });
    try {
      const result = await runtime.run(attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_sized' }));
      expect(result.type).toBe('submit_delivery');
    } finally { await runtime.close(); }
    const rows = profileRows(place.home);
    expect(rows.find((row) => row.id === 'compaction-basic')?.config).toMatchObject({ thresholdRatio: 0.75, headroomTokens: 26214, maxTokens: 8192 });
    expect(rows.flatMap((row) => row.insert ?? []).some((row) => row.id === 'tool-result-pruner')).toBe(true);
    expect(rows.flatMap((row) => row.insert ?? []).find((row) => row.id === 'starmate-bridge')?.config).toMatchObject({ contextWindow: 131072 });
  });

  it('上下文接近上限时自动整理较早内容，任务契约仍留在系统提示里', async () => {
    const place = workspace('pressure');
    writeFileSync(join(place.cwd, 'src', 'big.txt'), Array.from({ length: 200 }, (_, line) => `${line} ${'x'.repeat(200)}`).join('\n'));
    handler = deliveryScript({ reads: 3, path: 'src/big.txt' });
    const compactions: ContextCompaction[] = [];
    const runtime = runtimeWith({ contextWindows: { 'mock-model': 16_384 } });
    const before = mock.seen.length;
    try {
      const ctx = attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_pressure' });
      ctx.onContextCompacted = (event) => compactions.push(event);
      const result = await runtime.run(ctx);
      expect(result.type).toBe('submit_delivery');
    } finally { await runtime.close(); }
    const requests = mock.seen.slice(before);
    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions.every((event) => (event.freedTokens ?? 1) > 0)).toBe(true);
    const after = requests.filter((request) => !isSummary(request.body)).at(-1)!;
    expect(JSON.stringify(after.body.messages)).toMatch(/compacted-summary|pruned/);
    const system = after.body.messages.find((message) => message.role === 'system')?.content;
    expect(typeof system === 'string' ? system : JSON.stringify(system)).toContain('"allowedPaths":["src/**"]');
  });

  it('提供方报告超窗时压缩后重试一次，任务不失败', async () => {
    const place = workspace('overflow');
    handler = deliveryScript({ reads: 3 });
    let overflowed = false;
    let nonSummary = 0;
    reject = (body) => {
      if (isSummary(body)) return undefined;
      nonSummary += 1;
      if (nonSummary === 4 && !overflowed) { overflowed = true; return 400; }
      return undefined;
    };
    const runtime = runtimeWith({ contextWindows: { 'mock-model': 65_536 }, maxTokens: 32_768 });
    const before = mock.seen.length;
    try {
      const result = await runtime.run(attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_overflow' }));
      expect(result.type).toBe('submit_delivery');
    } finally { await runtime.close(); }
    expect(overflowed).toBe(true);
    const requests = mock.seen.slice(before);
    const maxTokens = (body: ModelBody) => (body as unknown as { max_tokens?: number }).max_tokens;
    const summaries = requests.filter((request) => isSummary(request.body));
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((request) => maxTokens(request.body) === 8192)).toBe(true);
    expect(requests.filter((request) => !isSummary(request.body)).every((request) => maxTokens(request.body) === 32_768)).toBe(true);
  });

  it('员工沿用模型默认输出上限时，摘要请求也不发送输出上限', async () => {
    const place = workspace('default-output');
    handler = deliveryScript({ reads: 3 });
    let nonSummary = 0;
    let overflowed = false;
    reject = (body) => {
      // A provider that accepts at most 4096 output tokens rejects any larger explicit cap.
      if (((body as unknown as { max_tokens?: number }).max_tokens ?? 0) > 4096) return 422;
      if (isSummary(body)) return undefined;
      nonSummary += 1;
      if (nonSummary === 4 && !overflowed) { overflowed = true; return 400; }
      return undefined;
    };
    const runtime = runtimeWith({ contextWindows: { 'mock-model': 65_536 } });
    const before = mock.seen.length;
    try {
      const result = await runtime.run(attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_default_output' }));
      expect(result.type).toBe('submit_delivery');
    } finally { await runtime.close(); }
    const requests = mock.seen.slice(before);
    expect(requests.some((request) => isSummary(request.body))).toBe(true);
    expect(requests.every((request) => (request.body as unknown as { max_tokens?: number }).max_tokens === undefined)).toBe(true);
  });

  it('未登记窗口的模型超窗时不发起摘要，直接报超窗原因', async () => {
    const place = workspace('unsized-overflow');
    handler = deliveryScript({ reads: 3 });
    let nonSummary = 0;
    reject = (body) => {
      if (isSummary(body)) return undefined;
      nonSummary += 1;
      return nonSummary === 4 ? 400 : undefined;
    };
    const runtime = runtimeWith();
    const before = mock.seen.length;
    try {
      const failure = await runtime.run(attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_unsized_overflow' })).catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'RuntimeFailure', code: 'runtime_context_exceeded' });
    } finally { await runtime.close(); }
    expect(nonSummary).toBe(4);
    expect(mock.seen.slice(before).some((request) => isSummary(request.body))).toBe(false);
  });

  it('压缩也无法恢复时报固定的超窗原因，不透出提供方原文', async () => {
    const place = workspace('exhausted');
    handler = deliveryScript();
    reject = () => 400;
    const runtime = runtimeWith({ contextWindows: { 'mock-model': 65_536 } });
    try {
      const failure = await runtime.run(attempt({ nodeType: 'execute', planConfirmed: true, cwd: place.cwd, home: place.home, taskId: 'tsk_exhausted' })).catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'RuntimeFailure', code: 'runtime_context_exceeded' });
      expect(String((failure as Error).message)).not.toContain('provider-private-detail');
    } finally { await runtime.close(); }
  });
});

function attempt(input: { nodeType: string; planConfirmed: boolean; cwd?: string; home?: string; taskId?: string }): AttemptContext {
  const taskId = input.taskId ?? 'tsk_contract';
  return {
    attemptId: `att_${taskId}`, taskId, runId: `run_${taskId}`, epoch: 1, nodeType: input.nodeType,
    cwd: input.cwd ?? null, home: input.home ?? null,
    snapshot: {
      goal: '写说明', planHash: input.planConfirmed ? 'hash' : null, planConfirmed: input.planConfirmed,
      allowedPaths: ['src/**'], answers: [], delivery: 'diff', publicNumber: 'T-compaction',
      ...(input.planConfirmed ? { plan } : {}), configBinding: binding,
    },
    fence: () => undefined,
  };
}
