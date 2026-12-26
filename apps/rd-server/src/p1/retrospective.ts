import { log } from '../log';
import { measureCall } from '../operations-metrics';
import { createHash, randomUUID } from 'node:crypto';
import { DeliveryEventV1, ErrorCodes, FailureRetrospectiveAnalysis, RdError } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { ChatRuntime } from '../chat/service';
import type { Db } from '../db';
import { KnowledgeStore } from '../knowledge-store';
import { verifyDecisionEvent } from './growth';
import { canUseGrowth, growthText, recordGrowthActivity } from './growth-support';
import { failureEvidenceEligible } from './failure-retrospective';
import {
  buildRetrospectiveRound, RETROSPECTIVE_PROMPT_VERSION, RETROSPECTIVE_SYSTEM_PROMPT,
  buildFailureRetrospectivePrompt, FAILURE_RETROSPECTIVE_PROMPT_VERSION, type FailureRetrospectiveInput, type RetrospectiveInput,
} from './retrospective-prompt';

/** 运行一次复盘回合：输入提示词，输出模型原文。零工具、只允许一次模型调用。 */
export interface RetrospectiveRuntime {
  run(input: { prompt: string; signal: AbortSignal }): Promise<string>;
}

const MAX_OUTPUT_CHARS = 32_000;
const LEASE_MS = 5 * 60_000;
const RUN_TIMEOUT_MS = 120_000;
const RETRY_DELAY_MS = 60_000;
const MAX_ATTEMPTS = 2;

/** 包装对话运行时：随机 UUID 作 chatId，收集增量，finally 清掉运行目录。 */
export class ChatRetrospectiveRuntime implements RetrospectiveRuntime {
  constructor(private readonly chat: ChatRuntime) {}

  async run({ prompt, signal }: { prompt: string; signal: AbortSignal }): Promise<string> {
    const chatId = randomUUID();
    let output = '';
    try {
      await this.chat.run({ chatId, text: prompt, signal, system: RETROSPECTIVE_SYSTEM_PROMPT,
        emit: (delta) => { if (output.length < MAX_OUTPUT_CHARS) output = (output + delta).slice(0, MAX_OUTPUT_CHARS); } });
      return output;
    } finally {
      try { await this.chat.removeHistory?.(chatId); } catch { /* 运行目录清理失败不影响结果 */ }
    }
  }
}

/** 测试用：按队列返回固定 JSON、或抛出指定错误；记录每次提示词。 */
export class FakeRetrospectiveRuntime implements RetrospectiveRuntime {
  readonly inputs: string[] = [];
  constructor(private readonly responses: Array<string | Error> = []) {}

  async run(input: { prompt: string; signal: AbortSignal }): Promise<string> {
    this.inputs.push(input.prompt);
    const next = this.responses.shift();
    if (next === undefined) return JSON.stringify({ lessons: [] });
    if (next instanceof Error) throw next;
    return next;
  }
}

const RetrospectiveOutput = z.strictObject({
  lessons: z.array(z.strictObject({
    text: z.string().min(1).max(500),
    scope: z.enum(['project', 'employee']),
    // 兼容旧输出，但缺少证据和评估的输出只能进入待补证记录。
    category: z.enum(['rule', 'coding', 'description']).optional(),
    evidence: z.array(z.string().min(1).max(40)).max(10).optional(),
    futureValue: z.strictObject({ score: z.number().min(0).max(1), why: z.string().min(1).max(200) }).optional(),
    conflictsWith: z.number().int().positive().nullable().optional(),
  })).max(3),
});

const FailureRetrospectiveOutput = z.strictObject({
  analysis: FailureRetrospectiveAnalysis,
  lessons: z.array(z.strictObject({ text: z.string().min(1).max(500), scope: z.enum(['project','employee']),
    category: z.enum(['rule','coding','description','execution']), confidence: z.number().min(0).max(1),
    basis: z.enum(['observed_ineffective','supported_prevention']), evidence: z.array(z.string().min(1).max(40)).min(1).max(10),
    futureValue: z.strictObject({ score: z.number().min(0).max(1), why: z.string().min(1).max(200) }),
    conflictsWith: z.number().int().positive().nullable(), })).max(3),
});
type FailureOutput = z.infer<typeof FailureRetrospectiveOutput>;
export type RetrospectiveLesson = z.infer<typeof RetrospectiveOutput>['lessons'][number] | FailureOutput['lessons'][number];
interface RoundSources {
  employeeId: string;
  existing: Array<{ id: string; version: number; text: string }>;
  delivery?: RetrospectiveInput;
}

