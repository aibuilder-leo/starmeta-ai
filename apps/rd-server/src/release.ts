import {
  DeployTarget,
  ErrorCodes,
  PipelineObservation,
  RdError,
  ReleaseRecord,
  assertReleasable,
  decideReleaseReconcile,
  sha256,
  type ReleaseReconcileResult,
} from '@starmeta-ai/contracts/rd';
import type { CodeHost } from './codehost';
import type { PipelineProvider } from './pipeline';
import type { EvidenceRow, Store, TaskRow } from './store';
import type { DeployTargetRow, ReleaseRow } from './v3-store';

/**
 * v3 非生产发布（技术方案 7.4 / 开发计划第 15 章 V8）。
 *
 * 平台侧规则全部在这里，写操作只有 `PipelineProvider.trigger`：
 * 1. 清单外与生产环境由契约层 `assertReleasable` 拒绝，不进入闸门；
 * 2. 提交必须有通过的平台验证证据，且在目标分支上可达（`CodeHost` 只读回读）；
 * 3. 先写 `releases` 行（`op_key` 由 `(taskId, targetId, sha)` 决定），再触发；
 * 4. 结果不明先只读回读：`in_progress` / `succeeded` 视为已触发，不重复触发；`conflict` 失败；
 * 5. 回看没有一条成功的观察时，结论只能是 `anomaly`（“等你处理”），不能写“正常”。
 *
 * 闸门（`nonprod_release`）与任务状态迁移由控制面负责，因为它持有 run / epoch 上下文。
 */
export type ReleaseState =
  | 'requested'
  | 'triggered'
  | 'unknown'
  | 'not_triggered'
  | 'in_progress'
  | 'succeeded'
  | 'failed'
  | 'conflict'
  | 'ok'
  | 'anomaly';

const RELEASE_STATES: readonly ReleaseState[] = ['requested', 'triggered', 'unknown', 'not_triggered', 'in_progress', 'succeeded', 'failed', 'conflict', 'ok', 'anomaly'];

/** `releases.observed_json` 的内容：远端观察 + 平台记录的回看观察。 */
interface StoredObservation {
  pipeline: PipelineObservation | null;
  watchObservationIds: string[];
  note: string;
}

export interface ReleaseView {
  id: string;
  taskId: string;
  targetId: string;
  targetName: string;
  class: 'nonprod' | 'prod';
  ref: string;
  sha: string;
  pipelineId: string | null;
  state: ReleaseState;
  /** 回看结论；未回看前为 `pending`。 */
  outcome: 'pending' | 'ok' | 'anomaly';
  watchSystemIds: string[];
  watchMinutes: number;
  watchObservationIds: string[];
  note: string;
  observed: PipelineObservation | null;
  createdAt: string;
  updatedAt: string;
}

/** 发布幂等键：同一 `(taskId, targetId, sha)` 只有一条记录，因此只会触发一次。 */
export function releaseOpKey(taskId: string, targetId: string, sha: string): string {
  return sha256(`release:${taskId}:${targetId}:${sha}`);
}

/** 存储行 → 契约对象；清单里被删掉的目标不返回缓存数据，而是按“清单外”拒绝。 */
export function deployTargetOf(row: DeployTargetRow): DeployTarget {
  const trigger = JSON.parse(row.trigger_json) as { ref?: unknown; variables?: unknown };
  const watch = JSON.parse(row.watch_json) as { systemIds?: unknown; minutes?: unknown };
  return DeployTarget.parse({
    id: row.id,
    name: row.name,
    class: row.class,
    trigger: { ref: trigger.ref, variables: trigger.variables ?? {} },
    watch: { systemIds: watch.systemIds ?? [], minutes: watch.minutes ?? 15 },
    autoApprove: row.auto_approve === 1,
  });
}

function releaseState(value: string): ReleaseState {
  return RELEASE_STATES.includes(value as ReleaseState) ? value as ReleaseState : 'requested';
}

