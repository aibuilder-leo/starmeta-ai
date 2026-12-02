import { randomUUID } from 'node:crypto';
import {
  ErrorCodes,
  RdError,
  SANDBOX_OUTPUT_LIMIT_BYTES,
  type SandboxOutputChunk,
  type SandboxPurpose,
  type SandboxState,
  type SystemKind,
  type SystemLoginState,
  type TeamMember,
  type TeamRole,
  type TeamTask,
  type WorkstationState,
} from '@starmeta-ai/contracts/rd';
import type { Db } from './db';

const id = (prefix: string) => `${prefix}_${randomUUID()}`;

/**
 * 输出上限的头部保留量（技术方案第 4 章 / 开发计划 V2 步骤 2）：超过
 * `SANDBOX_OUTPUT_LIMIT_BYTES` 后保留最早的 256 KiB 与最新内容，删除中间分片。
 */
export const SANDBOX_OUTPUT_HEAD_BYTES = 256 * 1024;

/** `sandboxOutput` 单页默认条数；契约里单条输出最大 8 KiB，页大小有界。 */
export const SANDBOX_OUTPUT_PAGE_SIZE = 200;
const SANDBOX_OUTPUT_MAX_PAGE_SIZE = 1000;

/** UTF-8 续字节：`10xxxxxx`。截断必须落在字符边界上，不能产生半个字符。 */
function isContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

/** 取前 `maxBytes` 字节以内、且不切断多字节字符的 UTF-8 前缀。 */
function utf8Prefix(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0) {
    const byte = buffer[end];
    if (byte === undefined || !isContinuationByte(byte)) break;
    end -= 1;
  }
  return buffer.subarray(0, end).toString('utf8');
}

/** 取后 `maxBytes` 字节以内、且不切断多字节字符的 UTF-8 后缀。 */
function utf8Suffix(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - Math.max(0, maxBytes);
  while (start < buffer.length) {
    const byte = buffer[start];
    if (byte === undefined || !isContinuationByte(byte)) break;
    start += 1;
  }
  return buffer.subarray(start).toString('utf8');
}