/** 帮助评分达到这个值才生成记忆（决定：0.6）；低于它的经验只记录在成长动态里。 */
export const LEARNING_REMEMBER_THRESHOLD = 0.6;
const FAILURE_CONFIDENCE_THRESHOLD = 0.7;

/** 证据只能引用本轮提示里真实存在的部分。 */
function evidenceExists(ref: string, input: RetrospectiveInput | undefined): boolean {
  if (!input) return false;
  if (ref === 'decision') return true;
  if (ref === 'plan') return Boolean(input.plan && (input.plan.stages.length || input.plan.acceptance.length || input.plan.allowedPaths.length));
  if (ref === 'files') return input.changedFiles !== null && input.changedFiles.length > 0;
  const comment = /^comment:(\d+)$/.exec(ref);
  return comment ? Number(comment[1]) >= 1 && Number(comment[1]) <= input.comments.length : false;
}

export function parseFailureRetrospectiveOutput(raw: string, input: FailureRetrospectiveInput): FailureOutput {
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('invalid_output');
  const output = FailureRetrospectiveOutput.parse(JSON.parse(raw.slice(start, end + 1)));
  const references = (refs: string[]) => refs.filter(ref => input.facts.some(fact => fact.ref === ref));
  const hasFailure = (refs: string[]) => refs.some(ref => input.facts.some(fact => fact.ref === ref && fact.failed));
  const analysis = { ...output.analysis, symptom: growthText(output.analysis.symptom) || '未能确认错误现象', possibleCause: growthText(output.analysis.possibleCause) || '未能确认原因',
    hypothesis: output.analysis.hypothesis ? growthText(output.analysis.hypothesis) : null, evidence: references(output.analysis.evidence) };
  if (!hasFailure(analysis.evidence) || analysis.evidence.length !== output.analysis.evidence.length) {
    analysis.category = 'unknown'; analysis.confidence = 0;
    analysis.possibleCause = '证据不足，暂不能确定失败原因'; analysis.hypothesis = null;
  }
  const lessons = analysis.confidence >= FAILURE_CONFIDENCE_THRESHOLD && !['infrastructure','unknown'].includes(analysis.category)
    ? output.lessons.filter(lesson => lesson.confidence >= FAILURE_CONFIDENCE_THRESHOLD && lesson.evidence.every(ref => references([ref]).length)
      && hasFailure(lesson.evidence)).map(lesson => ({ ...lesson, futureValue: { ...lesson.futureValue, why: growthText(lesson.futureValue.why) || '待确认' } })) : [];
  return { analysis, lessons };
}

/** 解析模型输出：取第一个 { 到最后一个 } 之间的内容再严格校验。 */
export function parseRetrospectiveOutput(raw: string): RetrospectiveLesson[] {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('invalid_output');
  let parsed: unknown;
  try { parsed = JSON.parse(raw.slice(start, end + 1)); } catch { throw new Error('invalid_output'); }
  const result = RetrospectiveOutput.safeParse(parsed);
  if (!result.success) throw new Error('invalid_output');
  return result.data.lessons;
}

type RetrospectiveState = 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped';

interface RetrospectiveRow {
  event_id: string;
  project_id: string;
  task_id: string;
  delivery_version: number | null;
  review_id: string | null;
  decision: 'accept' | 'reject' | 'failure';
  run_id?: string | null;
  state: RetrospectiveState;
  reason_code: string | null;
  attempts: number;
  lease_until: string | null;
  next_attempt_at: string | null;
  input_hash: string | null;
  memory_ids_json: string;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
  goal: string;
  employee_id: string;
  task_kind: string;
  work_kind: string | null;
}

interface ReviewRow {
  id: string;
  task_id: string;
  employee_id: string;
  delivery_version: number;
  evidence_id: string | null;
  decision: string;
  comment: string;
  decided_at: string;
}

