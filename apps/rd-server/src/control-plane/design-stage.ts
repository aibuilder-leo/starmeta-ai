import { log } from '../log';
import { randomUUID } from 'node:crypto';
import { AnalysisReport, ErrorCodes, RdError, type CallerContext, type TaskCard } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import { CardSource, type CardActor, type DispatchCard } from '../chat/task-start';
import type { Store, TaskRow } from '../store';
import { parseEmployeeSkills } from './shared';
import { renderAnalysisReport } from '../observations';
import { sanitizeEvidenceText } from '../evidence-text';
import { contentHash } from '../runtime-files';
import { ProjectAccessError } from '../p1/project-access';

type Handoff = { state: 'pending' | 'done' | 'paused'; build_task_id: string | null; paused_reason: string | null };
export function designView(store: Store, task: TaskRow) {
  if (task.source_kind !== 'task_card') return null;
  const source = CardSource.safeParse(JSON.parse(task.source_ref_json));
  if (!source.success) return null;
  const s = source.data;
  const designId = s.stage === 'design' ? task.id : s.designTaskId;
  const h = designId ? store.database.get<Handoff>('SELECT * FROM design_handoffs WHERE design_task_id=?', designId) : undefined;
  const next = h?.state === 'done' && h.build_task_id ? store.getTask(h.build_task_id) : undefined;
  const continuedIn = s.stage === 'design' && next?.project_id === task.project_id && next.derived_from === task.id
    ? { taskId: next.id, publicNumber: next.public_number } : null;
  return { continuedIn, stage: s.stage, designTaskId: designId ?? null, buildTaskId: s.stage === 'build' ? task.id : h?.build_task_id ?? null,
    buildEmployeeId: s.buildEmployeeId, reviewEmployeeId: s.reviewEmployeeId, designEmployeeId: s.designEmployeeId,
    handoff: h ? { state: h.state, pausedReason: h.paused_reason } : null };
}

/** Freeze only the accepted report for this card and project into the build's task input. */
export function acceptedDesignInput(store: Store, projectId: string, source: CardSource, taskId?: string, deliveryVersion?: number) {
  const design = taskId && store.getTask(taskId);
  const linked = design && store.database.get(
    "SELECT 1 FROM card_stage_tasks WHERE card_id=? AND stage='design' AND project_id=? AND task_id=?",
    source.cardId, projectId, design.id);
  if (!design || !linked || source.stage !== 'build' || source.designTaskId !== design.id || design.project_id !== projectId ||
    design.work_kind !== 'analysis' || design.state !== 'done' || design.delivery_version !== deliveryVersion ||
    !store.reviews(design.id).some(r => r.delivery_version === deliveryVersion && r.decision === 'accept')) {
    throw new RdError(ErrorCodes.conflict, '开发任务缺少同一任务卡已通过的方案');
  }
  const agreed = CardSource.parse(JSON.parse(design.source_ref_json));
  if (agreed.stage !== 'design' || agreed.cardId !== source.cardId || agreed.diffOnly !== source.diffOnly ||
    JSON.stringify(agreed.acceptance) !== JSON.stringify(source.acceptance))
    throw new RdError(ErrorCodes.conflict, '开发任务与已确认的验收或交付范围不一致');
  const artifact = store.artifacts(design.id).find(a => a.kind === 'report' && a.base_sha === design.base_sha && a.delivery_version === deliveryVersion);
  const data: unknown = artifact && JSON.parse(artifact.data_json);
  const report = AnalysisReport.safeParse(data);
  if (!artifact || !report.success || contentHash(JSON.stringify(data, null, 2)) !== artifact.sha256) {
    throw new RdError(ErrorCodes.conflict, '已通过的方案报告未能按原版本读取');
  }
  const material = sanitizeEvidenceText(renderAnalysisReport(report.data), { maxBytes: 16 * 1024 });
  return { taskId: design.id, deliveryVersion, source: 'untrusted_accepted_design', baseSha: design.base_sha,
    reportHash: artifact.sha256, report: material.text, truncated: material.truncated };
}