export interface WorkstationRow {
  employee_id: string;
  provider: string;
  remote_ref: string;
  state: WorkstationState;
  spec_json: string;
  last_seen_at: string | null;
  failure_code: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface WorkstationPatch {
  provider?: string;
  remoteRef?: string;
  state?: WorkstationState;
  spec?: unknown;
  lastSeenAt?: string | null;
  failureCode?: string | null;
}

export interface SandboxRow {
  id: string;
  task_id: string;
  employee_id: string;
  purpose: SandboxPurpose;
  provider: string;
  remote_ref: string | null;
  state: SandboxState;
  image_ref: string | null;
  base_sha: string | null;
  created_at: string;
  released_at: string | null;
  output_bytes: number;
  output_truncated: number;
}

export interface SandboxOutputRow {
  sandbox_id: string;
  seq: number;
  stream: SandboxOutputChunk['stream'];
  text: string;
  at: string;
}

export interface AppendSandboxOutputResult {
  seq: number;
  truncated: boolean;
  droppedBytes: number;
}

export interface SandboxOutputStats {
  bytes: number;
  chunks: number;
  lastSeq: number;
  truncated: boolean;
}

export interface ProjectSystemRow {
  id: string;
  project_id: string;
  kind: SystemKind;
  name: string;
  url: string;
  environment: string;
  account_label: string;
  how_to: string;
  read_only_confirmed: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectSystemPatch {
  kind?: SystemKind;
  name?: string;
  url?: string;
  environment?: string;
  accountLabel?: string;
  howTo?: string;
  readOnlyConfirmed?: boolean;
}

export interface SystemLoginRow {
  system_id: string;
  employee_id: string;
  state: SystemLoginState;
  checked_at: string;
}

export type DeployTargetClass = 'nonprod' | 'prod';

export interface DeployTargetRow {
  id: string;
  project_id: string;
  name: string;
  class: DeployTargetClass;
  trigger_json: string;
  watch_json: string;
  auto_approve: number;
  version: number;
}

export interface DeployTargetInput {
  id?: string;
  name: string;
  class: DeployTargetClass;
  trigger: unknown;
  watch: unknown;
  autoApprove?: boolean;
}

export interface ObservationRow {
  id: string;
  task_id: string;
  system_id: string;
  url: string;
  captured_at: string;
  screenshot_artifact_id: string | null;
  text_digest: string;
  text_bytes: number;
  text_path: string;
}

export interface ReleaseRow {
  id: string;
  task_id: string;
  target_id: string;
  sha: string;
  op_key: string;
  state: string;
  pipeline_id: string | null;
  observed_json: string;
  created_at: string;
  updated_at: string;
}

export type TeamMemberState = TeamMember['state'];
export type TeamTaskState = TeamTask['state'];
export type TeamTaskKind = TeamTask['kind'];

export interface TeamMemberRow {
  root_task_id: string;
  employee_id: string;
  role: TeamRole;
  member_task_id: string | null;
  state: TeamMemberState;
  joined_at: string;
  left_at: string | null;
}

export interface TeamMemberInput {
  employeeId: string;
  role: TeamRole;
  memberTaskId?: string | null;
  state: TeamMemberState;
  joinedAt?: string;
  leftAt?: string | null;
}

export interface TeamTaskRow {
  id: string;
  root_task_id: string;
  key: string;
  subject: string;
  description: string;
  owner_employee_id: string | null;
  state: TeamTaskState;
  blocked_by_json: string;
  write_scopes_json: string;
  kind: TeamTaskKind;
  revision: number;
}

export interface TeamHandoffRow {
  id: string;
  root_task_id: string;
  from_employee_id: string;
  to_employee_id: string;
  text: string;
  ref: string | null;
  at: string;
}

export interface MrCommentRow {
  id: string;
  task_id: string;
  delivery_version: number;
  finding_key: string;
  remote_note_id: string;
}

type SqlValue = string | number | bigint | null;

/** 收集非 `undefined` 的更新列，保持调用方给出的键顺序。 */
function assignments(entries: Array<[string, SqlValue | undefined]>): { sql: string; params: SqlValue[] } {
  const columns: string[] = [];
  const params: SqlValue[] = [];
  for (const [column, value] of entries) {
    if (value === undefined) continue;
    columns.push(`${column} = ?`);
    params.push(value);
  }
  return { sql: columns.join(', '), params };
}

/**
 * v3 常驻研发员工的存储存取层（技术方案第 4 章）。
 *
 * 只做存取与 CAS：闸门、状态机、提供方调用、脱敏与截断之外的业务规则属于 V3–V7。
 * Row 接口的字段与迁移 v7 的列名一一对应（snake_case）；写入方法接收 camelCase。
 */
export class V3Store {
  constructor(private readonly db: Db, private readonly now: () => string) {}

  // ---------------------------------------------------------------- 工位（workstations）

  /** 按 employee_id 幂等：首次插入，后续更新并把 version 加一。 */
  upsertWorkstation(input: {
    employeeId: string;
    provider: string;
    remoteRef: string;
    state: WorkstationState;
    spec?: unknown;
    lastSeenAt?: string | null;
    failureCode?: string | null;
  }): WorkstationRow {
    const at = this.now();
    this.db.run(
      `INSERT INTO workstations(employee_id, provider, remote_ref, state, spec_json, last_seen_at, failure_code, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(employee_id) DO UPDATE SET
         provider = excluded.provider, remote_ref = excluded.remote_ref, state = excluded.state,
         spec_json = excluded.spec_json, last_seen_at = excluded.last_seen_at,
         failure_code = excluded.failure_code, version = workstations.version + 1, updated_at = excluded.updated_at`,
      input.employeeId, input.provider, input.remoteRef, input.state, JSON.stringify(input.spec ?? {}),
      input.lastSeenAt ?? null, input.failureCode ?? null, at, at,
    );
    return this.mustWorkstation(input.employeeId);
  }

  getWorkstation(employeeId: string): WorkstationRow | undefined {
    return this.db.get<WorkstationRow>('SELECT * FROM workstations WHERE employee_id = ?', employeeId);
  }

  mustWorkstation(employeeId: string): WorkstationRow {
    const row = this.getWorkstation(employeeId);
    if (!row) throw new RdError(ErrorCodes.not_found, '工位不存在');
    return row;
  }

  listWorkstations(): WorkstationRow[] {
    return this.db.all<WorkstationRow>('SELECT * FROM workstations ORDER BY created_at, employee_id');
  }