export interface P1RetrospectiveOptions {
  now?: () => string;
  /** 由装配方注入（包装 Store.event）；测试可注入收集器。 */
  emitEvent?: (event: { taskId: string; runId: string | null; type: string; payload: unknown }) => void;
}

/**
 * 交付后复盘（F4）：事件进队（同步、短事务）与模型回合（异步、一次一条）。
 * 任何失败都不改变工作项、交付与审阅状态。
 */
export class P1Retrospectives {
  private readonly knowledge: KnowledgeStore;
  private readonly now: () => string;

  constructor(private readonly db: Db, private readonly runtime: RetrospectiveRuntime | undefined,
    private readonly options: P1RetrospectiveOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.knowledge = new KnowledgeStore(db, this.now);
  }

  /** 扫描尚未处理的交付决定，写入 queued 或 skipped。同步、短事务。 */
  enqueue(limit = 50): { queued: number; skipped: number } {
    return this.db.tx(() => {
      const at = this.now();
      const events = this.db.all<{ event_id: string; project_id: string; task_id: string; kind: string; envelope_json: string }>(`
        SELECT e.event_id,e.project_id,e.task_id,e.kind,e.envelope_json FROM p1_domain_events e
        LEFT JOIN p1_retrospectives r ON r.event_id=e.event_id
        WHERE (e.kind IN ('delivery.accepted','delivery.rejected') OR (e.kind='task.failed' AND json_valid(e.envelope_json)
          AND json_extract(e.envelope_json,'$.payload.failure.runId') IS NOT NULL)) AND r.event_id IS NULL
        ORDER BY e.cursor LIMIT ?`, limit);
      let queued = 0;
      let skipped = 0;
      for (const record of events) {
        let event: DeliveryEventV1;
        try { event = DeliveryEventV1.parse(JSON.parse(record.envelope_json)); } catch { skipped += 1; continue; }
        if (event.kind === 'task.failed') {
          const snapshot = event.payload.failure;
          if (!snapshot) continue;
          const task = this.db.get<TaskRow & { project_id: string }>('SELECT * FROM tasks WHERE id=?', event.taskId);
          const run = this.db.get<{ id: string }>("SELECT id FROM runs WHERE id=? AND task_id=? AND status='failed' AND ended_at=?", snapshot.runId, event.taskId, event.occurredAt);
          if (!task || !run || task.project_id !== event.projectId) { skipped += 1; continue; }
          const settings = this.projectSettings(event.projectId);
          const reason = !settings.enabled || !settings.enabledAt || event.occurredAt < settings.enabledAt ? 'disabled'
            : !failureEvidenceEligible(event) ? 'insufficient_failure_evidence' : !this.runtime ? 'runtime_unavailable' : null;
          const inserted = this.db.run(`INSERT OR IGNORE INTO p1_retrospectives(event_id,project_id,task_id,delivery_version,review_id,decision,state,
            reason_code,attempts,next_attempt_at,created_at,updated_at,run_id) VALUES (?,?,?,NULL,NULL,'failure',?,?,0,?,?,?,?)`,
            event.eventId, event.projectId, event.taskId, reason ? 'skipped' : 'queued', reason, reason ? null : at, at, at, snapshot.runId);
          if (inserted.changes) { if (reason) skipped += 1; else queued += 1; }
          continue;
        }
        // 表上有 reviews 外键；没有审阅记录的事件无法落 skipped 行，只计数（下一轮仍会看到，代价很小）。
        const decisionId = (event.payload as { decisionId?: string }).decisionId;
        if (!decisionId) { skipped += 1; continue; }
        const review = this.db.get<{ id: string; task_id: string; delivery_version: number }>(
          'SELECT id,task_id,delivery_version FROM reviews WHERE id=?', decisionId);
        if (!review) { skipped += 1; continue; }
        const reason = this.skipReason(event, review, at);
        const decision = event.kind === 'delivery.accepted' ? 'accept' : 'reject';
        const state = reason ? 'skipped' : 'queued';
        const inserted = this.db.run(`
          INSERT OR IGNORE INTO p1_retrospectives(event_id,project_id,task_id,delivery_version,review_id,decision,state,
            reason_code,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,0,?,?,?)`,
        event.eventId, event.projectId, event.taskId, event.deliveryVersion, review.id, decision, state,
        reason, reason ? null : at, at, at);
        if (!inserted.changes) continue;
        if (reason) skipped += 1; else queued += 1;
      }
      return { queued, skipped };
    });
  }