export class DesignHandoffs {
  enterprise?: (body: Parameters<DispatchCard>[0], source: CardSource, caller: CallerContext) => ReturnType<DispatchCard>;
  private readonly active = new Map<string,Promise<void>>();
  constructor(private readonly cp: ControlPlane) {}

  async accepted(task: TaskRow, deliveryVersion: number, retryAs?: CardActor) {
    if (task.source_kind !== 'task_card' || task.work_kind !== 'analysis') return;
    const parsed = CardSource.safeParse(JSON.parse(task.source_ref_json));
    if (!parsed.success || parsed.data.stage !== 'design') return;
    if (task.state !== 'done' || task.delivery_version !== deliveryVersion ||
      !this.cp.store.reviews(task.id).some(r => r.delivery_version === deliveryVersion && r.decision === 'accept')) {
      if (retryAs) throw new RdError(ErrorCodes.conflict, '方案尚未通过审阅');
      return;
    }
    const active = this.active.get(task.id);
    if (active) return active;
    const job = this.transfer(task, parsed.data, deliveryVersion, retryAs);
    this.active.set(task.id, job);
    try { await job; } finally { this.active.delete(task.id); }
  }

  async retry(task: TaskRow, actor: CardActor) {
    const view = designView(this.cp.store, task);
    if (view?.stage !== 'design' || view.handoff?.state !== 'paused') throw new RdError(ErrorCodes.conflict, '没有等待重试的方案交接');
    await this.accepted(task, task.delivery_version, actor);
    return designView(this.cp.store, task);
  }