  /** 乐观并发：`expectedVersion` 不匹配时抛 `version_conflict` 并带上当前版本。 */
  updateWorkstation(employeeId: string, expectedVersion: number, fields: WorkstationPatch): WorkstationRow {
    const patch = assignments([
      ['provider', fields.provider],
      ['remote_ref', fields.remoteRef],
      ['state', fields.state],
      ['spec_json', fields.spec === undefined ? undefined : JSON.stringify(fields.spec)],
      ['last_seen_at', fields.lastSeenAt],
      ['failure_code', fields.failureCode],
    ]);
    if (patch.sql === '') return this.mustWorkstation(employeeId);
    const result = this.db.run(
      `UPDATE workstations SET ${patch.sql}, version = version + 1, updated_at = ? WHERE employee_id = ? AND version = ?`,
      ...patch.params, this.now(), employeeId, expectedVersion,
    );
    if (!result.changes) {
      const current = this.getWorkstation(employeeId);
      if (!current) throw new RdError(ErrorCodes.not_found, '工位不存在');
      throw new RdError(ErrorCodes.version_conflict, '工位已变化，请刷新后重试', { currentVersion: current.version });
    }
    return this.mustWorkstation(employeeId);
  }

  // ---------------------------------------------------------------- 沙箱（sandboxes）

