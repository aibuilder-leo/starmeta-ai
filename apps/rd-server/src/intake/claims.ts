import { z } from 'zod';
import { ErrorCodes, IntakeRepairPaths, IntakeRule, RdError, requestHash, type IntakeIssue } from '@starmeta-ai/contracts/rd';
import type { CardActor, CardSource } from '../chat/task-start';
import type { Db } from '../db';
import { coversIssue } from '../goals/guard';
import type { TaskRow } from '../store';
import type { Detail } from './galaxy';

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const IntakeRef = z.strictObject({
  binding: digest, issue: z.string().regex(/^[1-9]\d{0,18}$/), round: z.int().positive(),
  version: z.int().positive(), grant: z.int().positive(), digest,
  repairPaths: IntakeRepairPaths.optional(), delegated: z.boolean(), baseSha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  repairTarget: z.literal('ezone-review').optional(),
});
type Ref = z.infer<typeof IntakeRef>;

export type Binding = { id: string; project_id: string; version: number; owner_json: string; rule_json: string | null;
  enabled: number; grant_hash: string | null; armed_at: string | null; captured_at: string | null;
  valid_until: string | null; last_sync: string | null; problem: string | null };
export type Item = { issue: string; round: number; version: number; detail_json: string | null; digest: string | null;
  captured_at: string | null; decision: IntakeIssue['decision']; reason: string; updated_at: string };
export type Claim = { task_id: string; grant_version: number; digest: string; branch_json: string | null };

export function denied(): never { throw new RdError(ErrorCodes.forbidden, '接单授权、员工或问题状态已变化，请重新核对'); }
export function conflict(): never { throw new RdError(ErrorCodes.version_conflict, '接单记录已变化，请刷新后重试'); }

export function grantHash(db: Db, projectId: string, owner: CardActor, employeeId: string) {
  const membership = owner.kind === 'local' ? 'local' : db.get(
    "SELECT m.version, (SELECT MAX(rowid) FROM audit_log WHERE project_id=m.project_id AND target_type='member' " +
    "AND target_id=m.user_id AND action='member.revoke') AS revoked FROM p1_project_members m " +
    "WHERE project_id=? AND user_id=? AND role='owner'", projectId, owner.subjectId);
  const assignment = db.get("SELECT e.version,e.active_revision_id,a.created_at,p.version AS projectVersion,p.base_branch,p.repo_path " +
    "FROM employee_projects a JOIN employees e ON e.id=a.employee_id JOIN projects p ON p.id=a.project_id " +
    "WHERE a.employee_id=? AND a.project_id=? AND a.status='ready' AND e.state='ready' AND e.active_revision_id IS NOT NULL",
  employeeId, projectId);
  if (!membership || !assignment) return denied();
  return requestHash([owner, employeeId, membership, assignment]);
}

export function ruleOf(binding: Binding) {
  return binding.rule_json ? IntakeRule.parse(JSON.parse(binding.rule_json)) : null;
}

// Stopping pickup must not invalidate the grant that protects already accepted work.
// The latest switch event is durable across restarts and subsequent rule edits.
export function autoSwitch(db: Db, binding: string) {
  const last = db.get<{kind:string; event_key:string}>(
    "SELECT kind,event_key FROM intake_events WHERE binding=? AND object_key='auto_switch' ORDER BY rowid DESC LIMIT 1",binding);
  return { enabled:!last || last.kind==='auto.on', revision:last?.event_key ?? null };
}

export function activeRule(db: Db, binding: Binding) {
  const rule = ruleOf(binding);
  if (!binding.enabled || !rule || rule.mode === 'off' || Date.parse(rule.expiresAt) <= Date.now() ||
    db.get("SELECT 1 FROM settings WHERE key='kill_switch' AND value_json='true'") ||
    grantHash(db, binding.project_id, JSON.parse(binding.owner_json), rule.employeeId) !== binding.grant_hash) return denied();
  return rule;
}

export function claimOf(db: Db, binding: string, item: Pick<Item, 'issue'|'round'>) {
  return db.get<Claim>('SELECT * FROM intake_claims WHERE binding=? AND issue=? AND round=?',binding,item.issue,item.round);
}

export function recoveryOf(db: Db, binding: string, item: Pick<Item, 'issue'|'round'>) {
  return db.get<Pick<Claim,'task_id'|'grant_version'|'digest'> & {
    card_id:string; accepted_at:string; public_number:string; base_sha:string;
  }>('SELECT * FROM intake_recoveries WHERE binding=? AND issue=? AND round=?',binding,item.issue,item.round);
}

export function recoveredTaskId(db: Db, source: CardSource | undefined) {
  if (!source?.intakeRef) return;
  return recoveryOf(db,source.intakeRef.binding,source.intakeRef)?.task_id;
}
export const limitReason = '过去 24 小时接单数已达上限';
export function withinLimit(db: Db, binding: string, rule: IntakeRule) {
  if (rule.dailyLimit === 'unlimited') return true;
  return db.get<{ n:number }>('SELECT COUNT(*) AS n FROM intake_claims WHERE binding=? AND accepted_at>=?',
    binding,new Date(Date.now()-86400000).toISOString())!.n < rule.dailyLimit;
}
export function actionable(detail: Detail) {
  return detail.assigned && (detail.status === 'new' || detail.status === 'reopened');
}

