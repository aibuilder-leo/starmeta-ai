import { ErrorCodes, PipelineObservation, RdError, type PipelineStage } from '@starmeta-ai/contracts/rd';

/**
 * v3 受控出口：流水线提供方（技术方案 5.4 / 开发计划第 15 章 V8）。
 *
 * 凭证只来自服务端环境变量（`STARMATE_PIPELINE_TOKEN__<账号标识>`），员工记录里只存
 * 账号标识。`inspect` 只读，用于“结果不明先回读”；`trigger` 是唯一的写操作，由
 * `release.ts` 在通过清单校验、验证证据与 `nonprod_release` 闸门之后调用。
 */
export interface PipelineProjectRef {
  /** GitLab 项目标识（数字 ID 或 URL 编码前的完整路径）。 */
  projectId: string;
}

export interface PipelineTriggerRequest {
  /** 触发分支（部署目标的 `trigger.ref`）。 */
  ref: string;
  /** 必须是通过平台验证的固定提交。 */
  sha: string;
  variables: Record<string, string>;
  /** 幂等键：同一 `(taskId, targetId, sha)` 只触发一次。 */
  opKey: string;
  /** 员工账号标识；凭证只从服务端环境变量加载。 */
  account: string;
}

export interface PipelineProvider {
  readonly mode: 'fake' | 'gitlab';
  /** 只读回读：按分支与提交查询最近一次流水线；没有触发记录时返回 `state: 'none'`。 */
  inspect(projectRef: PipelineProjectRef, ref: string, sha: string): Promise<PipelineObservation>;
  /** 触发流水线。结果不明时必须抛带 `details.outcome === 'unknown'` 的错误，由调用方回读。 */
  trigger(projectRef: PipelineProjectRef, req: PipelineTriggerRequest): Promise<{ pipelineId: string }>;
}

export type PipelineCallOperation = 'inspect' | 'trigger';

export interface PipelineCall {
  operation: PipelineCallOperation;
  projectId: string;
  ref: string;
  sha: string;
  opKey: string | null;
  account: string | null;
  variables: Record<string, string>;
  at: string;
}

/** 模拟提供方可注入的“结果不明”故障；每次只生效一次。 */
export type FakePipelineFault = 'unknown_before_trigger' | 'unknown_after_trigger';

/**
 * 模拟流水线：记录每次调用，按 `opKey` 幂等；可注入“触发结果不明”。
 *
 * “结果不明”区分触发前后：`unknown_before_trigger` 时没有产生流水线，回读为
 * `none`；`unknown_after_trigger` 时流水线已经存在，回读为 `running`。测试据此
 * 证明“结果不明先回读、不重复触发”。
 */
export class FakePipeline implements PipelineProvider {
  readonly mode = 'fake' as const;
  private readonly calls: PipelineCall[] = [];
  private readonly pipelines = new Map<string, { pipelineId: string; ref: string; sha: string; state: 'pending' | 'running' | 'success' | 'failed' | 'canceled'; stages: PipelineStage[] }>();
  private readonly byOpKey = new Map<string, string>();
  private fault: FakePipelineFault | null = null;
  private seq = 0;
  private now: () => string;

  constructor(options: { now?: () => string } = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 注入一次“结果不明”；触发前后由调用时机决定。 */
  failNext(fault: FakePipelineFault): void {
    this.fault = fault;
  }

  /** 调用日志：清单外 / 生产 / 未验证提交的触发次数必须为 0。 */
  get callLog(): readonly PipelineCall[] {
    return [...this.calls];
  }

  get triggerCalls(): readonly PipelineCall[] {
    return this.calls.filter((call) => call.operation === 'trigger');
  }

  get inspectCalls(): readonly PipelineCall[] {
    return this.calls.filter((call) => call.operation === 'inspect');
  }

  /** 把某个 `opKey` 的模拟流水线推进到指定状态（回看/对账用例）。 */
  setPipelineState(opKey: string, state: 'pending' | 'running' | 'success' | 'failed' | 'canceled', stages: PipelineStage[] = []): void {
    const pipelineId = this.byOpKey.get(opKey);
    const pipeline = pipelineId ? this.pipelines.get(pipelineId) : undefined;
    if (!pipeline) throw new Error('pipeline.not_found');
    pipeline.state = state;
    pipeline.stages = PipelineObservation.parse({ state, pipelineId, sha: pipeline.sha, stages }).stages;
  }

  async inspect(projectRef: PipelineProjectRef, ref: string, sha: string): Promise<PipelineObservation> {
    this.calls.push({ operation: 'inspect', projectId: projectRef.projectId, ref, sha, opKey: null, account: null, variables: {}, at: this.now() });
    const found = [...this.pipelines.values()].filter((pipeline) => pipeline.ref === ref && pipeline.sha === sha).at(-1);
    if (!found) return PipelineObservation.parse({ state: 'none', pipelineId: null, sha: null, stages: [] });
    return PipelineObservation.parse({ state: found.state, pipelineId: found.pipelineId, sha: found.sha, stages: found.stages });
  }

  async trigger(projectRef: PipelineProjectRef, req: PipelineTriggerRequest): Promise<{ pipelineId: string }> {
    this.calls.push({ operation: 'trigger', projectId: projectRef.projectId, ref: req.ref, sha: req.sha, opKey: req.opKey, account: req.account, variables: { ...req.variables }, at: this.now() });
    // 幂等：同一 opKey 已有流水线时只返回既有结果，不再触发。
    const existing = this.byOpKey.get(req.opKey);
    if (existing) return { pipelineId: existing };
    const fault = this.fault;
    this.fault = null;
    if (fault === 'unknown_before_trigger') throw pipelineUnknown('trigger');
    this.seq += 1;
    const pipelineId = `pipeline-${this.seq}`;
    this.byOpKey.set(req.opKey, pipelineId);
    this.pipelines.set(pipelineId, { pipelineId, ref: req.ref, sha: req.sha, state: 'pending', stages: [{ name: 'trigger', state: 'pending' }] });
    if (fault === 'unknown_after_trigger') throw pipelineUnknown('trigger');
    return { pipelineId };
  }
}

/** 结果不明：调用方必须用只读回读判断是否已触发，不能直接重试。 */
export function pipelineUnknown(operation: string): RdError {
  return new RdError(ErrorCodes.conflict, '流水线结果尚未确认，需要先核对远端状态', { outcome: 'unknown', operation });
}

export interface GitlabPipelineOptions {
  baseUrl: string;
  /** 只从服务端环境变量加载，绝不进入模型输入、日志或错误。 */
  token: string;
  projectId: string;
  /** 必填：真实实现只通过注入的 fetch 发请求；单测用录制响应，不发真实请求。 */
  fetchImpl: typeof fetch;
  requestTimeoutMs?: number;
}

interface GitlabPipelineJson {
  id?: unknown;
  status?: unknown;
  sha?: unknown;
}

/**
 * GitLab 流水线只读回读 + 触发的最小客户端（只实现，不发真实请求：`fetchImpl` 由调用方
 * 注入；本仓库回归使用 `FakePipeline` 与录制响应）。状态映射只认契约里的六种观察状态。
 */
export class GitlabPipeline implements PipelineProvider {
  readonly mode = 'gitlab' as const;
  private readonly baseUrl: string;
  private readonly projectUrl: string;

