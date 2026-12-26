import {
  DeliveryEventV1, ErrorCodes, GROWTH_SUMMARY_LIMIT, GrowthCloudSync, RdError, memorySetHash, requestHash,
  type CallerContext, type GrowthDecisionReceipt, type GrowthMemoryDecision, type GrowthRevisionContent, type GrowthTimelineItem, type MemoryRecord,
  GrowthRecurrenceStats, METRICS_MIN_RATIO_SAMPLE, type GrowthFeedbackItem, type ProjectMemoryReceipt, type ProjectMemorySuggestion,
} from '@starmeta-ai/contracts/rd';
import { ZodError } from 'zod';
import type { Db } from '../db';
import { memoryTrails } from '../memory-trail';
import { reviewLesson } from '../review-lesson';
import type { AgentkitMemory, MemoryHints } from '../knowledge/agentkit-memory';
import { KnowledgeStore } from '../knowledge-store';
import { activeMemoryConflict } from '../memory-conflicts';
import { acceptedCriterion, verifiedReviewEvidence } from './growth-evidence';
import { readGrowthEvidence } from './growth-feedback';
import { freezeGrowthTask, visibleGrowthMemories } from './growth-freeze';
import { ProjectAccessError, recordP1Audit } from './project-access';
import type { ProjectAccess } from './ports';
import {
  canUseGrowth, growthMemory, growthTerms, growthText, memoryEmployee, projectRole, recordGrowthActivity, TRUSTED_MEMORY_SOURCE,
  type GrowthMemoryRow,
} from './growth-support';

export { migrateP1Growth } from './growth-schema';

const CONSUMER = 'p1_memory_growth_v1';
const READ_ROLES = ['owner', 'approver', 'member', 'viewer'] as const;

function memoryActions(canManage: boolean, state: MemoryRecord['state']) {
  return { canConfirm: canManage && state === 'proposed', canForget: canManage && (state === 'proposed' || state === 'active') };
}

type ReviewReplay = { status: 'processed'; memoryId: string | null } | { status: 'legacy_link_required' | 'invalid' };
export interface RecurringRevision { memoryId: string; revision: number }
export interface GrowthCursor { at: string; id: string }
export type MemoryChange = GrowthMemoryDecision & { memoryId: string };

type CommitEffect = { key: string; previous: MemoryRecord; updated: MemoryRecord; cloud: AgentkitMemory };
export interface ReviewRow {
  id: string;
  task_id: string;
  project_id: string;
  employee_id: string;
  root_task_id: string;
  delivery_version: number;
  evidence_id: string | null;
  decision: string;
  comment: string;
  decided_at: string;
  decided_by: string;
}

/** 只读校验领域事件与审阅记录一致；确定性成长消费者与复盘消费者共用，不写 consumed。 */
export function verifyDecisionEvent(db: Db, eventId: string): { event: DeliveryEventV1; review: ReviewRow | null } {
  const record = db.get<{ envelope_json: string; project_id: string; task_id: string; kind: string }>(
    'SELECT envelope_json,project_id,task_id,kind FROM p1_domain_events WHERE event_id=?', eventId);
  if (!record) throw new RdError(ErrorCodes.not_found, '领域事件不存在');
  const event = DeliveryEventV1.parse(JSON.parse(record.envelope_json));
  if (event.eventId !== eventId || event.projectId !== record.project_id || event.taskId !== record.task_id || event.kind !== record.kind) {
    throw new RdError(ErrorCodes.validation, '领域事件与记录归属不一致');
  }
  if (event.kind !== 'delivery.accepted' && event.kind !== 'delivery.rejected') return { event, review: null };
  const review = db.get<ReviewRow>(`
    SELECT r.*, t.project_id,t.employee_id,COALESCE(t.root_task_id,t.id) AS root_task_id
    FROM reviews r JOIN tasks t ON t.id=r.task_id
    JOIN tasks root ON root.id=COALESCE(t.root_task_id,t.id) AND root.project_id=t.project_id WHERE r.id=?`, event.payload.decisionId);
  if (!review) throw new RdError(ErrorCodes.not_found, '审阅记录不存在或不可见');
  const accepted = event.kind === 'delivery.accepted';
  if (review.task_id !== event.taskId || review.project_id !== event.projectId || review.delivery_version !== event.deliveryVersion ||
      event.actor.kind !== 'user' || review.decided_by !== event.actor.subjectId || review.decided_at !== event.occurredAt ||
      review.decision !== (accepted ? 'accept' : 'reject') || !db.get(`
        SELECT decision_id FROM p1_delivery_decision_requests WHERE decision_id=? AND task_id=? AND project_id=?
          AND delivery_version=? AND actor_kind='user' AND actor_subject=?`,
      review.id, review.task_id, review.project_id, review.delivery_version, event.actor.subjectId)) {
    throw new RdError(ErrorCodes.validation, '领域事件与审阅记录不一致');
  }
  return { event, review };
}