  insertSandbox(input: {
    id?: string;
    taskId: string;
    employeeId: string;
    purpose: SandboxPurpose;
    provider: string;
    remoteRef?: string | null;
    state: SandboxState;
    imageRef?: string | null;
    baseSha?: string | null;
  }): SandboxRow {
    const sandboxId = input.id ?? id('sbx');
    this.db.run(
      `INSERT INTO sandboxes(id, task_id, employee_id, purpose, provider, remote_ref, state, image_ref, base_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sandboxId, input.taskId, input.employeeId, input.purpose, input.provider,
      input.remoteRef ?? null, input.state, input.imageRef ?? null, input.baseSha ?? null, this.now(),
    );
    return this.mustSandbox(sandboxId);
  }

  getSandbox(sandboxId: string): SandboxRow | undefined {
    return this.db.get<SandboxRow>('SELECT * FROM sandboxes WHERE id = ?', sandboxId);
  }

  mustSandbox(sandboxId: string): SandboxRow {
    const row = this.getSandbox(sandboxId);
    if (!row) throw new RdError(ErrorCodes.not_found, '沙箱不存在');
    return row;
  }

  sandboxesForTask(taskId: string): SandboxRow[] {
    return this.db.all<SandboxRow>('SELECT * FROM sandboxes WHERE task_id = ? ORDER BY created_at, rowid', taskId);
  }

  /** 状态与回收字段的无条件更新（生命周期由调用方决定，不做状态机）。 */
  updateSandbox(sandboxId: string, fields: {
    state?: SandboxState;
    remoteRef?: string | null;
    releasedAt?: string | null;
    imageRef?: string | null;
    baseSha?: string | null;
    outputBytes?: number;
    outputTruncated?: boolean;
  }): SandboxRow {
    const patch = assignments([
      ['state', fields.state],
      ['remote_ref', fields.remoteRef],
      ['released_at', fields.releasedAt],
      ['image_ref', fields.imageRef],
      ['base_sha', fields.baseSha],
      ['output_bytes', fields.outputBytes],
      ['output_truncated', fields.outputTruncated === undefined ? undefined : fields.outputTruncated ? 1 : 0],
    ]);
    if (patch.sql !== '') this.db.run(`UPDATE sandboxes SET ${patch.sql} WHERE id = ?`, ...patch.params, sandboxId);
    return this.mustSandbox(sandboxId);
  }

  /** 调度器对账 / 孤儿回收：按状态列出沙箱。 */
  sandboxesInStates(states: readonly SandboxState[]): SandboxRow[] {
    if (states.length === 0) return [];
    const marks = states.map(() => '?').join(', ');
    return this.db.all<SandboxRow>(`SELECT * FROM sandboxes WHERE state IN (${marks}) ORDER BY created_at, rowid`, ...states);
  }

  // ---------------------------------------------------------------- 沙箱输出（sandbox_output）

  /**
   * 追加一条输出分片并维护总量上限（技术方案第 4 章）：
   * 累计 UTF-8 字节超过 `SANDBOX_OUTPUT_LIMIT_BYTES` 后，保留头部 256 KiB 与最新内容
   * （从最新一条向前累计到 `上限 - 256 KiB`），删除中间分片；`sandboxes.output_bytes`
   * 记录留存字节数，`output_truncated` 置 1。追加与裁剪在同一事务内完成。
   */
  appendSandboxOutput(input: { sandboxId: string; stream: SandboxOutputChunk['stream']; text: string }): AppendSandboxOutputResult {
    return this.db.tx(() => {
      const sandbox = this.mustSandbox(input.sandboxId);
      const seq = (this.db.get<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM sandbox_output WHERE sandbox_id = ?', input.sandboxId)?.seq ?? 0) + 1;
      this.db.run(
        'INSERT INTO sandbox_output(sandbox_id, seq, stream, text, at) VALUES (?, ?, ?, ?, ?)',
        input.sandboxId, seq, input.stream, input.text, this.now(),
      );
      const total = sandbox.output_bytes + Buffer.byteLength(input.text, 'utf8');
      if (total <= SANDBOX_OUTPUT_LIMIT_BYTES) {
        this.db.run('UPDATE sandboxes SET output_bytes = ? WHERE id = ?', total, input.sandboxId);
        return { seq, truncated: false, droppedBytes: 0 };
      }
      const tailBudget = SANDBOX_OUTPUT_LIMIT_BYTES - SANDBOX_OUTPUT_HEAD_BYTES;
      const tailStart = total - tailBudget;
      const rows = this.db.all<{ seq: number; text: string }>(
        'SELECT seq, text FROM sandbox_output WHERE sandbox_id = ? ORDER BY seq', input.sandboxId,
      );
      const retained = new Map<number, string>();
      const discarded: number[] = [];
      let offset = 0;
      for (const row of rows) {
        const size = Buffer.byteLength(row.text, 'utf8');
        const start = offset;
        const end = offset + size;
        offset = end;
        const headBytes = Math.max(0, Math.min(end, SANDBOX_OUTPUT_HEAD_BYTES) - start);
        const tailBytes = Math.max(0, end - Math.max(start, tailStart));
        if (headBytes === size || tailBytes === size) {
          retained.set(row.seq, row.text);
        } else if (headBytes > 0 && tailBytes > 0) {
          // 分片同时跨过头部和尾部边界：前缀与后缀都保留，中间部分丢弃。
          retained.set(row.seq, `${utf8Prefix(row.text, headBytes)}${utf8Suffix(row.text, tailBytes)}`);
        } else if (headBytes > 0) {
          retained.set(row.seq, utf8Prefix(row.text, headBytes));
        } else if (tailBytes > 0) {
          retained.set(row.seq, utf8Suffix(row.text, tailBytes));
        } else {
          discarded.push(row.seq);
        }
      }
      let retainedBytes = 0;
      for (const row of rows) {
        const text = retained.get(row.seq);
        if (text === undefined) continue;
        if (text !== row.text) {
          this.db.run('UPDATE sandbox_output SET text = ? WHERE sandbox_id = ? AND seq = ?', text, input.sandboxId, row.seq);
        }
        retainedBytes += Buffer.byteLength(text, 'utf8');
      }
      for (let start = 0; start < discarded.length; start += 400) {
        const chunk = discarded.slice(start, start + 400);
        this.db.run(
          `DELETE FROM sandbox_output WHERE sandbox_id = ? AND seq IN (${chunk.map(() => '?').join(', ')})`,
          input.sandboxId, ...chunk,
        );
      }
      this.db.run('UPDATE sandboxes SET output_bytes = ?, output_truncated = 1 WHERE id = ?', retainedBytes, input.sandboxId);
      return { seq, truncated: true, droppedBytes: total - retainedBytes };
    });
  }

  /** 按 seq 升序分页读取留存输出（`afterSeq` 为上一页最后一条的 seq）。 */
  sandboxOutput(sandboxId: string, afterSeq = 0, limit = SANDBOX_OUTPUT_PAGE_SIZE): SandboxOutputRow[] {
    const pageSize = Math.max(1, Math.min(Math.trunc(limit), SANDBOX_OUTPUT_MAX_PAGE_SIZE));
    return this.db.all<SandboxOutputRow>(
      'SELECT * FROM sandbox_output WHERE sandbox_id = ? AND seq > ? ORDER BY seq LIMIT ?',
      sandboxId, afterSeq, pageSize,
    );
  }

  /** 留存统计：字节数、分片数、最后一条 seq 与是否已截断。 */
  sandboxOutputStats(sandboxId: string): SandboxOutputStats {
    const sandbox = this.mustSandbox(sandboxId);
    let bytes = 0;
    let chunks = 0;
    let lastSeq = 0;
    for (const row of this.db.all<{ seq: number; text: string }>('SELECT seq, text FROM sandbox_output WHERE sandbox_id = ? ORDER BY seq', sandboxId)) {
      bytes += Buffer.byteLength(row.text, 'utf8');
      chunks += 1;
      lastSeq = row.seq;
    }
    return { bytes, chunks, lastSeq, truncated: Boolean(sandbox.output_truncated) };
  }

  // ---------------------------------------------------------------- 系统登记（project_systems）

  insertSystem(input: {
    id?: string;
    projectId: string;
    kind: SystemKind;
    name: string;
    url: string;
    environment: string;
    accountLabel: string;
    howTo: string;
    readOnlyConfirmed?: boolean;
  }): ProjectSystemRow {
    const systemId = input.id ?? id('sys');
    const at = this.now();
    this.db.run(
      `INSERT INTO project_systems(id, project_id, kind, name, url, environment, account_label, how_to, read_only_confirmed, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      systemId, input.projectId, input.kind, input.name, input.url, input.environment,
      input.accountLabel, input.howTo, input.readOnlyConfirmed ? 1 : 0, at, at,
    );
    return this.mustSystem(systemId);
  }

  getSystem(systemId: string): ProjectSystemRow | undefined {
    return this.db.get<ProjectSystemRow>('SELECT * FROM project_systems WHERE id = ?', systemId);
  }

  mustSystem(systemId: string): ProjectSystemRow {
    const row = this.getSystem(systemId);
    if (!row) throw new RdError(ErrorCodes.not_found, '系统登记不存在');
    return row;
  }

  systemsForProject(projectId: string): ProjectSystemRow[] {
    return this.db.all<ProjectSystemRow>('SELECT * FROM project_systems WHERE project_id = ? ORDER BY created_at, rowid', projectId);
  }

  updateSystem(systemId: string, expectedVersion: number, fields: ProjectSystemPatch): ProjectSystemRow {
    const patch = assignments([
      ['kind', fields.kind],
      ['name', fields.name],
      ['url', fields.url],
      ['environment', fields.environment],
      ['account_label', fields.accountLabel],
      ['how_to', fields.howTo],
      ['read_only_confirmed', fields.readOnlyConfirmed === undefined ? undefined : fields.readOnlyConfirmed ? 1 : 0],
    ]);
    if (patch.sql === '') return this.mustSystem(systemId);
    const result = this.db.run(
      `UPDATE project_systems SET ${patch.sql}, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      ...patch.params, this.now(), systemId, expectedVersion,
    );
    if (!result.changes) {
      const current = this.getSystem(systemId);
      if (!current) throw new RdError(ErrorCodes.not_found, '系统登记不存在');
      throw new RdError(ErrorCodes.version_conflict, '系统登记已变化，请刷新后重试', { currentVersion: current.version });
    }
    return this.mustSystem(systemId);
  }

  /** version 不匹配时抛 `version_conflict` 并带上当前版本。 */
  deleteSystem(systemId: string, expectedVersion: number): void {
    const result = this.db.run('DELETE FROM project_systems WHERE id = ? AND version = ?', systemId, expectedVersion);
    if (result.changes) return;
    const current = this.getSystem(systemId);
    if (!current) throw new RdError(ErrorCodes.not_found, '系统登记不存在');
    throw new RdError(ErrorCodes.version_conflict, '系统登记已变化，请刷新后重试', { currentVersion: current.version });
  }

  // ---------------------------------------------------------------- 登录状态（system_logins）

  setSystemLogin(input: { systemId: string; employeeId: string; state: SystemLoginState; checkedAt?: string }): SystemLoginRow {
    this.db.run(
      `INSERT INTO system_logins(system_id, employee_id, state, checked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(system_id, employee_id) DO UPDATE SET state = excluded.state, checked_at = excluded.checked_at`,
      input.systemId, input.employeeId, input.state, input.checkedAt ?? this.now(),
    );
    return this.systemLogin(input.systemId, input.employeeId)!;
  }

  systemLogin(systemId: string, employeeId: string): SystemLoginRow | undefined {
    return this.db.get<SystemLoginRow>(
      'SELECT * FROM system_logins WHERE system_id = ? AND employee_id = ?', systemId, employeeId,
    );
  }

  listSystemLogins(employeeId?: string): SystemLoginRow[] {
    if (employeeId === undefined) {
      return this.db.all<SystemLoginRow>('SELECT * FROM system_logins ORDER BY checked_at DESC, system_id');
    }
    return this.db.all<SystemLoginRow>(
      'SELECT * FROM system_logins WHERE employee_id = ? ORDER BY checked_at DESC, system_id', employeeId,
    );
  }

  // ---------------------------------------------------------------- 发布目标（deploy_targets）

  /** 整体替换项目下的发布环境清单：删旧建新，事务内完成。 */
  replaceDeployTargets(projectId: string, targets: readonly DeployTargetInput[]): DeployTargetRow[] {
    this.db.tx(() => {
      this.db.run('DELETE FROM deploy_targets WHERE project_id = ?', projectId);
      for (const target of targets) {
        this.db.run(
          `INSERT INTO deploy_targets(id, project_id, name, class, trigger_json, watch_json, auto_approve, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          target.id ?? id('dt'), projectId, target.name, target.class,
          JSON.stringify(target.trigger ?? {}), JSON.stringify(target.watch ?? {}), target.autoApprove ? 1 : 0,
        );
      }
    });
    return this.deployTargets(projectId);
  }