  private skipReason(event: DeliveryEventV1, review: { task_id: string; delivery_version: number }, at: string): string | null {
    if (!this.runtime) return 'runtime_unavailable';
    const settings = this.projectSettings(event.projectId);
    if (!settings.enabled || !settings.enabledAt || event.occurredAt < settings.enabledAt) return 'disabled';
    const task = this.db.get<TaskRow>('SELECT goal,employee_id,task_kind,work_kind FROM tasks WHERE id=?', event.taskId);
    if (!task) return 'invalid_event';
    const workKind = task.work_kind ?? (task.task_kind === 'review' ? 'review' : 'code');
    if (workKind !== 'code') return 'unsupported_kind';
    try { verifyDecisionEvent(this.db, event.eventId); } catch { return 'invalid_event'; }
    void review; void at;
    return null;
  }

  private projectSettings(projectId: string): { enabled: boolean; enabledAt: string | null } {
    const row = this.db.get<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id=?', projectId);
    const raw = JSON.parse(row?.settings_json || '{}') as { retrospective?: { enabled?: boolean; enabledAt?: string | null } };
    return { enabled: raw.retrospective?.enabled === true, enabledAt: raw.retrospective?.enabledAt ?? null };
  }

  private stillEnabled(row: RetrospectiveRow): boolean {
    const setting = this.projectSettings(row.project_id);
    if (!setting.enabled || !setting.enabledAt) return false;
    const task = this.db.get<{ employee_id: string }>(`SELECT employee_id FROM tasks
      WHERE id=? AND project_id=? AND deleted_at IS NULL`, row.task_id, row.project_id);
    if (!task || !canUseGrowth(this.db, row.project_id, task.employee_id)) return false;
    // An opt-out invalidates old queued work even when learning has since been turned on again.
    const source = row.decision === 'failure'
      ? this.db.get<{ at: string | null }>('SELECT ended_at AS at FROM runs WHERE id=? AND task_id=?', row.run_id ?? null, row.task_id)
      : this.db.get<{ at: string | null }>('SELECT decided_at AS at FROM reviews WHERE id=? AND task_id=?', row.review_id, row.task_id);
    return Boolean(source?.at && source.at >= setting.enabledAt);
  }

  /** 一次最多处理一条：认领（带租约）→ 组装输入 → 一次模型调用 → 解析 → 短事务写入。 */
  async drain(): Promise<{ processed: number }> {
    if (!this.runtime) return { processed: 0 };
    const claimed = this.claim();
    if (!claimed) return { processed: 0 };
    if (!this.stillEnabled(claimed.row)) {
      this.db.run(`UPDATE p1_retrospectives SET state='skipped', reason_code='disabled', lease_until=NULL, updated_at=?
        WHERE event_id=? AND state='running' AND attempts=?`, this.now(), claimed.row.event_id, claimed.attempts);
      return { processed: 1 };
    }
    let prompt: string;
    let failureInput: FailureRetrospectiveInput | undefined;
    let sources: RoundSources;
    try {
      if (claimed.row.decision === 'failure') {
        const { input, employeeId, existing } = this.collectFailure(claimed.row);
        const built = buildFailureRetrospectivePrompt(input);
        prompt = built.prompt;
        failureInput = built.input;
        sources = { employeeId, existing: existing.slice(0, built.input.existingLessons.length) };
      } else {
        const { input, employeeId, existing } = this.collect(claimed.row);
        const built = buildRetrospectiveRound(input);
        prompt = built.prompt;
        sources = { employeeId, existing: existing.slice(0, built.input.existingLessons.length), delivery: built.input };
      }
    } catch { return this.fail(claimed, 'invalid_input'); }
    const inputHash = 'sha256:' + createHash('sha256').update(prompt).digest('hex');
    this.db.run('UPDATE p1_retrospectives SET input_hash=?, updated_at=? WHERE event_id=? AND state=?',
      inputHash, this.now(), claimed.row.event_id, 'running');
    let output: string;
    try {
      output = await measureCall(this.db, 'retrospective', () => this.runtime!.run({ prompt, signal: AbortSignal.timeout(RUN_TIMEOUT_MS) }));
    } catch (error) {
      const timeout = (error as { name?: string })?.name === 'TimeoutError' || (error as { name?: string })?.name === 'AbortError';
      return this.fail(claimed, timeout ? 'runtime_timeout' : 'runtime_failed');
    }
    let lessons: RetrospectiveLesson[];
    let failure: FailureOutput | undefined;
    try {
      if (failureInput) { failure = parseFailureRetrospectiveOutput(output, failureInput); lessons = failure.lessons; }
      else lessons = parseRetrospectiveOutput(output);
    } catch { return this.fail(claimed, 'invalid_output'); }
    return this.finish(claimed, lessons, sources, failure);
  }

