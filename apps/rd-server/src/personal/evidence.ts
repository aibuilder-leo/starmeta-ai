import {
  GitCommitSha, ManualConfirmation, PersonalEvidence, PersonalTask, PreviewDeliveryVerification, requestHash,
  type TaskState, type WaitReason,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { knowledgeRedactor } from '../knowledge/redaction';

const redact = knowledgeRedactor();
function excerpt(text: string, limit: number) {
  const clean = redact(text).replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/(?:口令|密码|令牌|密钥|cookie|authorization)\s*[:：=]\s*[^\n]+/giu, '[已隐藏]')
    .replace(/\s+/gu, ' ').trim();
  return clean.length <= limit ? clean : clean.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// The caller checks project access on every read. Keep the project predicate on the
// actual lookup too, and never follow a child or a cross-project relationship.
const taskQuery = `SELECT id, project_id AS projectId, public_number AS publicNumber, title
  FROM tasks WHERE project_id=? AND parent_task_id IS NULL AND trial=0`;

function taskView(row: PersonalTask) {
  return PersonalTask.parse({ ...row, title: excerpt(row.title, 160) || row.publicNumber });
}

export function listPersonalTasks(db: Db, projectId: string): PersonalTask[] {
  return db.all<PersonalTask>(taskQuery + ' ORDER BY updated_at DESC, id DESC LIMIT 60', projectId).map(taskView);
}

export function personalTask(db: Db, projectId: string, taskId: string): PersonalTask | undefined {
  const row = db.get<PersonalTask>(taskQuery + ' AND id=?', projectId, taskId);
  return row && taskView(row);
}

interface Work {
  publicNumber: string; version: number; state: TaskState; wait: WaitReason | null; kind: string;
}
interface Delivery {
  id: string; kind: string; evidenceId: string | null; sha: string | null;
  passed: number | null; rangeCheck: string | null; checks: string | null;
}
interface Decision { id: string; decision: string; comment: string | null; evidenceId: string | null; version: number }

function parseChecks(raw: string | null | undefined) {
  if (!raw) return;
  try { return PreviewDeliveryVerification.shape.checks.safeParse(JSON.parse(raw)).data; }
  catch { return; }
}

function manuallyChecked(db: Db, taskId: string, review: Decision, required: number[]) {
  const event = db.get<{ data: string }>(`SELECT payload_json AS data FROM run_events
    WHERE task_id=? AND type='delivery.manual_checked' AND json_valid(payload_json)
      AND json_extract(payload_json,'$.reviewId')=? AND json_extract(payload_json,'$.deliveryVersion')=?
    ORDER BY id DESC LIMIT 1`, taskId, review.id, review.version);
  if (!event) return false;
  const confirmation = ManualConfirmation.safeParse(JSON.parse(event.data).confirmation).data;
  return confirmation?.evidenceId === review.evidenceId && confirmation?.checkIndexes.length === required.length &&
    required.every((index, i) => index === confirmation.checkIndexes[i]);
}

const waitLabels: Record<WaitReason, string> = {
  question: '尚待澄清', plan: '等待方案确认', review: '等待验收', resource: '等待执行资源',
  gate: '等待审批', publish: '发布结果待核对',
};
const stateLabels: Record<TaskState, string> = {
  understanding: '正在梳理需求', waiting: '等待处理', running: '正在执行', verifying: '正在验证', review: '等待验收',
  done: '流程已结束', partial: '部分完成', failed: '执行失败', stopped: '执行已暂停', cancelled: '任务已取消', queued: '正在排队',
};

function handoffFor(db: Db, taskId: string) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_work_handoffs'")) return;
  // Mirror P1Handoffs.stillAssignable without loading identities, drafts or notes.
  const row = db.get<{ id: string; state: string; current: number; assignable: number }>(`
    SELECT h.id,h.state,t.responsible_user_id IS h.recipient_id AS current,
      (t.responsible_user_id IS h.previous_owner_id
        AND EXISTS (SELECT 1 FROM p1_project_members m WHERE m.project_id=t.project_id AND m.user_id=h.sender_id AND m.role='owner')
        AND EXISTS (SELECT 1 FROM p1_project_members m WHERE m.project_id=t.project_id AND m.user_id=h.recipient_id AND m.role!='viewer')
      ) AS assignable
    FROM p1_work_handoffs h JOIN tasks t ON t.id=h.task_id
    WHERE h.task_id=? ORDER BY h.state='pending' DESC,h.rowid DESC LIMIT 1`, taskId);
  if (!row) return;
  const label = row.state === 'pending'
    ? (row.assignable ? '交接待确认，接收人尚未接手' : '原交接暂不可接收，请核对当前负责人和双方项目权限')
    : row.state === 'accepted' ? (row.current ? '交接已确认，负责人已更新' : '交接后负责人已变更') : '交接已撤回';
  return { id: row.id, label };
}