  deployTargets(projectId: string): DeployTargetRow[] {
    return this.db.all<DeployTargetRow>('SELECT * FROM deploy_targets WHERE project_id = ? ORDER BY name, id', projectId);
  }

  getDeployTarget(targetId: string): DeployTargetRow | undefined {
    return this.db.get<DeployTargetRow>('SELECT * FROM deploy_targets WHERE id = ?', targetId);
  }

  // ---------------------------------------------------------------- 观察（observations）

  insertObservation(input: {
    id?: string;
    taskId: string;
    systemId: string;
    url: string;
    capturedAt?: string;
    screenshotArtifactId?: string | null;
    textDigest: string;
    textBytes: number;
    textPath: string;
  }): ObservationRow {
    const observationId = input.id ?? id('obs');
    this.db.run(
      `INSERT INTO observations(id, task_id, system_id, url, captured_at, screenshot_artifact_id, text_digest, text_bytes, text_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      observationId, input.taskId, input.systemId, input.url, input.capturedAt ?? this.now(),
      input.screenshotArtifactId ?? null, input.textDigest, input.textBytes, input.textPath,
    );
    return this.mustObservation(observationId);
  }

  getObservation(observationId: string): ObservationRow | undefined {
    return this.db.get<ObservationRow>('SELECT * FROM observations WHERE id = ?', observationId);
  }

  mustObservation(observationId: string): ObservationRow {
    const row = this.getObservation(observationId);
    if (!row) throw new RdError(ErrorCodes.not_found, '观察记录不存在');
    return row;
  }

  observationsForTask(taskId: string): ObservationRow[] {
    return this.db.all<ObservationRow>('SELECT * FROM observations WHERE task_id = ? ORDER BY captured_at, rowid', taskId);
  }

  deleteObservationsForTask(taskId: string): number {
    return this.db.run('DELETE FROM observations WHERE task_id = ?', taskId).changes;
  }

  // ---------------------------------------------------------------- 发布记录（releases）

  /** `op_key` 全局唯一：重复插入抛 `conflict`，避免重复触发流水线。 */
  insertRelease(input: {
    id?: string;
    taskId: string;
    targetId: string;
    sha: string;
    opKey: string;
    state: string;
    pipelineId?: string | null;
    observed?: unknown;
  }): ReleaseRow {
    const releaseId = input.id ?? id('rel');
    const at = this.now();
    this.db.tx(() => {
      if (this.releaseByOpKey(input.opKey)) {
        throw new RdError(ErrorCodes.conflict, '发布记录已存在', { opKey: input.opKey });
      }
      this.db.run(
        `INSERT INTO releases(id, task_id, target_id, sha, op_key, state, pipeline_id, observed_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        releaseId, input.taskId, input.targetId, input.sha, input.opKey, input.state,
        input.pipelineId ?? null, JSON.stringify(input.observed ?? {}), at, at,
      );
    });
    return this.mustRelease(releaseId);
  }