  private claim(): { row: RetrospectiveRow; attempts: number } | undefined {
    return this.db.tx(() => {
      const at = this.now();
      this.db.run(`UPDATE p1_retrospectives SET state='failed', reason_code='interrupted', lease_until=NULL, updated_at=?
        WHERE state='running' AND lease_until IS NOT NULL AND lease_until < ? AND attempts >= ?`, at, at, MAX_ATTEMPTS);
      const row = this.db.get<RetrospectiveRow>(`SELECT * FROM p1_retrospectives WHERE
        (state='queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
        OR (state='running' AND lease_until IS NOT NULL AND lease_until < ? AND attempts < ?)
        ORDER BY COALESCE(next_attempt_at, created_at), created_at LIMIT 1`, at, at, MAX_ATTEMPTS);
      if (!row) return undefined;
      const lease = new Date(Date.parse(at) + LEASE_MS).toISOString();
      const updated = this.db.run(`UPDATE p1_retrospectives SET state='running', attempts=attempts+1, lease_until=?, updated_at=?
        WHERE event_id=? AND (state='queued' OR (state='running' AND attempts < ?))`, lease, at, row.event_id, MAX_ATTEMPTS);
      if (!updated.changes) return undefined;
      return { row, attempts: row.attempts + 1 };
    });
  }

  private previousLessons(projectId: string, employeeId: string) {
    return this.db.all<{ id: string; version: number; text: string }>(`SELECT id,version,text FROM memories
      WHERE origin_project_id=? AND state IN ('active','proposed') AND purge_pending=0
        AND ((scope='project' AND scope_ref=?) OR (scope='employee' AND scope_ref=?))
      ORDER BY updated_at DESC,id DESC LIMIT 20`, projectId, projectId, employeeId);
  }

  private collectFailure(row: RetrospectiveRow) {
    const envelope = this.db.get<{ envelope_json: string }>('SELECT envelope_json FROM p1_domain_events WHERE event_id=?', row.event_id);
    const event = DeliveryEventV1.parse(JSON.parse(envelope?.envelope_json ?? '{}'));
    if (event.kind !== 'task.failed' || !event.payload.failure || event.payload.failure.runId !== row.run_id ||
        !failureEvidenceEligible(event) || event.taskId !== row.task_id || event.projectId !== row.project_id) throw new Error('invalid_failure_source');
    const snapshot = event.payload.failure;
    const task = this.db.get<TaskRow>('SELECT goal,employee_id,task_kind,work_kind FROM tasks WHERE id=? AND project_id=?', row.task_id, row.project_id);
    if (!task || task.employee_id !== snapshot.employeeId) throw new Error('failure_employee_changed');
    const existing = this.previousLessons(row.project_id, snapshot.employeeId);
    const input: FailureRetrospectiveInput = { goal: snapshot.goal, checkpoint: snapshot.checkpoint, reasonCode: event.payload.reasonCode,
      facts: snapshot.facts, existingLessons: existing.map(item => growthText(item.text)) };
    return { input, employeeId: snapshot.employeeId, existing };
  }