function storedObservation(row: ReleaseRow): StoredObservation {
  const empty: StoredObservation = { pipeline: null, watchObservationIds: [], note: '' };
  if (!row.observed_json) return empty;
  const parsed = JSON.parse(row.observed_json) as Partial<StoredObservation>;
  const pipeline = parsed.pipeline ? PipelineObservation.safeParse(parsed.pipeline) : null;
  return {
    pipeline: pipeline?.success ? pipeline.data : null,
    watchObservationIds: Array.isArray(parsed.watchObservationIds) ? parsed.watchObservationIds.filter((id): id is string => typeof id === 'string') : [],
    note: typeof parsed.note === 'string' ? parsed.note : '',
  };
}

export function releaseView(row: ReleaseRow, target: DeployTargetRow | null): ReleaseView {
  const stored = storedObservation(row);
  const parsed = target ? deployTargetOf(target) : null;
  const state = releaseState(row.state);
  return {
    id: row.id,
    taskId: row.task_id,
    targetId: row.target_id,
    targetName: parsed?.name ?? row.target_id,
    class: parsed?.class ?? 'nonprod',
    ref: parsed?.trigger.ref ?? '',
    sha: row.sha,
    pipelineId: row.pipeline_id,
    state,
    outcome: state === 'ok' ? 'ok' : state === 'anomaly' ? 'anomaly' : 'pending',
    watchSystemIds: parsed?.watch.systemIds ?? [],
    watchMinutes: parsed?.watch.minutes ?? 15,
    watchObservationIds: stored.watchObservationIds,
    note: stored.note,
    observed: stored.pipeline,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface ReleaseAuthorization {
  target: DeployTarget;
  evidence: EvidenceRow;
  opKey: string;
  /** 同一幂等键的既有记录；存在时只回读，不再触发。 */
  existing?: ReleaseRow;
}

/**
 * 发布工具句柄（技术方案第 6 章）：只有发布类工作项注入。工具名与语义固定，
 * 所有校验与副作用都由控制面完成；工具本身不持有流水线凭证。
 */
export interface ReleaseToolkit {
  /** `starmate_release_request`：平台校验目标与提交，开闸门或直接触发。 */
  request(input: { targetId: string; sha: string }): Promise<{
    releaseId: string; state: ReleaseState; pipelineId: string | null; gatePending: boolean; outcomeUnknown: boolean;
  }>;
  /** `starmate_pipeline_status`：只读回读流水线状态。 */
  status(input: { releaseId: string }): Promise<{ releaseId: string; state: ReleaseState; pipelineId: string | null; observation: PipelineObservation | null }>;
  /** 可选的发布环境清单（只含非生产目标）：模型只能从清单里选 targetId。 */
  targets(): Array<{ id: string; name: string; ref: string }>;
}

/** 从模型回合上下文取发布句柄；未注入时不注册发布工具。 */
export function releaseToolkitOf(context: { release?: ReleaseToolkit }): ReleaseToolkit | undefined {
  return context.release;
}

export class ReleaseService {
  private readonly now: () => string;

  constructor(private readonly deps: { store: Store; pipeline: PipelineProvider; codeHost?: CodeHost; now?: () => string }) {
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  get pipeline(): PipelineProvider {
    return this.deps.pipeline;
  }

  /** 项目发布环境清单（只读；Web 发布目标核对卡片与工具说明都用它）。 */
  targets(projectId: string): DeployTarget[] {
    return this.deps.store.v3.deployTargets(projectId).map((row) => deployTargetOf(row));
  }

  /**
   * 清单外 / 生产 / 未验证提交 / 不可达提交一律拒绝；这几种情况下流水线触发次数为 0。
   * 只读：不发任何写操作。
   */
  async authorize(input: { task: TaskRow; targetId: string; sha: string }): Promise<ReleaseAuthorization> {
    const { task } = input;
    if (task.work_kind !== 'release') throw new RdError(ErrorCodes.unauthorized_action, '只有发布类工作项可以请求发布');
    const target = assertReleasable(this.targets(task.project_id), input.targetId);
    const evidence = this.verifiedEvidence(task, input.sha);
    if (this.deps.codeHost) {
      const project = this.deps.store.mustProject(task.project_id);
      const projectRef = project.gitlab_id ?? project.id;
      const reachable = await this.deps.codeHost.commitReachable(projectRef, target.trigger.ref, input.sha);
      if (!reachable) {
        throw new RdError(ErrorCodes.conflict, '要发布的提交不在目标分支上，不能发布', {
          targetId: target.id, ref: target.trigger.ref, sha: input.sha, reason: 'commit_not_reachable',
        });
      }
    }
    const opKey = releaseOpKey(task.id, target.id, input.sha);
    return { target, evidence, opKey, existing: this.deps.store.v3.releaseByOpKey(opKey) ?? undefined };
  }

  /** 必须有通过的平台验证证据，且证据对应的提交就是这次要发布的提交。 */
  private verifiedEvidence(task: TaskRow, sha: string): EvidenceRow {
    const evidence = this.deps.store.listEvidence(task.id).find((row) => row.passed === 1 && row.commit_sha === sha);
    if (!evidence) {
      throw new RdError(ErrorCodes.unauthorized_action, '提交还没有通过平台验证，不能发布', { sha, reason: 'commit_not_verified' });
    }
    return evidence;
  }

  /** 写发布记录（幂等）；触发前必须先有记录，结果不明时回读才一定能找到它。 */
  createRecord(input: { task: TaskRow; target: DeployTarget; sha: string; opKey: string }): ReleaseRow {
    const existing = this.deps.store.v3.releaseByOpKey(input.opKey);
    if (existing) return existing;
    return this.deps.store.v3.insertRelease({
      taskId: input.task.id, targetId: input.target.id, sha: input.sha, opKey: input.opKey, state: 'requested',
    });
  }

  /** 用已落库的记录触发；结果不明时记录进入 `unknown` 并返回，由调用方先回读。 */
  async triggerRecord(input: { task: TaskRow; target: DeployTarget; release: ReleaseRow; account: string }): Promise<{ release: ReleaseRow; pipelineId: string | null; unknown: boolean }> {
    const project = this.deps.store.mustProject(input.task.project_id);
    const projectRef = project.gitlab_id ?? project.id;
    try {
      const { pipelineId } = await this.deps.pipeline.trigger({ projectId: projectRef }, {
        ref: input.target.trigger.ref, sha: input.release.sha, variables: { ...input.target.trigger.variables },
        opKey: input.release.op_key, account: input.account,
      });
      return { release: this.deps.store.v3.updateRelease(input.release.id, { state: 'triggered', pipelineId }), pipelineId, unknown: false };
    } catch (error) {
      if (error instanceof RdError && (error.details as { outcome?: string } | undefined)?.outcome === 'unknown') {
        return { release: this.deps.store.v3.updateRelease(input.release.id, { state: 'unknown' }), pipelineId: null, unknown: true };
      }
      this.deps.store.v3.updateRelease(input.release.id, { state: 'failed' });
      throw error;
    }
  }

  /**
   * 只读核对：`in_progress` / `succeeded` 视为已触发（不再触发），`conflict` 失败，
   * 只有 `not_triggered` 才允许重新请求。状态与远端观察一起落库。
   */
  async reconcile(input: { task: TaskRow; release: ReleaseRow }): Promise<{ result: ReleaseReconcileResult; observation: PipelineObservation; release: ReleaseRow }> {
    const project = this.deps.store.mustProject(input.task.project_id);
    const target = this.deps.store.v3.getDeployTarget(input.release.target_id);
    if (!target) throw new RdError(ErrorCodes.unauthorized_action, '部署目标不在环境清单内', { targetId: input.release.target_id });
    const parsed = deployTargetOf(target);
    const observation = await this.deps.pipeline.inspect({ projectId: project.gitlab_id ?? project.id }, parsed.trigger.ref, input.release.sha);
    const result = decideReleaseReconcile({ sha: input.release.sha, ref: parsed.trigger.ref }, observation);
    const previous = storedObservation(input.release);
    return {
      result,
      observation,
      release: this.deps.store.v3.updateRelease(input.release.id, {
        state: result, pipelineId: observation.pipelineId ?? input.release.pipeline_id,
        observed: { ...previous, pipeline: observation },
      }),
    };
  }

  /**
   * 回看（技术方案 7.4 第 5 条）：只认本工作项、目标系统、读取成功的观察。
   * 一条成功的观察都没有时结论只能是 `anomaly`，不能写“正常”。
   */
  watch(input: { task: TaskRow; release: ReleaseRow; observationIds: string[]; note?: string }): {
    release: ReleaseRow; outcome: 'ok' | 'anomaly'; missingSystemIds: string[];
  } {
    // 回看只发生在流水线成功之后；触发结果不明或未成功时没有可回看的东西。
    // 已经回看过（`ok` / `anomaly`）的记录允许补做回看，结论以本次成功观察为准。
    if (!['succeeded', 'ok', 'anomaly'].includes(releaseState(input.release.state))) {
      throw new RdError(ErrorCodes.conflict, '流水线尚未成功，不能回看', { releaseId: input.release.id });
    }
    const target = this.deps.store.v3.getDeployTarget(input.release.target_id);
    if (!target) throw new RdError(ErrorCodes.unauthorized_action, '部署目标不在环境清单内', { targetId: input.release.target_id });
    const parsed = deployTargetOf(target);
    const ids = [...new Set(input.observationIds)];
    const rows = ids.map((id) => this.deps.store.v3.mustObservation(id));
    for (const row of rows) {
      if (row.task_id !== input.task.id) throw new RdError(ErrorCodes.unauthorized_action, '观察记录不属于本工作项', { observationId: row.id });
      if (!parsed.watch.systemIds.includes(row.system_id)) throw new RdError(ErrorCodes.unauthorized_action, '观察记录不属于回看系统', { observationId: row.id, systemId: row.system_id });
    }
    const succeeded = [...new Set(rows.filter((row) => row.text_bytes > 0).map((row) => row.system_id))];
    const missingSystemIds = parsed.watch.systemIds.filter((systemId) => !succeeded.includes(systemId));
    const outcome: 'ok' | 'anomaly' = succeeded.length > 0 ? 'ok' : 'anomaly';
    return {
      release: this.deps.store.v3.updateRelease(input.release.id, {
        state: outcome,
        observed: { pipeline: storedObservation(input.release).pipeline, watchObservationIds: ids, note: input.note?.slice(0, 1000) ?? '' },
      }),
      outcome,
      missingSystemIds,
    };
  }

  /**
   * 校验模型提交的发布记录：目标、提交、流水线必须与平台记录一致；结论为正常时
   * 必须至少有一条成功的回看观察。观察 id 以平台校验结果为准。
   */
  acceptRecord(input: { task: TaskRow; record: ReleaseRecord }): { release: ReleaseRow; record: ReleaseRecord } {
    const release = this.deps.store.v3.releasesForTask(input.task.id).find((row) => row.sha === input.record.sha && row.target_id === input.record.targetId);
    if (!release) throw new RdError(ErrorCodes.conflict, '没有对应的发布记录', { targetId: input.record.targetId, sha: input.record.sha });
    if (release.pipeline_id !== null && release.pipeline_id !== input.record.pipelineId) {
      throw new RdError(ErrorCodes.conflict, '流水线编号与平台记录不一致', { pipelineId: release.pipeline_id });
    }
    if (release.pipeline_id === null) throw new RdError(ErrorCodes.conflict, '流水线尚未成功，不能提交发布记录');
    const target = this.deps.store.v3.getDeployTarget(release.target_id) ?? null;
    const view = releaseView(release, target);
    const succeeded = input.record.watchObservationIds.filter((id) => {
      const row = this.deps.store.v3.getObservation(id);
      return Boolean(row && row.task_id === input.task.id && view.watchSystemIds.includes(row.system_id) && row.text_bytes > 0);
    });
    if (input.record.outcome === 'ok' && succeeded.length === 0) {
      throw new RdError(ErrorCodes.unauthorized_action, '没有一条成功的回看观察，不能记为正常', { reason: 'release_watch_missing' });
    }
    const evidence = this.deps.store.listEvidence(input.task.id).find((row) => row.passed === 1 && row.commit_sha === release.sha);
    const record = ReleaseRecord.parse({
      ...input.record,
      verifiedEvidenceId: evidence?.id ?? input.record.verifiedEvidenceId,
      watchObservationIds: succeeded,
      outcome: succeeded.length > 0 ? input.record.outcome : 'anomaly',
    });
    return {
      release: this.deps.store.v3.updateRelease(release.id, {
        state: record.outcome === 'ok' ? 'ok' : 'anomaly',
        observed: { pipeline: storedObservation(release).pipeline, watchObservationIds: succeeded, note: record.note },
      }),
      record,
    };
  }

  nowIso(): string {
    return this.now();
  }
}