function disputeFor(db: Db, projectId: string, taskId: string, version: number) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_false_pass_marks'")) return;
  return db.get<{ version: number; reason: string | null }>(`
    SELECT m.version,h.reason FROM p1_false_pass_marks m LEFT JOIN p1_false_pass_history h
    ON h.task_id=m.task_id AND h.delivery_version=m.delivery_version AND h.version=m.version AND h.active=1
    WHERE m.project_id=? AND m.task_id=? AND m.delivery_version=? AND m.active=1`, projectId, taskId, version);
}

// Only the goal verifier can supply failures classified from the frozen plan and command receipts.
// Keep the normal personal evidence view conservative and leave every manual check in force.
export function personalEvidence(db: Db, projectId: string, taskId: string,
  optional?: { evidenceId: string; failedChecks: ReadonlySet<number> }): PersonalEvidence | undefined {
  const work = db.get<Work>(`SELECT public_number AS publicNumber, delivery_version AS version, state,
    wait_reason AS wait, work_kind AS kind FROM tasks
    WHERE project_id=? AND id=? AND parent_task_id IS NULL AND trial=0`, projectId, taskId);
  if (!work) return;
  // As in the workbench, bind checks to the published candidate, never the newest test attempt.
  const delivery = db.get<Delivery>(`SELECT a.id,a.kind,e.id AS evidenceId,e.commit_sha AS sha,
    e.passed,e.range_check AS rangeCheck,e.checks_json AS checks
    FROM artifacts a LEFT JOIN evidence e ON e.id=a.evidence_id AND e.task_id=a.task_id
      AND e.delivery_version=a.delivery_version AND e.base_sha=a.base_sha
      AND ((a.kind='report' AND e.commit_sha=e.base_sha) OR (a.kind='coding_delivery' AND e.commit_sha=a.sha256))
    WHERE a.task_id=? AND a.delivery_version=? AND a.delivery_version>0 AND a.kind IN ('coding_delivery','report')
    ORDER BY a.rowid DESC LIMIT 1`, taskId, work.version);
  // Rework advances tasks.delivery_version immediately, before the next delivery exists.
  const decisions = db.all<Decision>(`SELECT id,delivery_version AS version,decision,comment,evidence_id AS evidenceId
    FROM reviews WHERE task_id=? AND delivery_version IN (?,?) AND delivery_version>0
    ORDER BY delivery_version DESC,rowid DESC LIMIT 2`, taskId, work.version, work.version - 1);
  const review = decisions.find(r => r.version === work.version);
  const rejected = decisions.find(r => r.decision === 'reject');
  const dispute = disputeFor(db, projectId, taskId, work.version);
  const handoff = handoffFor(db, taskId);
  const sha = GitCommitSha.safeParse(delivery?.sha).data;
  const rows = sha ? parseChecks(delivery?.checks) : undefined;
  const unverified = rows?.flatMap((row, i) => row.result === 'unverified' ? [i] : []) ?? [];
  const manual = review?.decision === 'accept' && review.evidenceId === delivery?.evidenceId &&
    unverified.length > 0 && manuallyChecked(db, taskId, review, unverified);
  const open = rows?.filter((r,i) => r.result === 'fail'
    ? !(optional && delivery?.kind === 'coding_delivery' && optional.evidenceId === delivery.evidenceId && optional.failedChecks.has(i))
    : r.result === 'unverified' && !manual) ?? [];
  const unresolved = new Set(open);
  const checks = [...open, ...(rows ?? []).filter(row => !unresolved.has(row))].slice(0, 16).map(row => {
    const label = row.result === 'pass' ? '通过' : row.result === 'fail' ? '未通过' : manual ? '已人工核对' : '未验证';
    return `【${label}】${excerpt(row.text, 360)}`;
  });

  const report = delivery?.kind === 'report';
  const verified = rows && (report || rows.length > 0) && delivery?.passed === 1 &&
    delivery.rangeCheck === 'pass' && !open.length;
  const live = work.state === 'waiting' && work.wait ? waitLabels[work.wait] : stateLabels[work.state];
  let status: PersonalEvidence['status'], conclusion: string;
  if (dispute) {
    status = 'disputed'; conclusion = '已登记假通过，原验收结论需要复核';
  } else if (rejected && (review?.decision === 'reject' || (!delivery && !review))) {
    status = 'rejected';
    conclusion = `第 ${rejected.version} 版已退回` + (review ? '' : `，第 ${work.version} 版尚未交付`);
  } else if (review?.decision === 'partial' || work.state === 'partial') {
    status = 'partial'; conclusion = '仅部分完成，仍需核对剩余条件';
  } else if (review?.decision === 'accept') {
    status = verified && review.evidenceId === delivery?.evidenceId && work.state === 'done' ? 'accepted' : 'unknown';
    conclusion = status === 'accepted' ? (report ? '报告已验收' : '当前交付已验收') : '有验收记录，但当前版本的证据不足或不一致';
  } else if (work.state === 'review' || (work.state === 'waiting' && work.wait === 'review')) {
    status = 'needs_review'; conclusion = delivery && rows ? '已有交付，尚待人工验收' : '待验收，当前交付证据不足';
  } else if (['waiting','stopped','failed','cancelled'].includes(work.state)) {
    status = 'blocked'; conclusion = '尚不能确认完成';
  } else if (work.state === 'done') {
    status = 'unknown'; conclusion = work.kind === 'review' ? '评审流程结束，不能据此确认改动已修复' : '未找到本版的人工验收记录';
  } else {
    status = 'in_progress'; conclusion = '本版尚无验收结果';
  }
  // The version shown next to "rejected" is the one that was actually declined.
  const version = status === 'rejected' && rejected ? rejected.version : work.version || null;
  const subject = work.publicNumber + (version && status !== 'rejected' ? ` 第 ${version} 版` : '');
  const reasonText = dispute?.reason || (status === 'rejected' ? rejected?.comment : status === 'partial' ? review?.comment : null);
  const reason = reasonText && excerpt(reasonText, 600);
  const scope = report ? '报告不证明线上效果。' : '当前记录不证明线上已恢复。';
  const gap = open.length ? `有 ${open.length} 项未通过或待核实。` : '';
  const summary = `${subject} · ${live}。${conclusion}。${gap}${scope}`;
  const concern = reason || (status !== 'accepted' && rejected?.comment ? excerpt(rejected.comment, 300) : '');
  const steps = [
    sha ? `核对${report ? '报告基线' : '候选提交'} ${sha.slice(0, 12)} 与待复核版本是否一致。` : '先取得对应版本的交付和验证记录，核对候选提交。',
    ...(concern ? [`复核原意见「${concern}」。`] : []),
    ...open.slice(0, 4).map(c => `复测「${excerpt(c.text, 160)}」，记录预期、实际结果与证据。`),
    ...(open.length > 4 ? [`另有 ${open.length - 4} 项，请在原工作项逐条核对。`] : []),
    report ? '核对报告的原始引用与适用范围，缺失的证据单列。' : '在目标环境复现原问题，记录环境、版本和结果，再判断是否解决。',
  ];
  const retestDraft = [`${subject} 复核清单`, ...steps.map((step, i) => `${i + 1}. ${step}`)].join('\n');
  const next = status === 'accepted' ? '如需确认线上效果，还需核对实际环境。' :
    work.state === 'cancelled' ? '请确认是否仍需继续跟进。' :
    open.length ? `尚有 ${open.length} 项需复核，先核对「${excerpt(open[0]!.text, 160)}」。` :
    '建议在原工作项核对最新交付及对应的验证记录。';
  const replyDraft = `${subject}，${conclusion}。${reason ? '需要核对「' + reason + '」。' : ''}${handoff ? handoff.label + '。' : ''}${next}`;
  const result = { taskId, publicNumber: work.publicNumber, state: work.state, deliveryVersion: version, status, summary,
    ...(reason ? { reason } : {}), checks, ...(handoff ? { handoff: handoff.label } : {}), retestDraft, replyDraft };
  // Existing watches compare this fingerprint. Preserve the stored calculation so a wording change can't send a notice.
  const fingerprint = requestHash([result, delivery?.id, delivery?.evidenceId, review?.id, handoff?.id, dispute?.version]);
  const handover = handoff ? handoff.label + '。' : '';
  if (status === 'accepted') {
    result.summary = subject + (report ? '的报告已验收。' : '已验收。') + '线上效果还要单独核实。';
    result.replyDraft = result.summary + handover;
  } else if (status === 'needs_review' && open.length) {
    const first = open[0]!;
    const issue = first.result === 'fail' ? '没通过' : '还没验证';
    result.summary = subject + '还没验收。' + (open.length > 1 ? `有 ${open.length} 项要核对。` : '');
    result.replyDraft = result.summary + `「${excerpt(first.text, 160)}」${issue}，请先核对这一项。` + handover;
  }
  return PersonalEvidence.parse({ ...result, fingerprint });
}