  private collect(row: RetrospectiveRow) {
    const task = this.db.get<TaskRow>('SELECT goal,employee_id,task_kind,work_kind FROM tasks WHERE id=? AND project_id=?', row.task_id, row.project_id);
    const review = this.db.get<ReviewRow>('SELECT * FROM reviews WHERE id=? AND task_id=?', row.review_id, row.task_id);
    if (!task || !review || row.decision === 'failure') throw new RdError(ErrorCodes.conflict, '复盘输入缺失');
    const evidence = review.evidence_id
      ? this.db.get<{ plan_version_id: string | null }>('SELECT plan_version_id FROM evidence WHERE id=?', review.evidence_id)
      : undefined;
    const plan = evidence?.plan_version_id
      ? this.db.get<{ stages_json: string; acceptance_json: string; allowed_paths_json: string }>(
        'SELECT stages_json,acceptance_json,allowed_paths_json FROM plan_versions WHERE id=?', evidence.plan_version_id)
      : undefined;
    const comments = this.db.all<{ path: string; line: number; text: string }>(`
      SELECT path,line,text FROM p1_delivery_comments
      WHERE project_id=? AND task_id=? AND delivery_version=? AND (review_id=? OR review_id IS NULL)
      ORDER BY id LIMIT 20`, row.project_id, row.task_id, row.delivery_version, row.review_id);
    const artifact = this.db.get<{ data_json: string }>(`
      SELECT data_json FROM artifacts WHERE task_id=? AND kind='coding_delivery' AND delivery_version=?
      ORDER BY rowid DESC LIMIT 1`, row.task_id, row.delivery_version);
    const changedFiles = this.changedFiles(artifact?.data_json);
    const existing = this.previousLessons(row.project_id, task.employee_id);
    const input: RetrospectiveInput = {
      goal: task.goal,
      plan: plan ? {
        stages: (JSON.parse(plan.stages_json) as Array<{ name?: unknown }>).map((stage) => String(stage?.name ?? '')).filter(Boolean),
        acceptance: JSON.parse(plan.acceptance_json) as string[],
        allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
      } : null,
      decision: { kind: row.decision, comment: review.comment },
      comments,
      changedFiles,
      existingLessons: existing.map(({ text }) => growthText(text)),
    };
    return { input, employeeId: task.employee_id, existing };
  }

  private changedFiles(dataJson: string | undefined): RetrospectiveInput['changedFiles'] {
    if (!dataJson) return null;
    try {
      const data = JSON.parse(dataJson) as {
        codingArtifacts?: { status?: string; files?: Array<{ path?: unknown; additions?: unknown; deletions?: unknown; binary?: unknown }> };
      };
      const artifacts = data.codingArtifacts;
      if (!artifacts || artifacts.status === 'unavailable' || !Array.isArray(artifacts.files)) return null;
      return artifacts.files.slice(0, 50).map((file) => ({
        path: String(file.path ?? ''),
        additions: typeof file.additions === 'number' ? file.additions : null,
        deletions: typeof file.deletions === 'number' ? file.deletions : null,
        binary: file.binary === true || file.additions === null || file.deletions === null,
      })).filter((file) => file.path);
    } catch { return null; }
  }