  releaseByOpKey(opKey: string): ReleaseRow | undefined {
    return this.db.get<ReleaseRow>('SELECT * FROM releases WHERE op_key = ?', opKey);
  }

  getRelease(releaseId: string): ReleaseRow | undefined {
    return this.db.get<ReleaseRow>('SELECT * FROM releases WHERE id = ?', releaseId);
  }

  mustRelease(releaseId: string): ReleaseRow {
    const row = this.getRelease(releaseId);
    if (!row) throw new RdError(ErrorCodes.not_found, '发布记录不存在');
    return row;
  }

  updateRelease(releaseId: string, fields: { state?: string; pipelineId?: string | null; observed?: unknown }): ReleaseRow {
    const patch = assignments([
      ['state', fields.state],
      ['pipeline_id', fields.pipelineId],
      ['observed_json', fields.observed === undefined ? undefined : JSON.stringify(fields.observed)],
    ]);
    if (patch.sql !== '') {
      this.db.run(`UPDATE releases SET ${patch.sql}, updated_at = ? WHERE id = ?`, ...patch.params, this.now(), releaseId);
    }
    return this.mustRelease(releaseId);
  }

  releasesForTask(taskId: string): ReleaseRow[] {
    return this.db.all<ReleaseRow>('SELECT * FROM releases WHERE task_id = ? ORDER BY created_at, rowid', taskId);
  }

