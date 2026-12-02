import { randomUUID } from 'node:crypto';
import {
  CandidateAnchorRequest, CandidateAnchorResult, CandidateCompareRequest, CandidateCompareResult,
  ErrorCodes, GitCommitSha, RdError, requestHash, type CallerContext, type CandidateAnchor,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { CandidateEvidencePort, ProjectAccess } from './ports';

interface DeliveryRef {
  taskId: string;
  deliveryVersion: number;
}

interface ScopedDeliveryRef extends DeliveryRef {
  projectId: string;
}

interface PublishedDelivery extends ScopedDeliveryRef {
  kind: 'coding_delivery' | 'report';
  baseSha: string | null;
  commitSha: string | null;
}

export interface DeliveryComment extends ScopedDeliveryRef {
  id: string;
  anchor: CandidateAnchor;
  text: string;
  authorUserId: string;
  createdAt: string;
  reviewId: string | null;
}

interface CommentRow {
  id: string;
  project_id: string;
  task_id: string;
  delivery_version: number;
  base_sha: string;
  commit_sha: string;
  path: string;
  side: CandidateAnchor['side'];
  line: number;
  text: string;
  author_user_id: string;
  created_at: string;
  review_id: string | null;
  request_hash: string;
}

/** Batch two migration fragment. The common runner owns the transaction and schema version. */
export function migrateP1DeliveryComments(db: Db): void {
  db.exec(`
    CREATE TABLE p1_delivery_comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER NOT NULL CHECK (delivery_version > 0),
      base_sha TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      path TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('old', 'new')),
      line INTEGER NOT NULL CHECK (line > 0),
      text TEXT NOT NULL,
      author_user_id TEXT NOT NULL REFERENCES auth_users(id),
      created_at TEXT NOT NULL,
      review_id TEXT REFERENCES reviews(id),
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      UNIQUE (project_id, task_id, delivery_version, author_user_id, idempotency_key)
    );
    CREATE INDEX p1_delivery_comments_by_version ON p1_delivery_comments(task_id, delivery_version, created_at, id);
  `);
}

function view(row: CommentRow): DeliveryComment {
  return {
    id: row.id, projectId: row.project_id, taskId: row.task_id, deliveryVersion: row.delivery_version,
    anchor: { baseSha: row.base_sha, commitSha: row.commit_sha, path: row.path, side: row.side, line: row.line },
    text: row.text, authorUserId: row.author_user_id, createdAt: row.created_at, reviewId: row.review_id,
  };
}

function anchorFailure(reason: string): never {
  throw new RdError(ErrorCodes.validation, '所选差异行不可批注', { reason });
}

export class P1DeliveryComments {
  private readonly now: () => string;

  constructor(
    private readonly db: Db,
    private readonly access: ProjectAccess,
    private readonly evidence: CandidateEvidencePort,
    options?: { now?: () => string },
  ) {
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  private resolveDelivery(caller: CallerContext, action: 'read' | 'comment', input: DeliveryRef): PublishedDelivery {
    const task = this.db.get<{ id: string; project_id: string }>(
      'SELECT id,project_id FROM tasks WHERE id=? OR public_number=? ORDER BY id=? DESC LIMIT 1',
      input.taskId, input.taskId, input.taskId,
    );
    if (!task) throw new RdError(ErrorCodes.not_found, '成果不存在或不可见');
    const resource = { kind: 'task' as const, projectId: task.project_id, taskId: task.id };
    this.access.require(caller, 'read', resource);
    if (!Number.isSafeInteger(input.deliveryVersion) || input.deliveryVersion <= 0) {
      throw new RdError(ErrorCodes.validation, '成果版本无效');
    }
    // Only artifacts published as deliveries are eligible, even if an in-progress or failed verification has evidence.
    const published = this.db.get<{ kind: PublishedDelivery['kind']; base_sha: string | null; commit_sha: string | null }>(`
      SELECT a.kind,e.base_sha,e.commit_sha FROM artifacts a
      LEFT JOIN evidence e ON e.id=a.evidence_id AND e.task_id=a.task_id AND e.delivery_version=a.delivery_version
      WHERE a.task_id=? AND a.delivery_version=? AND a.kind IN ('coding_delivery','report')
      ORDER BY a.rowid DESC LIMIT 1`, task.id, input.deliveryVersion);
    if (!published) throw new RdError(ErrorCodes.not_found, '成果不存在或不可见');
    if (action !== 'read') this.access.require(caller, action, resource);
    return { projectId: task.project_id, taskId: task.id, deliveryVersion: input.deliveryVersion,
      kind: published.kind, baseSha: published.base_sha, commitSha: published.commit_sha };
  }

  list(caller: CallerContext, input: DeliveryRef): DeliveryComment[] {
    const target = this.resolveDelivery(caller, 'read', input);
    return this.db.all<CommentRow>(`
      SELECT * FROM p1_delivery_comments WHERE project_id=? AND task_id=? AND delivery_version=?
      ORDER BY created_at,id`, target.projectId, target.taskId, target.deliveryVersion).map(view);
  }

  async compare(caller: CallerContext, input: { taskId: string; fromVersion: number; toVersion: number }): Promise<CandidateCompareResult> {
    const from = this.resolveDelivery(caller, 'read', { taskId: input.taskId, deliveryVersion: input.fromVersion });
    const request = CandidateCompareRequest.safeParse({ projectId: from.projectId, taskId: from.taskId,
      fromVersion: input.fromVersion, toVersion: input.toVersion });
    if (!request.success) throw new RdError(ErrorCodes.validation, '请选择从旧到新的两个成果版本');
    const to = this.resolveDelivery(caller, 'read', { taskId: from.taskId, deliveryVersion: input.toVersion });
    if (from.kind !== 'coding_delivery' || to.kind !== 'coding_delivery') return { status: 'unavailable', reason: 'incompatible_history' };
    if (!GitCommitSha.safeParse(from.commitSha).success || !GitCommitSha.safeParse(to.commitSha).success) {
      return { status: 'unavailable', reason: 'missing_evidence' };
    }
    const raw = await this.evidence.compare(request.data);
    const confirmedFrom = this.resolveDelivery(caller, 'read', { taskId: input.taskId, deliveryVersion: input.fromVersion });
    const confirmedTo = this.resolveDelivery(caller, 'read', { taskId: confirmedFrom.taskId, deliveryVersion: input.toVersion });
    const result = CandidateCompareResult.safeParse(raw);
    if (!result.success) return { status: 'unavailable', reason: 'missing_evidence' };
    if (result.data.status === 'available' && (
      confirmedFrom.projectId !== from.projectId || confirmedFrom.taskId !== from.taskId ||
      confirmedFrom.commitSha !== from.commitSha || confirmedTo.commitSha !== to.commitSha ||
      result.data.fromVersion !== input.fromVersion || result.data.toVersion !== input.toVersion ||
      result.data.fromSha !== from.commitSha || result.data.toSha !== to.commitSha
    )) return { status: 'unavailable', reason: 'incompatible_history' };
    return result.data;
  }

  private replay(caller: CallerContext, target: ScopedDeliveryRef, key: string, hash: string): DeliveryComment | undefined {
    const previous = this.db.get<CommentRow>(`
      SELECT * FROM p1_delivery_comments WHERE project_id=? AND task_id=? AND delivery_version=? AND author_user_id=? AND idempotency_key=?`,
    target.projectId, target.taskId, target.deliveryVersion, caller.subjectId, key);
    if (!previous) return undefined;
    if (previous.request_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '该请求键已用于不同批注');
    return view(previous);
  }

  private assertAnchor(target: PublishedDelivery, anchor: CandidateAnchor): void {
    if (target.kind !== 'coding_delivery' || !target.baseSha || !target.commitSha) anchorFailure('unavailable');
    if (target.baseSha !== anchor.baseSha || target.commitSha !== anchor.commitSha) anchorFailure('sha_mismatch');
  }

  async add(caller: CallerContext, input: DeliveryRef & { anchor: CandidateAnchor; text: string }, key: string): Promise<DeliveryComment> {
    const target = this.resolveDelivery(caller, 'comment', input);
    if (caller.kind !== 'user') throw new RdError(ErrorCodes.forbidden, '成果批注需要已登录用户');
    const parsed = CandidateAnchorRequest.safeParse({
      projectId: target.projectId, taskId: target.taskId, deliveryVersion: target.deliveryVersion, anchor: input.anchor,
    });
    if (!parsed.success || !input.text?.trim() || input.text.length > 2000 || !key?.trim() || key.length > 300) {
      throw new RdError(ErrorCodes.validation, '批注需提供有效位置、正文和请求键');
    }
    const { anchor } = parsed.data;
    const hash = requestHash({ anchor, text: input.text });
    const previous = this.replay(caller, target, key, hash);
    if (previous) return previous;
    this.assertAnchor(target, anchor);
    const validity = CandidateAnchorResult.safeParse(await this.evidence.validateAnchor(parsed.data));
    return this.db.tx(() => {
      const current = this.resolveDelivery(caller, 'comment', input);
      if (current.taskId !== target.taskId || current.projectId !== target.projectId) {
        throw new RdError(ErrorCodes.not_found, '成果不存在或不可见');
      }
      const concurrent = this.replay(caller, current, key, hash);
      if (concurrent) return concurrent;
      this.assertAnchor(current, anchor);
      if (!validity.success) anchorFailure('unavailable');
      if (!validity.data.valid) anchorFailure(validity.data.reason);
      const id = 'comment_' + randomUUID();
      const createdAt = this.now();
      this.db.run(`
        INSERT INTO p1_delivery_comments(
          id,project_id,task_id,delivery_version,base_sha,commit_sha,path,side,line,text,author_user_id,created_at,idempotency_key,request_hash
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, target.projectId, target.taskId, target.deliveryVersion, anchor.baseSha, anchor.commitSha, anchor.path, anchor.side,
      anchor.line, input.text, caller.subjectId, createdAt, key, hash);
      return { id, projectId: target.projectId, taskId: target.taskId, deliveryVersion: target.deliveryVersion, anchor,
        text: input.text, authorUserId: caller.subjectId, createdAt, reviewId: null };
    });
  }

  /** Runs inside the same transaction that inserted the review and queued its rework command. */
  linkToDecision(target: ScopedDeliveryRef, reviewId: string, commentIds: readonly string[]): void {
    if (commentIds.length === 0) return;
    if (!this.db.raw.isTransaction) throw new Error('Delivery comments must be linked inside the decision transaction');
    if (new Set(commentIds).size !== commentIds.length) throw new RdError(ErrorCodes.validation, '批注选择有重复');
    const ids = JSON.stringify(commentIds);
    const eligible = this.db.get<{ count: number }>(`
      SELECT COUNT(*) AS count FROM p1_delivery_comments c
      JOIN reviews r ON r.id=? AND r.task_id=c.task_id AND r.delivery_version=c.delivery_version
      WHERE c.project_id=? AND c.task_id=? AND c.delivery_version=? AND c.review_id IS NULL
        AND c.id IN (SELECT value FROM json_each(?))`, reviewId, target.projectId, target.taskId, target.deliveryVersion, ids);
    if (eligible?.count !== commentIds.length) throw new RdError(ErrorCodes.validation, '批注不属于当前成果或已提交');
    this.db.run(`
      UPDATE p1_delivery_comments SET review_id=? WHERE project_id=? AND task_id=? AND delivery_version=?
        AND review_id IS NULL AND id IN (SELECT value FROM json_each(?))`,
    reviewId, target.projectId, target.taskId, target.deliveryVersion, ids);
  }
}