  private finish(claimed: { row: RetrospectiveRow; attempts: number }, lessons: RetrospectiveLesson[], sources: RoundSources, failure?: FailureOutput): { processed: number } {
    return this.db.tx(() => {
      const row = this.db.get<RetrospectiveRow>('SELECT * FROM p1_retrospectives WHERE event_id=?', claimed.row.event_id);
      if (!row || row.state !== 'running' || row.attempts !== claimed.attempts) return { processed: 0 };
      const at = this.now();
      if (!this.stillEnabled(row)) {
        this.db.run(`UPDATE p1_retrospectives SET state='skipped', reason_code='disabled', lease_until=NULL, updated_at=? WHERE event_id=?`, at, row.event_id);
        return { processed: 1 };
      }
      const task = this.db.get<TaskRow>('SELECT goal,employee_id,task_kind,work_kind FROM tasks WHERE id=? AND project_id=?', row.task_id, row.project_id);
      if (!task || task.employee_id !== sources.employeeId) {
        this.db.run(`UPDATE p1_retrospectives SET state='skipped', reason_code='invalid_event', lease_until=NULL, updated_at=? WHERE event_id=?`, at, row.event_id);
        return { processed: 1 };
      }
      const duplicate = this.knownLessonTexts(row, task.employee_id);
      const accepted: Array<{ id: string; revision: number; text: string; scope: 'project' | 'employee' }> = [];
      const seen = new Set(duplicate);
      if (failure) {
        const event = DeliveryEventV1.parse(JSON.parse(this.db.get<{ envelope_json: string }>('SELECT envelope_json FROM p1_domain_events WHERE event_id=?', row.event_id)!.envelope_json));
        if (event.kind !== 'task.failed' || event.payload.failure?.employeeId !== task.employee_id) {
          this.db.run("UPDATE p1_retrospectives SET state='skipped', reason_code='employee_changed',lease_until=NULL,updated_at=? WHERE event_id=?", at, row.event_id);
          return { processed: 1 };
        }
        this.db.run('UPDATE p1_retrospectives SET analysis_json=? WHERE event_id=?', JSON.stringify(failure.analysis), row.event_id);
      }
      for (const lesson of lessons) {
        const text = growthText(lesson.text);
        if (!text) continue;
        const key = text.replace(/\s+/g, '').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (!lesson.category || !lesson.futureValue || !lesson.evidence?.length) {
          this.recordLearning(row, task.employee_id, text, { category: lesson.category ?? 'rule', evidence: [],
            future: { score: 0, why: '待补证' }, conflict: null }, 'noted', null, at);
          continue;
        }
        // Ignore unsupported references, including ordinals clipped out of the actual prompt.
        if (!failure && !lesson.evidence.every(ref => evidenceExists(ref, sources.delivery))) continue;
        const conflict = lesson.conflictsWith && sources.existing[lesson.conflictsWith - 1];
        if (lesson.conflictsWith && (!conflict || !this.db.get(`SELECT 1 FROM memories WHERE id=? AND version=?
          AND origin_project_id=? AND state IN ('active','proposed') AND purge_pending=0`, conflict.id, conflict.version, row.project_id))) continue;
        const learning = {
          category: lesson.category, future: { score: lesson.futureValue.score, why: growthText(lesson.futureValue.why) || '待确认' },
          confidence: 'confidence' in lesson ? lesson.confidence : undefined, basis: 'basis' in lesson ? lesson.basis : undefined,
          evidence: lesson.evidence, conflict: conflict ? conflict.id : null,
        };
        if (learning.future.score < LEARNING_REMEMBER_THRESHOLD) {
          this.recordLearning(row, task.employee_id, text, learning, 'noted', null, at);
          continue;
        }
        const scope = lesson.scope === 'employee' && task.employee_id ? 'employee' : 'project';
        const scopeRef = scope === 'employee' ? task.employee_id : row.project_id;
        const memory = this.knowledge.createMemory({ scope, scopeRef, text, state: 'proposed', sourceKind: 'session_summary', sessionId: row.task_id });
        this.db.run('UPDATE memories SET origin_project_id=? WHERE id=?', row.project_id, memory.id);
        this.db.run(`INSERT OR IGNORE INTO p1_retrospective_sources(memory_id,project_id,source_task_id,delivery_version,review_id,source_event_id)
          VALUES (?,?,?,?,?,?)`, memory.id, row.project_id, row.task_id, row.delivery_version, row.review_id, row.event_id);
        recordGrowthActivity(this.db, { projectId: row.project_id, employeeId: task.employee_id, memoryId: memory.id,
          revision: memory.revision, taskId: row.task_id, kind: 'lesson.retrospective', at });
        accepted.push({ id: memory.id, revision: memory.revision, text: memory.text, scope: memory.scope as 'project' | 'employee' });
        this.recordLearning(row, task.employee_id, text, learning, learning.conflict ? 'pending_conflict' : 'remembered', memory.id, at);
      }
      const distribution = this.db.all<{ state: string; n: number }>('SELECT state, COUNT(*) n FROM p1_task_learnings WHERE event_id=? GROUP BY state', row.event_id);
      log.info('learning.recorded', { taskId: row.task_id, distribution, categories: this.db.get<{ n: number }>(
        'SELECT COUNT(DISTINCT category) n FROM p1_task_learnings WHERE event_id=?', row.event_id)?.n });
      const ids = accepted.map(({ id }) => id);
      this.db.run(`UPDATE p1_retrospectives SET state='succeeded', memory_ids_json=?, lease_until=NULL, updated_at=? WHERE event_id=?`,
        JSON.stringify(ids), at, row.event_id);
      this.options.emitEvent?.({ taskId: row.task_id, runId: null, type: 'retrospective.proposed', payload: {
        count: ids.length, promptVersion: failure ? FAILURE_RETROSPECTIVE_PROMPT_VERSION : RETROSPECTIVE_PROMPT_VERSION,
        ...(failure ? { source: 'failure', runId: row.run_id, analysis: failure.analysis } : {}),
        summary: ids.length ? `员工复盘提出 ${ids.length} 条待确认经验` : '员工复盘未提出新经验',
      } });
      return { processed: 1 };
    });
  }

