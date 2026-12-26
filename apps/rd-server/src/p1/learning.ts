import {
  ErrorCodes, GrowthLearningDecision, GrowthLearningDraft, GrowthLearningPage, RdError, requestHash, type CallerContext,
  type GrowthLearningProposal,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { employeeProjectPermission } from './employee-project-permissions';
import { sanitizeEvidenceText } from '../evidence-text';
import { buildLearningDraft } from './learning-methods';
import { collectLearningSignals, type LearningScope } from './learning-sources';
import type { ProjectAccess } from './ports';
import { recordP1Audit } from './project-access';
import { migratePracticeChecks, P1Practice } from './learning-practice';
import { GrowthTrials } from './trials';
import type { TrialResources } from './trial-verifier';

export function migrateP1Learning(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Learning migration requires a batch transaction');
  db.exec(`
    CREATE TABLE p1_learning_reviews (
      project_id TEXT NOT NULL REFERENCES projects(id),
      employee_id TEXT NOT NULL REFERENCES employees(id),
      template_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 1),
      state TEXT NOT NULL CHECK (state IN ('draft','ready','dismissed')),
      draft_json TEXT,
      actor_issuer TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES auth_users(id),
      request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY(project_id,employee_id,template_id,issue_id,version),
      UNIQUE(project_id,employee_id,actor_issuer,actor_id,request_key)
    );
    CREATE INDEX p1_learning_evidence_by_task ON evidence(task_id,created_at);
    CREATE INDEX p1_learning_feedback_by_review ON memory_recurrences(review_id,project_id);
  `);
  migratePracticeChecks(db);
}

type State = GrowthLearningProposal['state'];
type Target = { projectId: string; employeeId: string };
type Saved = { proposal_id: string; version: number; state: State; draft_json: string | null };
type Entry = { issueId: string; draftJson: string | null; item: GrowthLearningProposal };
const changed = () => new RdError(ErrorCodes.version_conflict, '提案或来源已变化，请刷新后重新核对');

function nextState(state: State, action: GrowthLearningDecision['action']): State {
  if (action === 'reopen' && state === 'dismissed') return 'draft';
  if (action === 'ready' && state === 'draft') return 'ready';
  if (action === 'dismiss' && state !== 'dismissed') return 'dismissed';
  if (action === 'edit' && state !== 'dismissed') return 'draft';
  throw new RdError(ErrorCodes.illegal_transition, '当前状态不支持此操作');
}

function checkedDraft({ method, cases }: GrowthLearningDraft) {
  const fields = [method.trigger, method.exclude, method.stopWhen, ...method.steps, ...method.checks, ...cases.flatMap(c => [c.goal, c.expected])];
  if (fields.some(text => sanitizeEvidenceText(text, { maxBytes: 2000 }).text !== text)) {
    throw new RdError(ErrorCodes.validation, '请移除凭证、本机路径和控制字符');
  }
  return JSON.stringify({ method, cases });
}

// Earlier drafts lacked stop conditions. Never silently approve an incomplete or malformed saved draft.
function readSavedDraft(value: string) {
  try { return GrowthLearningDraft.safeParse(JSON.parse(value)).data; } catch { return; }
}

/** Live project evidence produces drafts without writing on GET. Only deliberate review decisions are persisted.
 * A new employee revision, a changed source or a correction invalidates the previous review. No execution path reads this table. */
export class P1Learning {
  readonly practice: P1Practice;
  readonly trials: GrowthTrials;
  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly now = () => new Date().toISOString(),
    resources?: TrialResources) {
    this.practice = new P1Practice(db, access, this, now);
    this.trials = new GrowthTrials(db, access, this.practice, now, resources);
  }

  private scope(caller: CallerContext, { projectId, employeeId }: Target, until: string) {
    const { role } = this.access.require(caller, 'read', { kind: 'employee', projectId, resourceId: employeeId });
    const assignment = this.db.get<{ templateId: string; revisionId: string | null; assignedAt: string }>(`
      SELECT e.template_id AS templateId,e.active_revision_id AS revisionId,ep.created_at AS assignedAt
        FROM employees e JOIN employee_projects ep ON ep.employee_id=e.id
        WHERE ep.project_id=? AND e.id=? AND e.state='ready' AND ep.status='ready'`, projectId, employeeId);
    if (!assignment || caller.kind !== 'user' || !employeeProjectPermission(this.db, employeeId, projectId).read) {
      throw new RdError(ErrorCodes.not_found, '员工未在此项目启用');
    }
    const since = new Date(Date.parse(until) - 30 * 86_400_000).toISOString();
    return { projectId, employeeId, ...assignment, since, until, canManage: role === 'owner' };
  }

  private project(scope: LearningScope & { canManage: boolean }) {
    const { projectId, employeeId, templateId, revisionId, assignedAt, since, until, canManage } = scope;
    const signals = collectLearningSignals(this.db, scope);
    const latest = this.db.raw.prepare(`SELECT proposal_id,version,state,draft_json FROM p1_learning_reviews
      WHERE project_id=? AND employee_id=? AND template_id=? AND issue_id=? ORDER BY version DESC LIMIT 1`);
    const entries: Entry[] = signals.issues.slice(0, 30).map(issue => {
      const issueId = issue.key;
      const generated = buildLearningDraft(templateId, issue);
      const id = 'gl_' + requestHash([projectId, employeeId, templateId, revisionId, assignedAt,
        issueId, issue.fingerprint, generated]).replace(/^sha256:/, '');
      const prior = latest.get(projectId, employeeId, templateId, issueId) as Saved | undefined;
      const edited = prior?.proposal_id === id && prior.draft_json ? readSavedDraft(prior.draft_json) : undefined;
      const stale = !!prior && (prior.proposal_id !== id || (prior.draft_json !== null && !edited));
      const draftJson = stale ? null : prior?.draft_json ?? null;
      const draft = edited ?? generated;
      return { issueId, draftJson, item: {
        id, version: prior?.version ?? 1, state: stale ? 'draft' : prior?.state ?? 'draft', changed: stale,
        priority: issue.priority, signal: issue.signal, title: issue.title, lastSeenAt: issue.lastSeenAt,
        taskCount: issue.taskCount, resolvedCount: issue.resolvedCount, evidence: issue.evidence,
        remediationMinutes: issue.remediationMinutes, remediationTaskCount: issue.remediationTaskCount, ...draft,
      } };
    });
    const page = GrowthLearningPage.parse({ projectId, employeeId, templateId, since, until, canManage,
      items: entries.map(row => row.item), truncated: signals.truncated || signals.issues.length > entries.length });
    return { entries, page };
  }

  page(caller: CallerContext, target: Target): GrowthLearningPage {
    return this.project(this.scope(caller, target, this.now())).page;
  }

  decide(caller: CallerContext, target: { employeeId: string; proposalId: string }, body: GrowthLearningDecision,
    key: string): GrowthLearningPage {
    const input = GrowthLearningDecision.parse(body);
    const { projectId } = input;
    const { employeeId, proposalId } = target;
    if (!key || key.length > 180 || /\s/.test(key)) throw new RdError(ErrorCodes.validation, '幂等键无效');
    return this.db.tx(() => {
      const at = this.now();
      const scope = this.scope(caller, { projectId, employeeId }, at);
      if (!scope.canManage) throw new RdError(ErrorCodes.forbidden, '仅项目负责人可以管理成长提案');
      this.access.require(caller, 'manage_project', { projectId, kind: 'project' });
      const previous = this.db.get<{ request_hash: string }>(`SELECT request_hash FROM p1_learning_reviews
        WHERE project_id=? AND employee_id=? AND actor_issuer=? AND actor_id=? AND request_key=?`,
      projectId, employeeId, caller.issuer, caller.subjectId, key);
      const digest = requestHash({ target, input });
      if (previous && previous.request_hash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '相同请求键的内容不一致');
      const { entries, page } = this.project(scope);
      // A retry can only receive the freshly authorized view, never a cached copy of revoked source material.
      if (previous) return page;
      const entry = entries.find(row => row.item.id === proposalId);
      if (!entry || entry.item.version !== input.expectedVersion) throw changed();
      const state = nextState(entry.item.state, input.action);
      const version = input.expectedVersion + 1;
      // Pin exactly what was approved even when the owner kept the generated exercise unchanged.
      const draft = input.action === 'edit' ? checkedDraft(input)
        : input.action === 'ready' ? checkedDraft(entry.item) : entry.draftJson;
      this.db.run(`INSERT INTO p1_learning_reviews (project_id,employee_id,template_id,issue_id,proposal_id,version,state,
        draft_json,actor_issuer,actor_id,request_key,request_hash,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      projectId, employeeId, scope.templateId, entry.issueId, proposalId, version, state, draft,
      caller.issuer, caller.subjectId, key, digest, at);
      recordP1Audit(this.db, caller, { projectId, employeeId, action: 'growth.learning.' + input.action,
        targetType: 'learning', targetId: proposalId, version, summary: '已更新成长提案，未改变员工配置' }, at);
      const updated = page.items.find(item => item.id === proposalId)!;
      Object.assign(updated, { version, state, changed: false },
        input.action === 'edit' ? { method: input.method, cases: input.cases } : {});
      return page;
    });
  }
}