  constructor(private readonly options: GitlabPipelineOptions) {
    if (!options.baseUrl || !options.token || !options.projectId) throw new RdError(ErrorCodes.not_ready, '流水线连接尚未绑定');
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.projectUrl = `${this.baseUrl}/api/v4/projects/${encodeURIComponent(options.projectId)}`;
  }

  async inspect(projectRef: PipelineProjectRef, ref: string, sha: string): Promise<PipelineObservation> {
    const response = await this.request('GET', `/pipelines?ref=${encodeURIComponent(ref)}&sha=${encodeURIComponent(sha)}`);
    if (response.status === 404) return PipelineObservation.parse({ state: 'none', pipelineId: null, sha: null, stages: [] });
    if (!response.ok) throw pipelineUnknown('inspect');
    const json: unknown = await response.json();
    if (!Array.isArray(json)) throw pipelineUnknown('inspect');
    const latest = json.map((item) => this.parse(item)).filter((item): item is GitlabPipelineJson & { id: number } => item !== null).at(0);
    if (!latest) return PipelineObservation.parse({ state: 'none', pipelineId: null, sha: null, stages: [] });
    return PipelineObservation.parse({ state: pipelineState(latest.status), pipelineId: String(latest.id), sha: typeof latest.sha === 'string' ? latest.sha : null, stages: [] });
  }

  async trigger(projectRef: PipelineProjectRef, req: PipelineTriggerRequest): Promise<{ pipelineId: string }> {
    void projectRef;
    const response = await this.request('POST', '/pipeline', {
      ref: req.ref,
      variables: Object.entries(req.variables).map(([key, value]) => ({ key, value })),
    });
    if (!response.ok) throw pipelineUnknown('trigger');
    const json = await response.json() as { id?: unknown };
    if (!Number.isInteger(json.id) || (json.id as number) <= 0) throw pipelineUnknown('trigger');
    return { pipelineId: String(json.id) };
  }

  private request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    return this.options.fetchImpl(`${this.projectUrl}${path}`, {
      method,
      headers: { 'PRIVATE-TOKEN': this.options.token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000),
      redirect: 'error',
    });
  }

  private parse(value: unknown): GitlabPipelineJson | null {
    if (!value || typeof value !== 'object') return null;
    const item = value as GitlabPipelineJson;
    if (!Number.isInteger(item.id) || (item.id as number) <= 0) return null;
    return item;
  }
}

/** GitLab 流水线状态 → 契约观察状态；未知状态按“结果不明”处理，绝不当作成功。 */
function pipelineState(status: unknown): 'pending' | 'running' | 'success' | 'failed' | 'canceled' {
  switch (status) {
    case 'created':
    case 'waiting_for_resource':
    case 'preparing':
    case 'pending':
      return 'pending';
    case 'running':
      return 'running';
    case 'success':
      return 'success';
    case 'failed':
      return 'failed';
    case 'canceled':
    case 'skipped':
      return 'canceled';
    default:
      throw pipelineUnknown('inspect');
  }
}

/** 员工账号对应的流水线令牌只从服务端环境变量读取；缺失时该连接“待绑定”。 */
export function pipelineTokenFromEnv(account: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(account)) return null;
  const value = env[`STARMATE_PIPELINE_TOKEN__${account.toUpperCase()}`]?.trim();
  return value ? value : null;
}

export function pipelineProviderFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): PipelineProvider | undefined {
  const mode = env.STARMATE_PIPELINE?.trim() || (env.STARMATE_PUBLISHER === 'gitlab' ? 'gitlab' : '');
  if (mode !== 'gitlab') return undefined;
  const baseUrl = env.GITLAB_BASE_URL?.trim();
  const projectId = env.GITLAB_PROJECT_ID?.trim();
  const token = env.GITLAB_TOKEN?.trim() || Object.entries(env).find(([k, v]) => k.startsWith('STARMATE_PIPELINE_TOKEN__') && v?.trim())?.[1]?.trim();
  if (!baseUrl || !projectId || !token) return undefined;
  return new GitlabPipeline({ baseUrl, projectId, token, fetchImpl });
}