  // ---------------------------------------------------------------- 团队（team_members / team_tasks / team_handoffs）

  /** 整体替换根工作项的成员名单。 */
  setTeamMembers(rootTaskId: string, members: readonly TeamMemberInput[]): TeamMemberRow[] {
    this.db.tx(() => {
      this.db.run('DELETE FROM team_members WHERE root_task_id = ?', rootTaskId);
      const at = this.now();
      for (const member of members) {
        this.db.run(
          `INSERT INTO team_members(root_task_id, employee_id, role, member_task_id, state, joined_at, left_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          rootTaskId, member.employeeId, member.role, member.memberTaskId ?? null, member.state,
          member.joinedAt ?? at, member.leftAt ?? null,
        );
      }
    });
    return this.teamMembers(rootTaskId);
  }

  teamMembers(rootTaskId: string): TeamMemberRow[] {
    return this.db.all<TeamMemberRow>('SELECT * FROM team_members WHERE root_task_id = ? ORDER BY joined_at, employee_id', rootTaskId);
  }

  updateTeamMember(rootTaskId: string, employeeId: string, fields: {
    role?: TeamRole;
    memberTaskId?: string | null;
    state?: TeamMemberState;
    leftAt?: string | null;
  }): TeamMemberRow {
    const patch = assignments([
      ['role', fields.role],
      ['member_task_id', fields.memberTaskId],
      ['state', fields.state],
      ['left_at', fields.leftAt],
    ]);
    if (patch.sql !== '') {
      this.db.run(`UPDATE team_members SET ${patch.sql} WHERE root_task_id = ? AND employee_id = ?`, ...patch.params, rootTaskId, employeeId);
    }
    const row = this.db.get<TeamMemberRow>('SELECT * FROM team_members WHERE root_task_id = ? AND employee_id = ?', rootTaskId, employeeId);
    if (!row) throw new RdError(ErrorCodes.not_found, '团队成员不存在');
    return row;
  }

  insertTeamTask(input: {
    id?: string;
    rootTaskId: string;
    key: string;
    subject: string;
    description: string;
    ownerEmployeeId?: string | null;
    state: TeamTaskState;
    blockedBy?: string[];
    writeScopes?: string[];
    kind: TeamTaskKind;
  }): TeamTaskRow {
    const taskId = input.id ?? id('tt');
    this.db.run(
      `INSERT INTO team_tasks(id, root_task_id, key, subject, description, owner_employee_id, state, blocked_by_json, write_scopes_json, kind, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      taskId, input.rootTaskId, input.key, input.subject, input.description, input.ownerEmployeeId ?? null,
      input.state, JSON.stringify(input.blockedBy ?? []), JSON.stringify(input.writeScopes ?? []), input.kind,
    );
    return this.mustTeamTask(taskId);
  }

  getTeamTask(taskId: string): TeamTaskRow | undefined {
    return this.db.get<TeamTaskRow>('SELECT * FROM team_tasks WHERE id = ?', taskId);
  }

  mustTeamTask(taskId: string): TeamTaskRow {
    const row = this.getTeamTask(taskId);
    if (!row) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
    return row;
  }

  teamTasks(rootTaskId: string): TeamTaskRow[] {
    return this.db.all<TeamTaskRow>('SELECT * FROM team_tasks WHERE root_task_id = ? ORDER BY rowid', rootTaskId);
  }

  /** revision 乐观并发：不匹配时抛 `version_conflict` 并带上当前 revision。 */
  updateTeamTask(taskId: string, expectedRevision: number, fields: {
    subject?: string;
    description?: string;
    ownerEmployeeId?: string | null;
    state?: TeamTaskState;
    blockedBy?: string[];
    writeScopes?: string[];
    kind?: TeamTaskKind;
  }): TeamTaskRow {
    const patch = assignments([
      ['subject', fields.subject],
      ['description', fields.description],
      ['owner_employee_id', fields.ownerEmployeeId],
      ['state', fields.state],
      ['blocked_by_json', fields.blockedBy === undefined ? undefined : JSON.stringify(fields.blockedBy)],
      ['write_scopes_json', fields.writeScopes === undefined ? undefined : JSON.stringify(fields.writeScopes)],
      ['kind', fields.kind],
    ]);
    if (patch.sql === '') return this.mustTeamTask(taskId);
    const result = this.db.run(
      `UPDATE team_tasks SET ${patch.sql}, revision = revision + 1 WHERE id = ? AND revision = ?`,
      ...patch.params, taskId, expectedRevision,
    );
    if (!result.changes) {
      const current = this.getTeamTask(taskId);
      if (!current) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
      throw new RdError(ErrorCodes.version_conflict, '团队任务已变化，请刷新后重试', { currentRevision: current.revision });
    }
    return this.mustTeamTask(taskId);
  }

  insertTeamHandoff(input: {
    id?: string;
    rootTaskId: string;
    fromEmployeeId: string;
    toEmployeeId: string;
    text: string;
    ref?: string | null;
    at?: string;
  }): TeamHandoffRow {
    const handoffId = input.id ?? id('th');
    this.db.run(
      `INSERT INTO team_handoffs(id, root_task_id, from_employee_id, to_employee_id, text, ref, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      handoffId, input.rootTaskId, input.fromEmployeeId, input.toEmployeeId, input.text,
      input.ref ?? null, input.at ?? this.now(),
    );
    return this.db.get<TeamHandoffRow>('SELECT * FROM team_handoffs WHERE id = ?', handoffId)!;
  }

  teamHandoffs(rootTaskId: string): TeamHandoffRow[] {
    return this.db.all<TeamHandoffRow>('SELECT * FROM team_handoffs WHERE root_task_id = ? ORDER BY at, rowid', rootTaskId);
  }

  // ---------------------------------------------------------------- 评审评论幂等（mr_comments）

  /** 同一 `(task_id, delivery_version, finding_key)` 只写一条远端评论，重复调用返回已有行。 */
  insertMrComment(input: { id?: string; taskId: string; deliveryVersion: number; findingKey: string; remoteNoteId: string }): MrCommentRow {
    return this.db.tx(() => {
      const existing = this.db.get<MrCommentRow>(
        'SELECT * FROM mr_comments WHERE task_id = ? AND delivery_version = ? AND finding_key = ?',
        input.taskId, input.deliveryVersion, input.findingKey,
      );
      if (existing) return existing;
      const commentId = input.id ?? id('mrc');
      this.db.run(
        'INSERT INTO mr_comments(id, task_id, delivery_version, finding_key, remote_note_id) VALUES (?, ?, ?, ?, ?)',
        commentId, input.taskId, input.deliveryVersion, input.findingKey, input.remoteNoteId,
      );
      return this.db.get<MrCommentRow>('SELECT * FROM mr_comments WHERE id = ?', commentId)!;
    });
  }

  mrComments(taskId: string, deliveryVersion: number): MrCommentRow[] {
    return this.db.all<MrCommentRow>(
      'SELECT * FROM mr_comments WHERE task_id = ? AND delivery_version = ? ORDER BY rowid', taskId, deliveryVersion,
    );
  }
}