export class P1Growth {
  private readonly knowledge: KnowledgeStore;
  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly now = () => new Date().toISOString(),
    private readonly cloud?: AgentkitMemory | (() => AgentkitMemory | undefined)) {
    this.knowledge = new KnowledgeStore(db, now);
  }

  private cloudClient(): AgentkitMemory | undefined {
    return typeof this.cloud === 'function' ? this.cloud() : this.cloud;
  }

  private review(reviewId: string): ReviewRow {
    const review = this.db.get<ReviewRow>(`
      SELECT r.*, t.project_id,t.employee_id,COALESCE(t.root_task_id,t.id) AS root_task_id
      FROM reviews r JOIN tasks t ON t.id=r.task_id
      JOIN tasks root ON root.id=COALESCE(t.root_task_id,t.id) AND root.project_id=t.project_id WHERE r.id=?`, reviewId);
    if (!review) throw new RdError(ErrorCodes.not_found, '审阅记录不存在或不可见');
    return review;
  }

  /** Persisted cursor order is reused on restart. Bad records and ambiguous legacy lessons never block a later batch. */
  drainReviews(limit = 50): { processed: number; proposed: number; deferred: number; invalid: number; more: boolean } {
    if (this.db.raw.isTransaction) throw new Error('Growth replay runs after the decision transaction');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RdError(ErrorCodes.validation, '经验回放批量无效');
    const pending = this.db.all<{ event_id: string }>(`
      SELECT e.event_id FROM p1_domain_events e WHERE e.kind IN ('delivery.accepted','delivery.rejected')
        AND NOT EXISTS(SELECT 1 FROM p1_growth_consumed c WHERE c.event_id=e.event_id AND c.consumer=?)
      ORDER BY e.cursor LIMIT ?`, CONSUMER, limit + 1);
    const counters = { processed: 0, proposed: 0, deferred: 0, invalid: 0, more: pending.length > limit };
    for (const { event_id: eventId } of pending.slice(0, limit)) {
      try {
        const result = this.replayReview(eventId);
        if (result.status === 'processed') {
          counters.processed++;
          if (result.memoryId && this.db.get('SELECT memory_id FROM memory_sources WHERE memory_id=? AND source_event_id=?', result.memoryId, eventId)) {
            counters.proposed++;
          }
        } else if (result.status === 'legacy_link_required') counters.deferred++;
        else counters.invalid++;
      } catch (error) {
        const invalid = error instanceof ZodError || error instanceof SyntaxError ||
          (error instanceof RdError && (error.code === ErrorCodes.validation || error.code === ErrorCodes.not_found));
        if (!invalid) throw error;
        this.db.run("INSERT OR IGNORE INTO p1_growth_consumed(event_id,consumer,memory_id,outcome) VALUES (?,?,NULL,'invalid')", eventId, CONSUMER);
        counters.invalid++;
      }
    }
    return counters;
  }

  /** Consume a committed, authenticated decision. A trusted writer may supply an exact legacy memory ID. */
  replayReview(eventId: string, input: { legacyMemoryId?: string } = {}): ReviewReplay {
    return this.db.tx(() => {
      const previous = this.db.get<{ memory_id: string | null; outcome: 'processed' | 'legacy_link_required' | 'invalid' }>(
        'SELECT memory_id,outcome FROM p1_growth_consumed WHERE event_id=? AND consumer=?', eventId, CONSUMER);
      if (previous?.outcome === 'processed') return { status: 'processed', memoryId: previous.memory_id };
      if (previous && (previous.outcome === 'invalid' || !input.legacyMemoryId)) return { status: previous.outcome };

      const verified = verifyDecisionEvent(this.db, eventId);
      if (!verified.review) return this.consume(eventId, null);
      const { event, review } = verified;
      const accepted = event.kind === 'delivery.accepted';
      const existing = this.db.get<{ memory_id: string }>(`
        SELECT memory_id FROM memory_sources WHERE source_task_id=? AND delivery_version=? AND review_id=? AND source_kind=?`,
      review.task_id, review.delivery_version, review.id, event.kind);
      if (existing) return this.consume(eventId, existing.memory_id);

      const evidence = verifiedReviewEvidence(this.db, review);
      if (!evidence) return this.consume(eventId, null);
      const criterion = accepted ? acceptedCriterion(this.db, review.task_id, evidence) : undefined;
      // A pre-upgrade link was keyed by the exact old quote. Never create a new
      // memory from that quote, but keep existing links and replay idempotent.
      const sourceQuote = accepted ? '' : growthText(review.comment);
      const text = accepted
        ? (criterion ? growthText(`保留与“${criterion}”关联的验证覆盖。`) : undefined)
        : reviewLesson(review.comment);
      const comments = this.db.all<{ id: string }>(`
        SELECT id FROM p1_delivery_comments WHERE project_id=? AND task_id=? AND delivery_version=? AND review_id=? ORDER BY id`,
      review.project_id, review.task_id, review.delivery_version, review.id);
      let memory: GrowthMemoryRow;
      if (input.legacyMemoryId) {
        const candidate = this.db.get<GrowthMemoryRow>('SELECT * FROM memories WHERE id=? AND scope_ref=?', input.legacyMemoryId, review.project_id);
        if (!candidate || (candidate.origin_project_id !== null && candidate.origin_project_id !== review.project_id)) {
          throw new RdError(ErrorCodes.not_found, '旧记忆不存在或不可见');
        }
        memory = candidate;
        if (accepted || memory.scope !== 'project' || memory.source_kind !== 'review_comment' ||
            memory.source_session_id !== review.task_id || !sourceQuote || memory.source_quote !== sourceQuote || memory.state === 'purged' ||
            this.db.get('SELECT memory_id FROM memory_sources WHERE memory_id=?', memory.id)) {
          throw new RdError(ErrorCodes.validation, '旧记忆无法关联到当前审阅');
        }
        if (memory.origin_project_id === null) this.db.run('UPDATE memories SET origin_project_id=? WHERE id=?', review.project_id, memory.id);
      } else {
        if (!accepted && this.db.get(`
          SELECT m.id FROM memories m LEFT JOIN memory_sources s ON s.memory_id=m.id
          WHERE m.scope_ref=? AND m.scope='project' AND m.source_kind='review_comment' AND m.source_session_id=?
            AND m.source_quote=? AND m.state<>'purged' AND s.memory_id IS NULL LIMIT 1`, review.project_id, review.task_id, sourceQuote)) {
          this.db.run("INSERT OR IGNORE INTO p1_growth_consumed(event_id,consumer,memory_id,outcome) VALUES (?,?,NULL,'legacy_link_required')", eventId, CONSUMER);
          return { status: 'legacy_link_required' };
        }
        if (!text) return this.consume(eventId, null);
        const created = this.knowledge.createMemory({ scope: 'project', scopeRef: review.project_id, text, state: 'proposed',
          sourceKind: accepted ? 'session_summary' : 'review_comment', sessionId: review.task_id });
        this.db.run('UPDATE memories SET origin_project_id=? WHERE id=?', review.project_id, created.id);
        memory = growthMemory(this.db, review.project_id, created.id);
      }
      this.db.run(`
        INSERT INTO memory_sources(memory_id,project_id,source_task_id,delivery_version,review_id,source_event_id,source_kind,
          source_comment_ids_json,evidence_ids_json) VALUES (?,?,?,?,?,?,?,?,?)`,
      memory.id, review.project_id, review.task_id, review.delivery_version, review.id, eventId, event.kind,
      JSON.stringify(comments.map(({ id }) => id)), JSON.stringify([evidence.id]));
      recordGrowthActivity(this.db, { projectId: review.project_id, employeeId: review.employee_id, memoryId: memory.id,
        revision: memory.revision, taskId: review.task_id, kind: 'lesson.proposed', at: event.occurredAt });
      return this.consume(eventId, memory.id);
    });
  }

  private consume(eventId: string, memoryId: string | null): { status: 'processed'; memoryId: string | null } {
    this.db.run(`
      INSERT INTO p1_growth_consumed(event_id,consumer,memory_id,outcome) VALUES (?,?,?,'processed')
      ON CONFLICT(event_id,consumer) DO UPDATE SET memory_id=excluded.memory_id,outcome='processed'
      WHERE p1_growth_consumed.outcome='legacy_link_required'`, eventId, CONSUMER, memoryId);
    return { status: 'processed', memoryId };
  }

  propose(caller: CallerContext, input: ProjectMemorySuggestion & { employeeId: string }, key: string): ProjectMemoryReceipt {
    return this.db.tx(() => {
      const { projectId, employeeId } = input;
      this.access.require(caller, 'manage_project', { kind: 'employee', projectId, resourceId: employeeId });
      const scopedKey = 'p1_memory_suggestion:' + requestHash([caller.issuer, caller.subjectId, projectId, employeeId, key]);
      const fingerprint = requestHash(input);
      const saved = this.db.get<{ request_hash: string; response_json: string }>(
        'SELECT request_hash,response_json FROM idempotency_keys WHERE key=?', scopedKey);
      if (saved) {
        if (saved.request_hash !== fingerprint) throw new RdError(ErrorCodes.idempotency_conflict, '请求键已用于其他项目约定');
        return JSON.parse(saved.response_json) as ProjectMemoryReceipt;
      }
      const text = growthText(input.text);
      if (!text) throw new RdError(ErrorCodes.validation, '内容不能为空');
      const row = this.knowledge.createMemory({ scope: 'project', scopeRef: input.projectId, state: 'proposed', text, sourceKind: 'manual' });
      this.db.run('UPDATE memories SET origin_project_id=? WHERE id=?', input.projectId, row.id);
      const at = this.now();
      const receipt: ProjectMemoryReceipt = { id: row.id, version: row.version, revision: row.revision, state: 'proposed' };
      recordGrowthActivity(this.db, { projectId, employeeId, memoryId: row.id, revision: row.revision,
        taskId: null, kind: 'memory.proposed', at });
      recordP1Audit(this.db, caller, { projectId, action: 'memory.propose', targetType: 'memory', targetId: row.id,
        version: row.version, summary: '提交项目经验待确认' }, at);
      this.db.run('INSERT INTO idempotency_keys(key,request_hash,status,response_json,created_at) VALUES (?,?,200,?,?)',
        scopedKey, fingerprint, JSON.stringify(receipt), at);
      return receipt;
    });
  }

  /** A direct link and an idempotent retry must check the same assignment as the employee timeline. */
  private visibleMemory(caller: CallerContext, projectId: string, memoryId: string, employeeId?: string) {
    const row = growthMemory(this.db, projectId, memoryId);
    if (row.scope === 'employee') {
      if (!row.scope_ref || (employeeId !== undefined && row.scope_ref !== employeeId)) {
        throw new RdError(ErrorCodes.not_found, '记忆不存在或不可见');
      }
      employeeId = row.scope_ref;
    }
    if (employeeId !== undefined) this.access.require(caller, 'read', { kind: 'employee', projectId, resourceId: employeeId });
    return row;
  }

  updateMemory(caller: CallerContext, input: MemoryChange): MemoryRecord {
    return this.db.tx(() => this.changeMemory(caller, input));
  }

  /** Dispatch only after the local decision commits. A replay never queues a second write. */
  async decideAndSync(caller: CallerContext, input: MemoryChange, key: string): Promise<GrowthDecisionReceipt> {
    const effects: CommitEffect[] = [];
    const receipt = this.decideMemory(caller, input, key, effects);
    if (!effects.length) return receipt;
    const completed = { ...receipt };
    for (const { previous, updated, cloud } of effects) {
      const binding = cloud.bindingHash(input.projectId);
      const agentkit = await cloud.synchronize(input.projectId, previous, updated, () => {
        projectRole(this.access, caller, input.projectId, ['owner', 'approver']);
        const row = this.visibleMemory(caller, input.projectId, updated.id);
        return row.version === updated.version && row.state === updated.state && !row.purge_pending &&
          this.cloudClient()?.bindingHash(input.projectId) === binding;
      });
      if (completed.replaced?.id === updated.id) completed.replaced = { ...completed.replaced, agentkit };
      else completed.agentkit = agentkit;
      this.recordSync(updated.id, updated.version!, binding, agentkit);
    }
    this.db.run('UPDATE idempotency_keys SET response_json=? WHERE key=? AND response_json=?',
      JSON.stringify(completed), effects[0]!.key, JSON.stringify(receipt));
    return completed;
  }

  decideMemory(caller: CallerContext, input: MemoryChange, key: string, effects?: CommitEffect[]): GrowthDecisionReceipt {
    return this.db.tx(() => {
      projectRole(this.access, caller, input.projectId, READ_ROLES);
      this.visibleMemory(caller, input.projectId, input.memoryId);
      projectRole(this.access, caller, input.projectId, ['owner', 'approver']);
      const scopedKey = 'p1_memory_decision:' + requestHash([caller.issuer, caller.subjectId, input.projectId, input.memoryId, key]);
      const fingerprint = requestHash(input);
      const saved = this.db.get<{ request_hash: string; response_json: string }>(
        'SELECT request_hash,response_json FROM idempotency_keys WHERE key=?', scopedKey);
      if (saved) {
        if (saved.request_hash !== fingerprint) throw new RdError(ErrorCodes.idempotency_conflict, '请求键已用于其他经验决定');
        return JSON.parse(saved.response_json) as GrowthDecisionReceipt;
      }
      const transitions: Array<{ previous: MemoryRecord; updated: MemoryRecord }> = [];
      const updated = this.changeMemory(caller, input, transitions);
      const response: GrowthDecisionReceipt = { id: updated.id, revision: updated.revision, state: updated.state, version: updated.version! };
      const cloud = this.cloudClient();
      for (const change of transitions) {
        const next = change.updated;
        const entry: GrowthDecisionReceipt = next.id === updated.id ? response : (response.replaced = {
          id: next.id, revision: next.revision, state: 'forgotten', version: next.version!,
        });
        if (effects && cloud?.enabled(input.projectId, next) && (change.previous.state === 'active' || next.state === 'active') &&
            this.db.get('SELECT 1 FROM memories m WHERE m.id=? AND ' + TRUSTED_MEMORY_SOURCE, next.id)) {
          entry.agentkit = 'pending';
          this.recordSync(next.id, next.version!, cloud.bindingHash(input.projectId), 'pending');
          effects.push({ key: scopedKey, ...change, cloud });
        }
      }
      this.db.run('INSERT INTO idempotency_keys(key,request_hash,status,response_json,created_at) VALUES (?,?,200,?,?)',
        scopedKey, fingerprint, JSON.stringify(response), this.now());
      return response;
    });
  }

  private recordSync(id: string, version: number, binding: string, status: GrowthCloudSync['status']) {
    this.db.run('INSERT INTO memory_events(memory_id,event,at) VALUES (?,?,?)',
      id, 'agentkit.v' + version + '.' + binding + '.' + status, this.now());
  }

  private syncStatus(projectId: string, row: GrowthMemoryRow, manager: boolean) {
    // The revision can stay the same when a user forgets a memory. Bind receipts to its state version.
    const cloud = this.cloudClient();
    if (!cloud?.enabled(projectId, this.knowledge.memoryJson(row))) return;
    const prefix = 'agentkit.v' + row.version + '.' + cloud.bindingHash(projectId) + '.';
    const event = this.db.get<{ event: string; at: string }>(
      'SELECT event,at FROM memory_events WHERE memory_id=? AND event GLOB ? ORDER BY (event=?) DESC,id DESC LIMIT 1',
      row.id, prefix + '*', prefix + 'recalled');
    if (!event) return;
    const status = event.event.slice(prefix.length);
    const canVerify = manager && row.state === 'active' && !row.purge_pending && status !== 'recalled';
    return GrowthCloudSync.parse({ status, at: event.at, canVerify });
  }

  async verifyCloud(caller: CallerContext, input: { projectId: string; memoryId: string; expectedVersion: number }) {
    const { projectId, memoryId, expectedVersion } = input;
    const current = () => {
      projectRole(this.access, caller, projectId, ['owner', 'approver']);
      const row = this.visibleMemory(caller, projectId, memoryId);
      if (row.version !== expectedVersion || row.state !== 'active' || row.purge_pending ||
          !this.db.get('SELECT 1 FROM memories m WHERE m.id=? AND ' + TRUSTED_MEMORY_SOURCE, memoryId)) {
        throw new RdError(ErrorCodes.version_conflict, '当前记忆已变化，请刷新后核对');
      }
      return row;
    };
    const row = current();
    const status = this.syncStatus(projectId, row, true);
    const identity = { id: row.id, revision: row.revision, version: row.version };
    if (status?.status === 'recalled') return { ...identity, result: 'recalled' };
    const cloud = this.cloudClient();
    if (!status?.canVerify || !cloud) throw new RdError(ErrorCodes.not_ready, '当前版本没有可核验的云端提交');
    const result = await cloud.verify(projectId, this.knowledge.memoryJson(row));
    return this.db.tx(() => {
      const latest = this.syncStatus(projectId, current(), true);
      if (latest?.status === 'recalled') return { ...identity, result: 'recalled' };
      if (!latest?.canVerify) throw new RdError(ErrorCodes.not_ready, '项目的记忆库配置已变化');
      if (result === 'recalled') this.recordSync(row.id, row.version, cloud.bindingHash(projectId), result);
      return { ...identity, result };
    });
  }

  memoryDetails(caller: CallerContext, input: { projectId: string; memoryId: string; employeeId?: string; revision?: number }) {
    const role = projectRole(this.access, caller, input.projectId, READ_ROLES);
    const row = this.visibleMemory(caller, input.projectId, input.memoryId, input.employeeId);
    const revision = input.revision ?? row.revision;
    const available = !row.purge_pending && row.state !== 'purged';
    const selectedRevision = this.db.get<GrowthRevisionContent>(`
      SELECT revision, CASE WHEN ? THEN text END AS text FROM memory_revisions
      WHERE memory_id=? AND revision=? AND ((scope='project' AND scope_ref=?) OR (scope='employee' AND scope_ref=?))`,
    available ? 1 : 0, row.id, revision, input.projectId, input.employeeId ?? memoryEmployee(this.db, row));
    if (!selectedRevision) throw new RdError(ErrorCodes.not_found, '经验修订不存在');
    const source = this.db.get<{ task_id: string; delivery_version: number }>(
      'SELECT source_task_id AS task_id, delivery_version FROM memory_sources WHERE memory_id=? AND project_id=?', row.id, input.projectId)
      ?? this.db.get<{ task_id: string; delivery_version: number }>(
        'SELECT source_task_id AS task_id, delivery_version FROM p1_retrospective_sources WHERE memory_id=? AND project_id=?', row.id, input.projectId);
    const sourceTaskId = source?.task_id ?? (row.source_session_id && this.db.get(
      'SELECT id FROM tasks WHERE id=? AND project_id=?', row.source_session_id, input.projectId) ? row.source_session_id : null);
    const manager = role === 'owner' || role === 'approver';
    // 冲突需在员工档案对照新旧两条处理，单条详情不返回另一条记忆的内容。
    const requiresConflictReview = Boolean(available && row.state === 'proposed' && activeMemoryConflict(this.db, row.id));
    return {
      requiresConflictReview,
      ...(available && revision === row.revision ? { cloudSync: this.syncStatus(input.projectId, row, manager) } : {}),
      id: row.id, text: available ? row.text : null, state: row.state, version: row.version, revision: row.revision,
      selectedRevision: { revision: selectedRevision.revision, text: selectedRevision.text === null ? null : growthText(selectedRevision.text) },
      scope: row.scope, purgePending: Boolean(row.purge_pending), sourceTaskId, sourceDeliveryVersion: source?.delivery_version ?? null,
      stats: { ...this.recurrence(caller, { projectId: input.projectId, employeeId: input.employeeId, memoryId: row.id, revision }), revision },
      ...memoryActions(manager && available, row.state),
      ...(requiresConflictReview ? { canConfirm: false } : {}),
      canRequestWriteback: role === 'owner' && available && row.scope === 'project' && row.state === 'active' && sourceTaskId !== null,
      canReviewWriteback: manager,
      currentActorId: caller.subjectId,
    };
  }

  private changeMemory(caller: CallerContext, input: MemoryChange, changes?: Array<{ previous: MemoryRecord; updated: MemoryRecord }>): MemoryRecord {
    projectRole(this.access, caller, input.projectId, READ_ROLES);
    const memory = this.visibleMemory(caller, input.projectId, input.memoryId);
    projectRole(this.access, caller, input.projectId, ['owner', 'approver']);
    if (memory.version !== input.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
    if (input.action === 'resolve_conflict') {
      const old = activeMemoryConflict(this.db, memory.id);
      if (memory.state !== 'proposed' || memory.purge_pending || old?.id !== input.previousMemoryId ||
          old.version !== input.previousVersion || old.origin_project_id !== input.projectId) {
        throw new RdError(ErrorCodes.version_conflict, '冲突中的经验已变化，请刷新后重新核对');
      }
      if (input.choice === 'replace') {
        if (memory.scope !== old.scope || memory.scope_ref !== old.scope_ref) {
          throw new RdError(ErrorCodes.conflict, '两条经验的适用范围不同，不能直接替换');
        }
        // Retire first. Any failed confirmation, audit or indexing operation rolls the entire transaction back.
        this.changeMemory(caller, { projectId: input.projectId, memoryId: old.id,
          expectedVersion: input.previousVersion, action: 'forget' }, changes);
      }
      return this.changeMemory(caller, { projectId: input.projectId, memoryId: memory.id, expectedVersion: memory.version,
        action: input.choice === 'replace' ? 'confirm' : 'forget' }, changes);
    }
    let updated;
    if (input.action === 'correct') {
      const text = growthText(input.text);
      if (!text) throw new RdError(ErrorCodes.validation, '内容不能为空');
      updated = this.knowledge.revise(memory, { scope: memory.scope, scopeRef: memory.scope_ref, text });
    } else {
      updated = this.knowledge.changeMemory(memory, input.action);
    }
    const at = this.now();
    const kind = 'memory.' + input.action;
    recordGrowthActivity(this.db, { projectId: input.projectId, employeeId: memoryEmployee(this.db, memory), memoryId: updated.id,
      revision: updated.revision, taskId: memory.source_session_id, kind, at });
    recordP1Audit(this.db, caller, { projectId: input.projectId, action: kind, targetType: 'memory', targetId: updated.id,
      version: updated.version, summary: '更新项目经验' }, at);
    const record = this.knowledge.memoryJson(updated);
    changes?.push({ previous: this.knowledge.memoryJson(memory), updated: record });
    return record;
  }

  /** The caller supplies only the task goal, approved paths and any plan text already public at snapshot time. */
  recall(caller: CallerContext, input: { projectId: string; employeeId: string; goal: string; paths?: readonly string[]; publishedPlan?: string }):
    { items: MemoryRecord[]; hash: string } {
    this.access.require(caller, 'read', { kind: 'employee', projectId: input.projectId, resourceId: input.employeeId });
    const items = this.selectRelevant(input);
    return { items, hash: memorySetHash(items) };
  }

  prepareMemoryHints(projectId: string, goal: string, employeeId?: string) {
    if (employeeId && !canUseGrowth(this.db, projectId, employeeId)) return;
    const cloud = this.cloudClient();
    if (!cloud?.enabled(projectId)) return;
    return cloud.recall({ projectId, employeeId }, goal);
  }

  freezeTaskContext(taskId: string, hints?: MemoryHints) {
    return freezeGrowthTask(this.db, this.knowledge, taskId, (input) => this.selectRelevant(input, hints), this.now);
  }

  visibleMemoryTrails(caller: CallerContext, taskId: string) {
    const projectId = this.db.get<{ project_id: string }>('SELECT project_id FROM tasks WHERE id=?', taskId)?.project_id;
    if (!projectId) return [];
    return memoryTrails(this.db, projectId, taskId, {
      canRead: id => {
        try {
          this.access.require(caller, 'read', { projectId, kind: 'task', taskId: id });
          return true;
        } catch (error) {
          if (error instanceof ProjectAccessError && (error.code === 'forbidden' || error.code === 'not_found')) return false;
          throw error;
        }
      },
      visible: id => this.visibleTaskMemories(id),
    });
  }

  visibleTaskMemories(taskId: string) {
    return visibleGrowthMemories(this.db, taskId);
  }

  /** The caller has already authorized the task. Only review-derived P1 candidates carry exact lineage. */
  visibleTaskProposals(taskId: string): Array<{ id: string; text: string; version: number; scope: string }> {
    return this.db.all(`
      SELECT u.id,u.text,u.version,u.scope FROM (
        SELECT m.id,m.text,m.version,m.scope,m.created_at FROM tasks t
          JOIN memory_sources s ON s.source_task_id=t.id AND s.project_id=t.project_id
          JOIN memories m ON m.id=s.memory_id AND m.origin_project_id=t.project_id AND m.scope='project' AND m.scope_ref=t.project_id
          WHERE t.id=? AND m.state='proposed' AND m.purge_pending=0
        UNION ALL
        SELECT m.id,m.text,m.version,m.scope,m.created_at FROM tasks t
          JOIN p1_retrospective_sources rs ON rs.source_task_id=t.id AND rs.project_id=t.project_id
          JOIN memories m ON m.id=rs.memory_id AND m.origin_project_id=t.project_id AND m.scope='project' AND m.scope_ref=t.project_id
          WHERE t.id=? AND m.state='proposed' AND m.purge_pending=0
      ) u ORDER BY u.created_at,u.id`, taskId, taskId);
  }

  /** Preserve the production selector's tie order without disclosing memory IDs, text or timestamps.
   * The verifier must still sort by relevance and apply both context limits independently. */
  trialRanking(caller: CallerContext, input: { projectId: string; employeeId: string; goal: string },
    ref: { memoryId: string; revision: number }) {
    this.access.require(caller, 'read', { kind: 'employee', projectId: input.projectId, resourceId: input.employeeId });
    const ranked: [number, number][] = [];
    const items = this.selectRelevant(input, undefined, matches => {
      if (matches.length > 512) throw new RdError(ErrorCodes.not_ready, '试验检索范围过大，无法完整核对');
      const byRecency = [...matches].sort((a, b) =>
        (b.row.last_used_at ?? '').localeCompare(a.row.last_used_at ?? '') || a.row.id.localeCompare(b.row.id));
      for (const { row, score } of byRecency) {
        const target = row.id === ref.memoryId && row.revision === ref.revision;
        ranked.push([score, target ? -row.text.length : row.text.length]);
      }
    });
    return { ranked, selected: items.some(row => row.id === ref.memoryId && row.revision === ref.revision) };
  }

  private selectRelevant(input: { projectId: string; employeeId: string; goal: string; paths?: readonly string[]; publishedPlan?: string }, hints?: MemoryHints,
    projectRank?: (matches: readonly { row: GrowthMemoryRow; score: number }[]) => void): MemoryRecord[] {
    if (!canUseGrowth(this.db, input.projectId, input.employeeId)) return [];
    const terms = growthTerms([input.goal, ...(input.paths ?? []), input.publishedPlan ?? ''].join(' ').slice(0, 8192)).slice(0, 80);
    const useHints = hints?.projectId === input.projectId && (!hints.employeeId || hints.employeeId === input.employeeId);
    if (!terms.length && !useHints) return [];
    const rows = !terms.length ? [] : this.db.all<GrowthMemoryRow & { indexed_paths: string }>(`
      SELECT m.*,f.paths AS indexed_paths FROM p1_memory_search f JOIN memories m ON m.id=f.memory_id
      WHERE p1_memory_search MATCH ? AND m.origin_project_id=? AND m.state='active' AND m.purge_pending=0
        AND ((m.scope='project' AND m.scope_ref=?) OR (m.scope='employee' AND m.scope_ref=?))
        AND ${TRUSTED_MEMORY_SOURCE}`,
    terms.map((term) => '"' + term + '"').join(' OR '), input.projectId, input.projectId, input.employeeId);
    // Revalidate the local state, scope, source and revision in the freeze transaction.
    // Remote strings never enter a snapshot, even if the provider replies with instructions.
    const ranks = new Map<string, number>();
    if (useHints && hints) {
      const candidates = this.db.all<GrowthMemoryRow & { indexed_paths: string }>(`
        SELECT m.*, '' AS indexed_paths FROM memories m
        WHERE m.origin_project_id=? AND m.state='active' AND m.purge_pending=0
          AND ((m.scope='project' AND m.scope_ref=?) OR (m.scope='employee' AND m.scope_ref=?))
          AND ${TRUSTED_MEMORY_SOURCE} ORDER BY m.updated_at DESC, m.id LIMIT 500`,
      input.projectId, input.projectId, input.employeeId);
      const existing = new Set(rows.map(row => row.id));
      for (const row of candidates) {
        const score = hints.matches(this.knowledge.memoryJson(row));
        if (score <= 0) continue;
        ranks.set(row.id, score);
        if (!existing.has(row.id)) rows.push(row);
      }
    }
    const matches = rows.map((row) => {
      const matches = new Set(growthTerms(row.text + ' ' + row.indexed_paths));
      return { row, score: (ranks.get(row.id) ?? 0) + terms.filter((term) => matches.has(term)).length };
    }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score ||
      (b.row.last_used_at ?? '').localeCompare(a.row.last_used_at ?? '') || a.row.id.localeCompare(b.row.id));
    const items: MemoryRecord[] = [];
    projectRank?.(matches);
    let chars = 0;
    for (const { row } of matches) {
      if (items.length === 20) break;
      if (chars + row.text.length > 4000) continue;
      items.push(this.knowledge.memoryJson(row));
      chars += row.text.length;
    }
    return items;
  }

  /** Call in the delivery decision transaction, with the new review ID and actual compound memory revision identifiers. */
  recordRecurrences(caller: CallerContext, reviewId: string, revisions: readonly (RecurringRevision | GrowthFeedbackItem)[]): void {
    if (!revisions.length) return;
    if (!this.db.raw.isTransaction) throw new Error('Growth recurrence requires the decision transaction');
    const review = this.review(reviewId);
    this.access.require(caller, 'decide_delivery', { kind: 'delivery', projectId: review.project_id, taskId: review.task_id,
      deliveryVersion: review.delivery_version, resourceId: review.evidence_id ?? undefined });
    if (caller.kind !== 'user' || review.decision !== 'reject' || review.decided_by !== caller.subjectId) {
      throw new RdError(ErrorCodes.forbidden, '只能标记自己的返工审阅');
    }
    const unique = new Set(revisions.map(({ memoryId }) => memoryId));
    if (unique.size !== revisions.length) throw new RdError(ErrorCodes.validation, '经验修订选择有重复');
    const applied = this.visibleTaskMemories(review.task_id);
    for (const revision of revisions) {
      growthMemory(this.db, review.project_id, revision.memoryId);
      if (!applied.some(({ id, revision: frozenRevision }) => id === revision.memoryId && frozenRevision === revision.revision) ||
          !this.db.get(`SELECT memory_id FROM memory_uses WHERE memory_id=? AND revision=? AND session_id=? AND at<=?`,
          revision.memoryId, revision.revision, review.task_id, review.decided_at)) throw new RdError(ErrorCodes.validation, '此工作项未选入该经验修订');
    }
    for (const revision of revisions) {
      const outcome = 'outcome' in revision ? revision.outcome : 'same_cause';
      const key = [review.project_id, revision.memoryId, revision.revision, review.root_task_id, review.id] as const;
      const inserted = this.db.run(`
        INSERT INTO memory_recurrences(project_id,memory_id,memory_revision,root_task_id,review_id,actor_user_id,outcome)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, ...key, caller.subjectId, outcome);
      if (!inserted.changes && !this.db.get(`
        SELECT 1 FROM memory_recurrences WHERE project_id=? AND memory_id=? AND memory_revision=? AND root_task_id=?
          AND review_id=? AND actor_user_id=? AND outcome=?`, ...key, caller.subjectId, outcome)) {
        throw new RdError(ErrorCodes.conflict, '该审阅已登记不同的退回原因');
      }
      if (inserted.changes && outcome === 'same_cause') recordGrowthActivity(this.db, { projectId: review.project_id, employeeId: review.employee_id,
        memoryId: revision.memoryId, revision: revision.revision, taskId: review.task_id, kind: 'lesson.recurred', at: review.decided_at });
    }
  }

  recurrence(caller: CallerContext, input: { projectId: string; employeeId?: string | undefined } & RecurringRevision): GrowthRecurrenceStats {
    projectRole(this.access, caller, input.projectId, READ_ROLES);
    this.visibleMemory(caller, input.projectId, input.memoryId, input.employeeId);
    if (!this.db.get('SELECT revision FROM memory_revisions WHERE memory_id=? AND revision=?', input.memoryId, input.revision)) {
      throw new RdError(ErrorCodes.not_found, '经验修订不存在');
    }
    const { windowDays, selected, executed, verified, reviewed, sameCause, unknown, unrelated } = readGrowthEvidence(this.db, {
      projectIds: [input.projectId], employeeId: input.employeeId, windowDays: 30, now: new Date(this.now()), revision: input,
    });
    const denominator = reviewed - unknown;
    return GrowthRecurrenceStats.parse({ windowDays, selected, executed, verified, reviewed, unknown, unrelated, numerator: sameCause,
      denominator, rate: denominator < METRICS_MIN_RATIO_SAMPLE ? null : sameCause / denominator });
  }

  growthHistory(caller: CallerContext, input: { projectId: string; employeeId: string; before?: GrowthCursor; limit?: number }) {
    const { role } = this.access.require(caller, 'read', { kind: 'employee', projectId: input.projectId, resourceId: input.employeeId });
    const limit = input.limit ?? 30;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (input.before && (!input.before.at || !input.before.id))) {
      throw new RdError(ErrorCodes.validation, '经验时间线游标或页长无效');
    }
    type HistoryRow = Omit<GrowthTimelineItem, 'summary' | 'canConfirm' | 'canForget'> & {
      revisionText: string | null; currentRevision: number; purgePending: number;
    };
    const through = this.now();
    const rows = this.db.all<HistoryRow>(`
      WITH timeline AS (
        SELECT id,at,kind,memory_id AS memoryId,revision,task_id AS taskId,project_id AS projectId,employee_id AS employeeId
        FROM p1_growth_activity WHERE project_id=? AND employee_id=?
        UNION ALL
        SELECT 'use:'||u.memory_id||':'||u.session_id,u.at,'memory.used',u.memory_id,u.revision,u.session_id,t.project_id,t.employee_id
        FROM memory_uses u JOIN tasks t ON t.id=u.session_id JOIN memories m ON m.id=u.memory_id
        JOIN p1_growth_freezes f ON f.task_id=t.id AND f.project_id=t.project_id AND f.root_task_id=t.id
        WHERE t.project_id=? AND t.employee_id=? AND m.origin_project_id=t.project_id
          AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id AND COALESCE(t.trial,0)=0
      ), page AS (
        SELECT a.id,a.at,a.kind,a.memoryId,a.revision,related.id AS taskId,related.public_number AS taskPublicNumber,
          m.state,m.version,m.revision AS currentRevision,m.purge_pending AS purgePending,
          CASE WHEN m.state<>'purged' AND m.purge_pending=0 THEN r.text END AS revisionText,
          source.public_number AS sourceTaskPublicNumber
        FROM timeline a JOIN memories m ON m.id=a.memoryId AND m.origin_project_id=a.projectId
          AND ((m.scope='project' AND m.scope_ref=a.projectId) OR (m.scope='employee' AND m.scope_ref=a.employeeId))
        LEFT JOIN memory_revisions r ON r.memory_id=m.id AND r.revision=a.revision
          AND ((r.scope='project' AND r.scope_ref=a.projectId) OR (r.scope='employee' AND r.scope_ref=a.employeeId))
        LEFT JOIN memory_sources s ON s.memory_id=m.id AND s.project_id=m.origin_project_id
        LEFT JOIN p1_retrospective_sources rs ON rs.memory_id=m.id AND rs.project_id=m.origin_project_id
        LEFT JOIN tasks source ON source.id=COALESCE(s.source_task_id,rs.source_task_id,m.source_session_id) AND source.project_id=m.origin_project_id
        LEFT JOIN tasks related ON related.id=a.taskId AND related.project_id=m.origin_project_id
        WHERE (? IS NULL OR (a.at,a.id)<(?,?)) ORDER BY a.at DESC,a.id DESC LIMIT ?
      ), uses AS (
        SELECT u.memory_id,u.revision,t.public_number,COUNT(*) OVER (PARTITION BY u.memory_id,u.revision) AS useCount,
          ROW_NUMBER() OVER (PARTITION BY u.memory_id,u.revision ORDER BY u.at DESC,u.session_id DESC) AS position
        FROM memory_uses u JOIN tasks t ON t.id=u.session_id AND t.project_id=? AND t.employee_id=?
        JOIN p1_growth_freezes f ON f.task_id=t.id AND f.project_id=t.project_id AND f.root_task_id=t.id
        WHERE u.memory_id IN (SELECT memoryId FROM page)
          AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id AND COALESCE(t.trial,0)=0
          AND t.created_at BETWEEN ? AND ? AND u.at BETWEEN t.created_at AND ?
      )
      SELECT page.*,COALESCE(uses.useCount,0) AS useCount,COALESCE(uses.useCount,0) AS selectedRootCount,
        uses.public_number AS lastUsedTaskPublicNumber
      FROM page LEFT JOIN uses ON uses.memory_id=page.memoryId AND uses.revision=page.revision AND uses.position=1
      ORDER BY page.at DESC,page.id DESC`,
    input.projectId, input.employeeId, input.projectId, input.employeeId,
    input.before?.at ?? null, input.before?.at ?? null, input.before?.id ?? null, limit + 1, input.projectId, input.employeeId,
    new Date(Date.parse(through) - 30 * 86_400_000).toISOString(), through, through);
    const manager = caller.kind === 'user' && (role === 'owner' || role === 'approver');
    const items = rows.slice(0, limit).map(({ revisionText, currentRevision, purgePending, ...item }): GrowthTimelineItem => {
      const actions = memoryActions(manager && !purgePending && revisionText !== null && item.revision === currentRevision, item.state);
      const prior = actions.canConfirm && activeMemoryConflict(this.db, item.memoryId);
      const summary = revisionText === null ? null : Array.from(growthText(revisionText)).slice(0, GROWTH_SUMMARY_LIMIT).join('');
      if (!prior) return { ...item, summary, ...actions };
      const candidate = growthMemory(this.db, input.projectId, item.memoryId);
      const visible = prior.scope === 'project' ? prior.scope_ref === input.projectId :
        prior.scope === 'employee' && prior.scope_ref === input.employeeId;
      return { ...item, summary, canConfirm: false, canForget: actions.canForget,
        ...(visible ? { conflict: { id: prior.id, version: prior.version, text: growthText(prior.text),
          candidateText: growthText(candidate.text), canReplace: prior.scope === candidate.scope && prior.scope_ref === candidate.scope_ref } } : {}) };
    });
    const last = items.at(-1);
    return { items, nextBefore: last && rows.length > limit ? { at: last.at, id: last.id } : null };
  }
}