  private recordLearning(row: RetrospectiveRow, employeeId: string, text: string,
    learning: { category: string; future: { score: number; why: string }; evidence: string[]; conflict: string | null;
      confidence?: number; basis?: 'observed_ineffective' | 'supported_prevention' },
    state: 'noted' | 'remembered' | 'pending_conflict', memoryId: string | null, at: string): void {
    const id = 'lrn_' + randomUUID();
    this.db.run(`INSERT INTO p1_task_learnings(id,event_id,project_id,task_id,employee_id,category,text,evidence_json,future_score,future_why,state,memory_id,conflict_memory_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, row.event_id, row.project_id, row.task_id, employeeId, learning.category, text,
      JSON.stringify(learning.evidence), learning.future.score, learning.future.why, state, memoryId, learning.conflict, at);
    if (row.decision === 'failure') this.db.run('UPDATE p1_task_learnings SET confidence=?,basis=? WHERE id=?', learning.confidence ?? null, learning.basis ?? null, id);
  }

  private knownLessonTexts(row: RetrospectiveRow, employeeId: string): Set<string> {
    const texts = this.db.all<{ text: string }>(`
      SELECT m.text FROM p1_retrospective_sources rs JOIN memories m ON m.id=rs.memory_id WHERE rs.source_event_id=?`, row.event_id);
    // 与同一决定由确定性消费者生成的经验去重。
    const deterministic = this.db.all<{ text: string }>(`
      SELECT m.text FROM memory_sources s JOIN memories m ON m.id=s.memory_id WHERE s.source_event_id=?`, row.event_id);
    const existing = this.db.all<{ text: string }>(`
      SELECT text FROM memories WHERE origin_project_id=? AND state IN ('active','proposed') AND purge_pending=0
        AND ((scope='project' AND scope_ref=?) OR (scope='employee' AND scope_ref=?))`, row.project_id, row.project_id, employeeId);
    return new Set([...texts, ...deterministic, ...existing].map(({ text }) => text.replace(/\s+/g, '').toLowerCase()));
  }

  private fail(claimed: { row: RetrospectiveRow; attempts: number }, reasonCode: string): { processed: number } {
    return this.db.tx(() => {
      const at = this.now();
      if (claimed.attempts < MAX_ATTEMPTS) {
        const next = new Date(Date.parse(at) + RETRY_DELAY_MS).toISOString();
        this.db.run(`UPDATE p1_retrospectives SET state='queued', reason_code=?, next_attempt_at=?, lease_until=NULL, updated_at=?
          WHERE event_id=? AND state='running' AND attempts=?`, reasonCode, next, at, claimed.row.event_id, claimed.attempts);
        // 模型不可用（决定 E4）：暂停这次学习并记录原因，到时间后重试；同一决定只总结一次。
        log.warn('learning.paused', { taskId: claimed.row.task_id, reason: reasonCode, attempt: claimed.attempts });
        if (reasonCode.startsWith('runtime_')) this.options.emitEvent?.({ taskId: claimed.row.task_id, runId: null, type: 'retrospective.paused', payload: { reasonCode, nextAttemptAt: next } });
        return { processed: 1 };
      }
      this.db.run(`UPDATE p1_retrospectives SET state='failed', reason_code=?, lease_until=NULL, updated_at=?
        WHERE event_id=? AND state='running' AND attempts=?`, reasonCode, at, claimed.row.event_id, claimed.attempts);
      this.options.emitEvent?.({ taskId: claimed.row.task_id, runId: null, type: 'retrospective.failed', payload: { reasonCode } });
      return { processed: 1 };
    });
  }
}
