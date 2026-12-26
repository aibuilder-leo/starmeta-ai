import {
  ErrorCodes, PracticeCheckDecision, PracticePair, PracticePreparation, RdError, requestHash,
  type CallerContext, type GrowthLearningProposal,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { sanitizeEvidenceText } from '../evidence-text';
import { P1Growth } from './growth';
import type { P1Learning } from './learning';
import type { ProjectAccess } from './ports';
import { recordP1Audit } from './project-access';

export function migratePracticeChecks(db: Db) {
  if (!db.raw.isTransaction) throw new Error('Practice checks require a batch transaction');
  db.exec(`
    CREATE UNIQUE INDEX p1_learning_proposal_revision ON p1_learning_reviews(project_id,employee_id,proposal_id,version);
    CREATE TABLE p1_practice_checks (
      project_id TEXT NOT NULL, employee_id TEXT NOT NULL, proposal_id TEXT NOT NULL, version INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('positive','negative','regression')),
      revision INTEGER NOT NULL CHECK (revision > 0), at TEXT NOT NULL,
      goal_hash TEXT, check_json TEXT, pairs_json TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES auth_users(id), actor_issuer TEXT NOT NULL,
      request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      FOREIGN KEY(project_id,employee_id,proposal_id,version)
        REFERENCES p1_learning_reviews(project_id,employee_id,proposal_id,version),
      PRIMARY KEY(project_id,employee_id,proposal_id,version,kind,revision),
      UNIQUE(project_id,employee_id,actor_id,actor_issuer,request_key),
      CHECK ((goal_hash IS NULL) = (check_json IS NULL))
    );
  `);
}

const kinds = ['positive', 'negative', 'regression'] as const;
type Slot = PracticePreparation['slots'][number];
type Target = { employeeId: string; projectId: string; proposalId: string; expectedVersion: number };
const changed = () => new RdError(ErrorCodes.version_conflict, '提案、来源或检查题已变化，请重新核对');
export const practiceGoalHash = (goal: string) => requestHash(goal.normalize('NFKC').replace(/[\s。！？,.!?]/gu, '').toLowerCase());

/** Build only from independent verification results already matched to the same acceptance check.
 * Review decisions and passes on unrelated work are never a substitute for a failed / repaired pair. */
export function practicePairs(item: GrowthLearningProposal): PracticePair[] {
  if (item.signal !== 'verification') return [];
  const result: PracticePair[] = [];
  for (const failed of item.evidence) {
    if (failed.kind !== 'failed' || !failed.baseSha || !failed.commitSha || !failed.planVersionId) continue;
    const repaired = item.evidence.find(row => row.kind === 'passed' && row.taskId === failed.taskId &&
      row.baseSha === failed.baseSha && row.planVersionId === failed.planVersionId &&
      row.employeeRevisionId === failed.employeeRevisionId && row.commitSha !== failed.commitSha &&
      row.sourceId !== failed.sourceId && Date.parse(row.at) >= Date.parse(failed.at));
    if (!repaired?.commitSha || result.some(pair => pair.taskId === failed.taskId)) continue;
    result.push(PracticePair.parse({
      taskId: failed.taskId, taskPublicNumber: failed.taskPublicNumber, planVersionId: failed.planVersionId, baseSha: failed.baseSha,
      failed: { evidenceId: failed.sourceId, commitSha: failed.commitSha },
      repaired: { evidenceId: repaired.sourceId, commitSha: repaired.commitSha },
    }));
  }
  return result;
}

export function practiceMemory(item: GrowthLearningProposal) {
  if (item.signal !== 'recurrence') return;
  const ref = item.evidence.find(row => row.kind === 'rejected' && row.memoryId && row.memoryRevision);
  if (ref?.memoryId && ref.memoryRevision) return { memoryId: ref.memoryId, revision: ref.memoryRevision };
}

/** Owner-only holdouts. The discovery, prompt, draft and employee execution paths have no read API for check_json. */
export class P1Practice {
  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly learning: P1Learning,
    private readonly now = () => new Date().toISOString()) {}

  // Match public goals against the same local selector used at dispatch. Do not load cloud hints,
  // expected answers or sealed exercises, and do not freeze any task or increment usage.
  private localRecall(caller: CallerContext, target: Target, item: GrowthLearningProposal): PracticePreparation['localRecall'] {
    const ref = practiceMemory(item);
    if (!ref) return;
    const { memoryId, revision } = ref;
    const growth = new P1Growth(this.db, this.access, this.now);
    const cases: NonNullable<PracticePreparation['localRecall']>['cases'] = [];
    for (const [index, { goal, kind }] of item.cases.entries()) {
      if (kind === 'regression') continue;
      const result = growth.recall(caller, { employeeId: target.employeeId, projectId: target.projectId, goal });
      const selected = result.items.some(memory => memory.id === memoryId && memory.revision === revision);
      cases.push({ caseNumber: index + 1, kind, selected });
    }
    return { memoryId, revision, cases };
  }

  current(caller: CallerContext, target: Target, includePreview = true) {
    const { projectId, employeeId, proposalId, expectedVersion } = target;
    this.access.require(caller, 'manage_project', { projectId, kind: 'project' });
    const page = this.learning.page(caller, { projectId, employeeId });
    if (caller.kind !== 'user' || !page.canManage) throw new RdError(ErrorCodes.forbidden, '仅项目负责人可准备独立检查');
    const item = page.items.find(row => row.id === proposalId);
    if (!item || item.state !== 'ready' || item.version !== expectedVersion) throw changed();
    const binding = [projectId, employeeId, proposalId, expectedVersion] as const;
    const latest = this.db.all<{ kind: Slot['kind']; revision: number; at: string; goal_hash: string | null }>(`
      SELECT kind,revision,at,goal_hash FROM (
        SELECT kind,revision,at,goal_hash,ROW_NUMBER() OVER (PARTITION BY kind ORDER BY revision DESC) AS position
        FROM p1_practice_checks WHERE project_id=? AND employee_id=? AND proposal_id=? AND version=?
      ) WHERE position=1`, ...binding);
    const slots = kinds.map(kind => {
      const slot = latest.find(entry => entry.kind === kind);
      return { kind, revision: slot?.revision ?? 0, updatedAt: slot?.at ?? null, sealed: Boolean(slot?.goal_hash) };
    });
    const localRecall = includePreview ? this.localRecall(caller, target, item) : undefined;
    const view = PracticePreparation.parse({ employeeId, projectId, proposalId, version: expectedVersion,
      pairs: practicePairs(item), slots, ...(localRecall ? { localRecall } : {}) });
    return { view, item, binding, latest };
  }

  read(caller: CallerContext, target: Target) {
    return this.current(caller, target).view;
  }

  decide(caller: CallerContext, path: Pick<Target, 'employeeId' | 'proposalId'>, input: PracticeCheckDecision, key: string) {
    const body = PracticeCheckDecision.parse(input);
    const { projectId, expectedVersion, kind, expectedRevision, action } = body;
    if (!key || key.length > 180 || /\s/.test(key)) throw new RdError(ErrorCodes.validation, '幂等键无效');
    return this.db.tx(() => {
      const { item, view, binding, latest } = this.current(caller, { ...path, projectId, expectedVersion });
      const previous = this.db.get<{ request_hash: string }>(`SELECT request_hash FROM p1_practice_checks
        WHERE project_id=? AND employee_id=? AND actor_id=? AND actor_issuer=? AND request_key=?`,
      projectId, path.employeeId, caller.subjectId, caller.issuer, key);
      const digest = requestHash([path, body]);
      if (previous) {
        if (previous.request_hash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '相同请求键的内容不一致');
        return view;
      }
      const slot = view.slots.find(row => row.kind === kind)!;
      if (slot.revision !== expectedRevision || (action === 'withdraw' && !slot.sealed)) throw changed();
      let sealed: string | null = null, hash: string | null = null;
      if (body.action === 'seal') {
        const { goal, expected } = body;
        if ([goal, expected].some(text => sanitizeEvidenceText(text, { maxBytes: 2000 }).text !== text)) {
          throw new RdError(ErrorCodes.validation, '请移除凭证、本机路径和控制字符');
        }
        hash = practiceGoalHash(goal);
        if (item.cases.some(row => practiceGoalHash(row.goal) === hash) || latest.some(row => row.kind !== kind && row.goal_hash === hash)) {
          throw new RdError(ErrorCodes.validation, '请另选未在公开练习和其他检查题中出现的任务');
        }
        sealed = JSON.stringify({ goal, expected });
      }
      const at = this.now();
      const revision = expectedRevision + 1;
      this.db.run(`INSERT INTO p1_practice_checks(project_id,employee_id,proposal_id,version,kind,revision,at,
        goal_hash,check_json,pairs_json,actor_id,actor_issuer,request_key,request_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...binding, kind, revision, at, hash, sealed, JSON.stringify(view.pairs),
      caller.subjectId, caller.issuer, key, digest);
      recordP1Audit(this.db, caller, { projectId, employeeId: path.employeeId, action: 'growth.practice.' + action, targetType: 'learning',
        targetId: path.proposalId, version: expectedVersion, summary: action === 'seal' ? '已封存一项独立检查' : '已撤下独立检查' }, at);
      Object.assign(slot, { revision, sealed: action === 'seal', updatedAt: at });
      return view;
    });
  }
}
