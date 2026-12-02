import { randomUUID } from 'node:crypto';
import { ErrorCodes, KnowledgeSnapshot, RdError, verifyKnowledgeSnapshot } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';

interface KnowledgeSnapshotRow {
  id: string;
  task_id: string;
  project_id: string;
  snapshot_json: string;
  snapshot_hash: string;
  created_at: string;
}

export interface StoredKnowledgeSnapshot {
  id: string;
  taskId: string;
  projectId: string;
  snapshot: KnowledgeSnapshot;
}

/**
 * Immutable knowledge retrieval evidence. A task references at most one snapshot; retries and
 * child sessions reuse it rather than silently querying a changed external knowledge base.
 */
export class KnowledgeSnapshotStore {
  constructor(private readonly db: Db) {}

  insert(taskId: string, projectId: string, snapshot: KnowledgeSnapshot): StoredKnowledgeSnapshot {
    const parsed = KnowledgeSnapshot.parse(snapshot);
    if (!verifyKnowledgeSnapshot(parsed)) throw new RdError(ErrorCodes.conflict, '知识快照校验失败');
    if (this.forTask(taskId)) throw new RdError(ErrorCodes.conflict, '知识快照已冻结，不能覆盖');
    const id = `ks_${randomUUID()}`;
    this.db.run(`INSERT INTO knowledge_snapshots(id,task_id,project_id,snapshot_json,snapshot_hash,created_at)
      VALUES (?,?,?,?,?,?)`, id, taskId, projectId, JSON.stringify(parsed), parsed.snapshotHash, parsed.createdAt);
    return { id, taskId, projectId, snapshot: parsed };
  }

  forTask(taskId: string): StoredKnowledgeSnapshot | undefined {
    const row = this.db.get<KnowledgeSnapshotRow>('SELECT * FROM knowledge_snapshots WHERE task_id = ?', taskId);
    return row ? this.load(row) : undefined;
  }

  byId(id: string): StoredKnowledgeSnapshot | undefined {
    const row = this.db.get<KnowledgeSnapshotRow>('SELECT * FROM knowledge_snapshots WHERE id = ?', id);
    return row ? this.load(row) : undefined;
  }

  private load(row: KnowledgeSnapshotRow): StoredKnowledgeSnapshot {
    const snapshot = KnowledgeSnapshot.parse(JSON.parse(row.snapshot_json));
    if (row.snapshot_hash !== snapshot.snapshotHash || !verifyKnowledgeSnapshot(snapshot)) {
      throw new RdError(ErrorCodes.conflict, '知识快照完整性校验失败');
    }
    return { id: row.id, taskId: row.task_id, projectId: row.project_id, snapshot };
  }
}