function current(db: Db, project: string, employee: string, source: CardSource, ref: Ref) {
  const binding = db.get<Binding>('SELECT * FROM intake_bindings WHERE id=? AND project_id=?',ref.binding,project);
  const item = db.get<Item>('SELECT * FROM intake_items WHERE binding=? AND issue=?',ref.binding,ref.issue);
  if (!binding || !item?.detail_json || binding.version !== ref.grant || !binding.valid_until ||
    Date.parse(binding.valid_until) <= Date.now() || binding.captured_at !== item.captured_at ||
    requestHash(JSON.parse(binding.owner_json)) !== requestHash(source.startedBy) ||
    source.groupTeam || source.meetingAction || source.baseline || source.designTaskId || source.reviewEmployeeId ||
    item.round !== ref.round ||
    item.digest !== ref.digest || !actionable(JSON.parse(item.detail_json))) return denied();
  const rule = activeRule(db,binding);
  if (ref.repairTarget!==rule.repairTarget || (ref.repairTarget && (!ref.baseSha || source.startedBy.kind!=='user'))) return denied();
  if (rule.employeeId !== employee || rule.mode === 'observe' || (ref.delegated && rule.mode !== 'auto')) return denied();
  if (rule.repairPaths) {
    if (!ref.repairPaths || requestHash(rule.repairPaths) !== requestHash(ref.repairPaths) ||
        source.stage !== 'build' || Boolean(source.diffOnly)===Boolean(ref.repairTarget) ||
        source.buildEmployeeId !== employee || source.designEmployeeId) return denied();
  } else if (ref.repairPaths || source.stage !== 'analysis' || source.designEmployeeId !== employee ||
      source.buildEmployeeId || source.diffOnly) return denied();
  return { binding, item, rule };
}

// Called by bindCardTeam inside the task insertion transaction, after all asynchronous preparation.
export function bindIntake(db: Db, task: TaskRow, source: CardSource, ref: Ref) {
  const { binding, item, rule } = current(db,task.project_id,task.employee_id,source,ref);
  if (ref.delegated && !autoSwitch(db,binding.id).enabled) return denied();
  if (rule.goalOnly && ref.delegated && !coversIssue(db,binding.id,binding.version,JSON.parse(item.detail_json!))) return denied();
  if (item.version !== ref.version || item.captured_at !== binding.captured_at || binding.problem ||
      (item.decision !== 'ready' && (ref.delegated || item.decision !== 'pending')) ||
      (rule.repairPaths ? task.work_kind !== 'code' || task.task_kind !== 'coding'
        : task.work_kind !== 'analysis' || task.analysis_mode !== 'code_only') ||
      (ref.baseSha && ref.baseSha !== task.base_sha) || !withinLimit(db,binding.id,rule)) return denied();
  const recovered = recoveryOf(db,binding.id,item);
  if (recovered && (!ref.delegated || recovered.task_id !== task.id || recovered.card_id !== source.cardId ||
      recovered.digest !== ref.digest || recovered.base_sha !== ref.baseSha || recovered.grant_version !== binding.version))
    return denied();
  const now = new Date().toISOString();
  if (!db.run('INSERT OR IGNORE INTO intake_claims(binding,issue,round,grant_version,digest,card_id,task_id,accepted_at) ' +
    'VALUES(?,?,?,?,?,?,?,?)',binding.id,item.issue,item.round,binding.version,ref.digest,source.cardId,task.id,recovered?.accepted_at ?? now).changes) return conflict();
  db.run("UPDATE intake_items SET version=version+1,decision='accepted',reason=? WHERE binding=? AND issue=?",
    (recovered ? '接续迁移前任务 '+recovered.public_number : ref.delegated ? '员工已自动接单' : '已确认接单') +
      (rule.repairPaths ? '，分析并生成修复补丁' : '，只读分析'), binding.id,item.issue);
  if (!withinLimit(db,binding.id,rule)) {
    db.run("UPDATE intake_items SET version=version+1,decision='waiting',reason=? " +
      "WHERE binding=? AND decision IN ('ready','pending')",limitReason,binding.id);
  }
  db.run("INSERT INTO intake_events VALUES(?,?,?,?,?)",binding.id,source.cardId,'issue:'+item.issue,
    recovered ? 'claim.resumed' : ref.delegated ? 'employee.auto_claim' : 'owner.confirm',now);
}

export function assertIntakeTask(db: Db, task: Pick<TaskRow,'id'|'source_kind'|'source_ref_json'|'project_id'|'employee_id'>) {
  if (task.source_kind !== 'task_card') return;
  const source = JSON.parse(task.source_ref_json) as CardSource;
  if (!source.intakeRef) return;
  const ref = IntakeRef.parse(source.intakeRef);
  const {item} = current(db,task.project_id,task.employee_id,source,ref);
  if (claimOf(db,ref.binding,ref)?.task_id !== task.id) return denied();
  return JSON.parse(item.detail_json!) as Detail;
}
export function intakeTaskAllowed(db: Db, taskId: string) {
  const row = db.get<TaskRow>("SELECT * FROM tasks WHERE id=? AND source_kind='task_card'",taskId);
  if (!row) return true;
  try { assertIntakeTask(db,row); return true; } catch { return false; }
}