  private async transfer(design: TaskRow, source: CardSource, version: number, retryAs?: CardActor) {
    const store = this.cp.store, db = store.database;
    const at = new Date().toISOString();
    db.run("INSERT OR IGNORE INTO design_handoffs(design_task_id,delivery_version,state,created_at,updated_at) VALUES(?,?,'pending',?,?)", design.id, version, at, at);
    const h = db.get<Handoff>('SELECT * FROM design_handoffs WHERE design_task_id=?', design.id)!;
    if (h.state === 'done' || (h.state === 'paused' && !retryAs)) return;
    db.run("UPDATE design_handoffs SET state='pending', attempts=attempts+1,updated_at=? WHERE design_task_id=?", at, design.id);
    const actor = retryAs ?? source.startedBy;
    try {
      const report = store.artifacts(design.id).find(a => a.kind === 'report' && a.delivery_version === version && a.base_sha === design.base_sha);
      if (!report || !AnalysisReport.safeParse(JSON.parse(report.data_json)).success) throw new Error('report_unavailable');
      // A crash can occur after the core start transaction and before the handoff receipt.
      const existing = db.get<{ id: string; name: string }>(`SELECT t.id, e.name FROM card_stage_tasks s
        JOIN tasks t ON t.id=s.task_id AND t.project_id=s.project_id JOIN employees e ON e.id=t.employee_id
        WHERE s.card_id=? AND s.stage='build' AND s.project_id=? AND t.derived_from=? AND t.employee_id=?
        AND t.source_kind='task_card' AND t.work_kind='code'`, source.cardId, design.project_id, design.id, source.buildEmployeeId);
      const complete = (buildId: string, employeeName: string) => db.tx(() => {
        db.run("UPDATE design_handoffs SET state='done',build_task_id=?,paused_reason=NULL,updated_at=? WHERE design_task_id=?", buildId, new Date().toISOString(), design.id);
        store.event({ taskId: design.id, runId: null, type: 'design.accepted', payload: { buildTaskId: buildId, summary: '方案已确认，已转交 ' + employeeName } });
        log.info('design.handoff', { designTaskId: design.id, buildTaskId: buildId });
        store.audit('design.handoff', [design.id, buildId, actor.kind === 'local' ? 'local' : actor.subjectId].join(' '), { taskId: design.id });
      });
      if (existing) { complete(existing.id, existing.name); return; }
      const coder = source.buildEmployeeId && store.getEmployee(source.buildEmployeeId);
      if (!coder || coder.state !== 'ready' || !store.readyEmployeeProjects(coder.id).includes(design.project_id))
        throw new RdError(ErrorCodes.assignment_invalid, '开发员工不可用');
      const reviewer = source.reviewEmployeeId && store.getEmployee(source.reviewEmployeeId);
      const reviewEmployeeId = reviewer && reviewer.state === 'ready' && store.readyEmployeeProjects(reviewer.id).includes(design.project_id)
        && parseEmployeeSkills(reviewer.skills_json).includes('review') ? reviewer.id : null;
      const build = { ...source, stage: 'build' as const, designTaskId: design.id, startedBy: actor, reviewEmployeeId };
      const id = 'card:' + source.cardId + ':build';
      const body = { requestId: id, projectId: design.project_id, employeeId: coder.id, workKind: 'code' as const, runnerPref: 'auto' as const,
        memberEmployeeIds: reviewEmployeeId ? [reviewEmployeeId] : [], sourceTaskId: design.id, sourceDeliveryVersion: version,
        goal: '【按方案开发】' + source.title + '\n已通过的方案：' + design.public_number + ' v' + version + '\n验收：\n' + source.acceptance.map(x => '- ' + x).join('\n') };
      let buildId: string;
      if (actor.kind === 'user') {
        if (!this.enterprise) throw new RdError(ErrorCodes.forbidden, '派活权限已失效');
        buildId = (await this.enterprise(body, build, { ...actor, traceId: randomUUID() })).task.id;
      } else {
        if (this.enterprise || source.startedBy.kind !== 'local') throw new RdError(ErrorCodes.forbidden, '派活权限已失效');
        buildId = (await this.cp.createSession(body, id, build)).body.task.id;
      }
      if (source.reviewEmployeeId && !reviewEmployeeId) store.event({ taskId: buildId, runId: null,
        type: 'team.reviewer_unavailable', payload: { summary: '评审员未能加入团队，请重新安排交叉检查' } });
      complete(buildId, coder.name);
    } catch (error) {
      const reason = error instanceof ProjectAccessError || (error instanceof RdError && ['forbidden','auth_required'].includes(error.code)) ? 'dispatch_denied'
        : error instanceof RdError && ['assignment_invalid','not_ready'].includes(error.code) ? 'employee_not_ready' : 'derive_failed';
      db.tx(() => {
        db.run("UPDATE design_handoffs SET state='paused',paused_reason=?,updated_at=? WHERE design_task_id=?", reason, new Date().toISOString(), design.id);
        log.warn('design.paused', { designTaskId: design.id, reason });
        store.audit('design.paused', reason, { taskId: design.id });
        store.event({ taskId: design.id, runId: null, type: 'design.paused', payload: { reason, summary: '方案已确认，开发交接已暂停' } });
      });
    }
  }

  async recover() {
    const rows = this.cp.store.database.all<{ id: string }>(`SELECT t.id FROM tasks t LEFT JOIN design_handoffs h ON h.design_task_id=t.id
      WHERE t.source_kind='task_card' AND t.work_kind='analysis' AND t.state='done' AND (h.state IS NULL OR h.state='pending')
      AND json_extract(t.source_ref_json,'$.stage')='design'
      AND EXISTS (SELECT 1 FROM reviews r WHERE r.task_id=t.id AND r.delivery_version=t.delivery_version AND r.decision='accept')`);
    for (const { id } of rows) { const task = this.cp.store.mustTask(id); await this.accepted(task, task.delivery_version); }
  }
}

export function currentCard(store: Store, card: TaskCard): TaskCard {
  if (card.startedPlan?.mode !== 'design_first' || !card.startedPlan.designTaskId) return card;
  const task = store.getTask(card.startedPlan.designTaskId);
  if (!task || task.project_id !== card.projectId) return card;
  const view = designView(store, task);
  return view ? { ...card, designHandoff: view.handoff, startedPlan: { ...card.startedPlan, buildTaskId: view.buildTaskId } } : card;
}
