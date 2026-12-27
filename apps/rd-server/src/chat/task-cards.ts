import { isIndependentWorkspace } from '../repositories/independent-workspace';
import { randomUUID } from 'node:crypto';
import { projectRules, ErrorCodes, RdError, TaskCard, requestHash, requestsDiffOnly, type TaskCardAdjust, type TaskCardGenerate,
  type ChatSummary, type DeliveryBaseline, type DeliveryBaselineRef, type TaskCardModelOutput, type TaskCardStage, type TaskCardStart } from '@starmeta-ai/contracts/rd';
import type { ChatRuntime, ChatService } from './service';
import type { Db } from '../db';
import type { Store } from '../store';
import { measureCall } from '../operations-metrics';
import { log } from '../log';
import { CardSource } from './task-start';
import { availableAction } from './meeting-notes';
import { currentCard } from '../control-plane/design-stage';
import { eligibleForStage, modelTaskCard, recentCardTurns, syntheticTaskCard, taskCardPrompt, TASK_CARD_PROMPT_VERSION, type CardInput } from './task-card-prompt';
import { loadEmployeeConfiguration } from '../agent-config';
import { parseEmployeeSkills } from '../control-plane/shared';
import type { DiscoveryLink, DiscoverySource } from '@starmeta-ai/contracts/rd';

export const cardSchema = `
CREATE TABLE IF NOT EXISTS chat_task_cards (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, owner TEXT NOT NULL,
  project_id TEXT NOT NULL, request_id TEXT NOT NULL, turn_seq INTEGER NOT NULL, request_text TEXT,
  version INTEGER NOT NULL, state TEXT NOT NULL, card_json TEXT NOT NULL, input_hash TEXT NOT NULL,
  prompt_version TEXT NOT NULL, created_at TEXT NOT NULL, start_request_id TEXT,
  UNIQUE(chat_id, request_id)
);
CREATE INDEX IF NOT EXISTS chat_cards_latest ON chat_task_cards(chat_id, created_at);
CREATE TABLE IF NOT EXISTS chat_card_requests (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, request_id TEXT NOT NULL,
  card_id TEXT NOT NULL REFERENCES chat_task_cards(id) ON DELETE CASCADE, request_hash TEXT NOT NULL,
  PRIMARY KEY(chat_id,request_id)
);`;

type Stored = { card_json: string; turn_seq: number; start_request_id: string | null };
type Launch = (card: TaskCard) => Promise<Pick<TaskCard, 'startedTaskId' | 'startedPlan'>>;
type CardContext = { admit?: () => void; owner: string; chatId: string; authorize: (project: string) => void };
const stages: TaskCardStage[] = ['design', 'build', 'review'];

const eligible = (employee: CardInput['employees'][number], stage: TaskCardStage, workType: TaskCard['workType']) =>
  eligibleForStage(employee, stage) && !(stage === 'build' && employee.templateId === 'test-engineer' && workType !== 'test');

function assignments(input: CardInput, needsDesign: boolean, choices: TaskCardModelOutput['assignments'], workType: TaskCard['workType']): TaskCard['assignments'] {
  return stages.filter(stage => workType === 'analysis' ? stage === 'design' : stage !== 'design' || needsDesign).map(stage => {
    const id = choices.find(row => row.stage === stage)?.employeeId;
    if (!id && stage === 'review') return { stage, employeeId: null, problem: null };
    const employee = input.employees.find(row => row.id === id);
    const problem = !employee ? '未找到合适的在线员工' : !eligible(employee, stage, workType) ? '员工不具备该阶段能力'
      : stage === 'review' && choices.some(row => row.stage === 'build' && row.employeeId === id) ? '开发与评审须由不同员工负责' : null;
    return { stage, employeeId: !problem && employee ? employee.id : null, problem };
  });
}

function eligibleIds(employees: CardInput['employees'], workType: TaskCard['workType']) {
  const ids = (stage: TaskCardStage) => employees.filter(e => eligible(e, stage, workType)).map(e => e.id);
  return { design: ids('design'), build: ids('build'), review: ids('review') };
}

// Keep the read-only boundary independent of model classification. Only start may read code.
function repositoryAnalysis(input: CardInput, question: string): TaskCardModelOutput {
  const candidates = input.employees.filter(e => eligibleForStage(e, 'design'));
  const analyst = candidates.find(e => e.templateId === 'architect') ?? candidates[0];
  const line = question.split('\n')[0]!.trim();
  const title = line.length <= 80 ? line : line.slice(0,79).replace(/[\uD800-\uDBFF]$/, '') + '…';
  return {
    title, workType: 'analysis', needsDesign: false, signals: [],
    reasons: ['只读查看当前项目的代码，交付分析报告'],
    acceptance: ['回答原问题，说明相关入口、关键逻辑和调用路径', '给出关键文件和行号，注明未核实的部分'],
    assignments: analyst ? [{ stage: 'design', employeeId: analyst.id }] : [],
  };
}

export class TaskCards {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly closeSignal = new AbortController();

  constructor(private readonly db: Db, private readonly chat: ChatService, private readonly runtime: ChatRuntime,
    private readonly store: Store, private readonly simulated: boolean) {
    db.exec(cardSchema);
    if (!db.get("SELECT 1 FROM pragma_table_info('chat_discovery_links') WHERE name='card_id'")) db.tx(()=>{
      db.exec('ALTER TABLE chat_discovery_links ADD COLUMN card_id TEXT');
      db.exec(`UPDATE chat_discovery_links SET card_id=(
        SELECT id FROM chat_task_cards k WHERE k.chat_id=chat_discovery_links.chat_id
          AND k.rowid=(SELECT MIN(rowid) FROM chat_task_cards WHERE chat_id=k.chat_id)
          AND k.request_text IS NOT NULL AND (k.turn_seq=0 OR json_extract(k.card_json,'$.lastFollowUp') IS NOT NULL)
      )`);
    });
  }

  checkDiscoveryDraft(owner:string,project:string,source:DiscoverySource) {
    const exists=this.discoveryCards(owner,[source.reportId]).some(row=>
      row.projectId===project && row.ideaId===source.ideaId);
    if (exists) throw new RdError(ErrorCodes.version_conflict,'已有对应的任务卡，请刷新后从建议查看。');
  }

  // turn_seq advances when a user amends the proposal. Follow its ID, not the chat cursor.
  private discoveryCards(owner:string,reports:string[]) {
    if (!reports.length) return [];
    return this.db.all<DiscoverySource & {projectId:string;card_json:string}>(`
      SELECT d.report_id reportId,d.idea_id ideaId,k.project_id projectId,k.card_json
      FROM chat_discovery_links d JOIN chats c ON c.id=d.chat_id
      JOIN chat_task_cards k ON k.id=d.card_id AND k.chat_id=c.id
      WHERE d.report_id IN (SELECT value FROM json_each(?)) AND c.owner=? AND NOT c.deleting
        AND k.owner=c.owner AND k.project_id=c.project_id AND k.state!='dismissed'`,JSON.stringify(reports),owner);
  }

  // Only the initial request or its immediate retry can claim the suggestion. A later task in this
  // chat must not inherit the link. Both the cross-tab check and the binding run in the insert transaction.
  private bindDiscovery(ctx:CardContext,projectId:string,cardId:string,text:string) {
    const origin=this.db.get<DiscoverySource & {cardId:string|null}>(`
      SELECT d.report_id reportId,d.idea_id ideaId,d.card_id cardId
      FROM chat_discovery_links d LEFT JOIN chat_task_cards k
        ON k.rowid=(SELECT MAX(rowid) FROM chat_task_cards WHERE chat_id=d.chat_id)
      WHERE d.chat_id=? AND (k.id IS NULL OR (k.id=d.card_id AND k.state='paused' AND k.request_text=?))`,ctx.chatId,text);
    if (!origin) return;
    if (!origin.cardId) this.checkDiscoveryDraft(ctx.owner,projectId,origin);
    this.db.run('UPDATE chat_discovery_links SET card_id=? WHERE chat_id=?',cardId,ctx.chatId);
  }

  discoveryLinks(owner:string,reports:string[],readable:(taskId:string)=>boolean):DiscoveryLink[] {
    return this.discoveryCards(owner,reports).flatMap<DiscoveryLink>(({reportId,ideaId,card_json})=>{
      const saved=TaskCard.parse(JSON.parse(card_json));
      const ref={reportId,ideaId,projectId:saved.projectId};
      if (saved.state==='proposed'||saved.state==='paused')
        return [{...ref,kind:'card',chatId:saved.chatId,state:saved.state}];
      if (!saved.startedTaskId || !readable(saved.startedTaskId)) return [];
      const card=currentCard(this.store,saved);
      const id=card.startedPlan?.buildTaskId??saved.startedTaskId;
      if (id!==saved.startedTaskId && !readable(id)) return [];
      const task=this.store.getTask(id);
      return task?.project_id===ref.projectId ? [{...ref,kind:'task',taskId:id,state:task.state}] : [];
    });
  }

  /** Reconcile the crash gap between committing a work item and saving its chat card. Never dispatch here. */
  recover() {
    const pending = this.db.all<{ id: string; chat_id: string; project_id: string; card_json: string }>(
      "SELECT * FROM chat_task_cards WHERE state='proposed' AND start_request_id IS NOT NULL");
    for (const row of pending) {
      if (this.queues.has(row.chat_id)) continue;
      const card = TaskCard.parse(JSON.parse(row.card_json));
      const stage = card.workType === 'analysis' ? 'analysis' : card.needsDesign ? 'design' : 'build';
      const link = stage === 'analysis'
        ? this.store.database.get<{ task_id: string }>('SELECT task_id FROM card_analysis_tasks WHERE card_id=? AND project_id=?', row.id, row.project_id)
        : this.store.database.get<{ task_id: string }>('SELECT task_id FROM card_stage_tasks WHERE card_id=? AND project_id=? AND stage=?', row.id, row.project_id, stage);
      if (!link) {
        this.db.run('UPDATE chat_task_cards SET start_request_id=NULL WHERE id=?', row.id);
        continue;
      }
      const task = this.store.mustTask(link.task_id);
      const source = CardSource.parse(JSON.parse(task.source_ref_json));
      const actor = source.startedBy;
      const owner = actor.kind === 'local' ? 'local' : actor.issuer + '\u0000' + actor.subjectId;
      if (task.project_id !== card.projectId || task.source_kind !== 'task_card' || card.id !== row.id ||
          source.cardId !== row.id || source.stage !== stage || source.designTaskId ||
          Boolean(source.diffOnly) !== Boolean(card.diffOnly) || JSON.stringify(source.acceptance) !== JSON.stringify(card.acceptance) ||
          !this.db.get('SELECT 1 FROM chat_task_cards WHERE id=? AND owner=? AND project_id=? AND chat_id=?', row.id, owner, card.projectId, card.chatId))
        throw new Error('card.recovery_binding_invalid');
      this.save(card, { state: 'started', startedTaskId: task.id, startedPlan: {
        mode: stage === 'design' ? 'design_first' : stage, designTaskId: stage === 'design' ? task.id : null,
        buildTaskId: stage === 'build' ? task.id : null,
        pending: stage === 'design' ? { buildEmployeeId: source.buildEmployeeId!, reviewEmployeeId: source.reviewEmployeeId } : null,
      } });
      this.store.audit('task_card.recovered', card.id, { taskId: task.id });
    }
  }

  async close() { this.closeSignal.abort(); await Promise.allSettled(this.queues.values()); }

  // A dispatched task may still be waiting for its link to be saved in the chat database.
  isProcessing(chatId: string) { return this.queues.has(chatId); }

  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.queues.set(id, next);
    try { return await next; } finally { if (this.queues.get(id) === next) this.queues.delete(id); }
  }

  private project(ctx: CardContext) {
    const chat = this.chat.requireChat(ctx.owner, ctx.chatId);
    if (this.db.get<{ deleting: number }>('SELECT deleting FROM chats WHERE id=?', ctx.chatId)?.deleting)
      throw new RdError(ErrorCodes.conflict, '对话正在删除');
    if (chat.employeeId) throw new RdError(ErrorCodes.forbidden, '请在项目主对话中整理任务');
    if (!chat.projectId) throw new RdError(ErrorCodes.project_required, '先选择项目');
    ctx.authorize(chat.projectId);
    return chat.projectId;
  }

  async review(ctx: CardContext, command: { requestId: string; text: string; repository: string; iid: number },
    dispatch: (projectId: string, key: string) => Promise<{ task: { id: string } }>) {
    return this.serial(ctx.chatId, async () => {
      const projectId = this.project(ctx);
      const link = this.store.database.get("SELECT 1 FROM repository_connections WHERE project_id=? AND LOWER(repository)=LOWER(?) AND source IN ('github-app','github-token') AND provider_repo_id IS NOT NULL",
        projectId, command.repository);
      if (!link) throw new RdError(ErrorCodes.review_target_repository_mismatch, '请使用当前项目已连接的 GitHub 仓库链接');
      const { task } = await dispatch(projectId, 'review:' + requestHash([ctx.owner, ctx.chatId, command.requestId]));
      this.project(ctx);
      const assigned = this.store.mustTask(task.id);
      this.chat.recordReview(ctx.owner, ctx.chatId, command, task.id, this.store.mustEmployee(assigned.employee_id).name);
      return { taskId: task.id };
    });
  }

  private async roster(projectId: string, selected: (string | null)[] = []): Promise<CardInput['employees']> {
    const systems = this.store.v3.systemsForProject(projectId).some(s => s.kind === 'monitor' || s.kind === 'log');
    const eligible = (id: string) => this.store.readyEmployeeProjects(id).includes(projectId);
    // The model sees at most 20 people. Reserve places for an explicit choice or an existing team.
    const roster = this.store.listEmployees([projectId]).filter(e => e.state === 'ready' && eligible(e.id))
      .sort((a, b) => Number(selected.includes(b.id)) - Number(selected.includes(a.id)) || a.id.localeCompare(b.id)).slice(0, 20);
    const candidates = await Promise.all(roster.map(async e => {
      const revision = e.active_revision_id && this.store.revision(e.active_revision_id);
      const config = revision && revision.bundle_path ? await loadEmployeeConfiguration(revision.bundle_path).catch(() => null) : null;
      const caps = config?.template.capabilityCeiling ?? [];
      const skills = parseEmployeeSkills(e.skills_json);
      const stages: TaskCardStage[] = [];
      if (caps.includes('read_code') && caps.includes('submit_report') && (e.template_id === 'architect' || skills.includes('observe')) &&
          (!systems || caps.includes('observe_systems'))) stages.push('design');
      if (skills.includes('code') && caps.includes('edit_code') && caps.includes('run_tests')) stages.push('build');
      // Cross-checking uses a read-only report, including for employees on the legacy review revision.
      if (skills.includes('review') && caps.includes('read_code') && caps.includes('submit_report')) stages.push('review');
      return { id: e.id, name: e.name, templateId: e.template_id, skills, stages };
    }));
    // Configuration loading yields to the event loop. Do not carry revoked staff into a model prompt.
    return candidates.filter(({ id }, index) => {
      const current = this.store.getEmployee(id);
      return current?.state === 'ready' && current.version === roster[index]!.version && eligible(id);
    });
  }

  private async input(projectId: string, ctx: CardContext, requestText: string | null, selected: (string | null)[]): Promise<CardInput> {
    const project = this.store.mustProject(projectId);
    const employees = await this.roster(projectId, selected);
    const recent = this.db.all<{ text: string; reply: string }>("SELECT text,reply FROM chat_turns WHERE chat_id=? AND state='completed' ORDER BY seq DESC LIMIT 20", ctx.chatId).reverse();
    const commands = JSON.parse(project.commands_json) as Array<{ kind: string }>;
    return { employees, project: project.name, designSignals: projectRules(project.settings_json).taskCard.designSignals, requestText, commandKinds: [...new Set(commands.map(cmd => cmd.kind))], turns: recentCardTurns(recent) };
  }

  private read(ctx: CardContext, id?: string) {
    this.project(ctx);
    const row = id ? this.db.get<Stored>('SELECT * FROM chat_task_cards WHERE chat_id=? AND owner=? AND id=?', ctx.chatId, ctx.owner, id)
      : this.db.get<Stored>("SELECT * FROM chat_task_cards WHERE chat_id=? AND owner=? AND state!='dismissed' ORDER BY rowid DESC LIMIT 1", ctx.chatId, ctx.owner);
    if (!row) throw new RdError(ErrorCodes.not_found, '任务卡不存在');
    return { row, card: TaskCard.parse(JSON.parse(row.card_json)) };
  }

  async latest(ctx: CardContext) {
    const { card } = this.read(ctx);
    if (card.state !== 'proposed') return currentCard(this.store, card);
    // Reload permissions and the latest card after reading the revision bundles. A read
    // must not overwrite edits in another tab or mutate an already dispatched team.
    const employees = await this.roster(card.projectId, card.assignments.map(a => a.employeeId));
    const current = this.read(ctx).card;
    if (current.state !== 'proposed' || current.projectId !== card.projectId) return currentCard(this.store, current);
    return { ...current, eligibleEmployeeIds: eligibleIds(employees, current.workType) };
  }

  /** Card-only conversations have no first turn. Never persist project data in the unscoped chat title. */
  history(owner: string, chats: ChatSummary[], allowed: (project: string) => boolean): ChatSummary[] {
    const rows = this.db.all<{ id: string; project: string; title: unknown }>(`
      SELECT c.id,c.project_id AS project,
             CASE WHEN json_valid(k.card_json) THEN json_extract(k.card_json,'$.title') END AS title
      FROM chats c JOIN chat_task_cards k ON k.rowid=(
        SELECT rowid FROM chat_task_cards WHERE chat_id=c.id AND owner=c.owner AND project_id=c.project_id
          AND state!='dismissed' ORDER BY rowid DESC LIMIT 1)
      WHERE c.owner=? AND c.title='新对话' AND c.employee_id IS NULL AND c.deleting=0
        AND k.state IN ('proposed','started') AND NOT EXISTS(SELECT 1 FROM chat_turns WHERE chat_id=c.id)`, owner);
    const byChat = new Map(rows.map(row=>[row.id,row]));
    const readable = new Map<string,boolean>();
    return chats.map(chat => {
      const item = byChat.get(chat.id);
      if (!item || item.project!==chat.projectId || typeof item.title!=='string' || !item.title.trim() || item.title.length>80) return chat;
      if (!readable.has(item.project)) readable.set(item.project,allowed(item.project));
      return readable.get(item.project) ? { ...chat, title:item.title } : chat;
    });
  }

  generate(ctx: CardContext, body: TaskCardGenerate,
    resolveBaseline?: (projectId: string, input: DeliveryBaselineRef) => { baseline: DeliveryBaseline; employeeId: string }) {
    return this.serial(ctx.chatId, async () => {
      const projectId = this.project(ctx);
      const requestText = body.text ?? null;
      const preferred = body.preferredEmployeeId;
      const source = body.baseline && resolveBaseline?.(projectId, body.baseline);
      if (body.baseline && !source) throw new RdError(ErrorCodes.validation, '无法选择开发基线');
      const digest = requestHash({ requestText, ...(preferred ? { preferredEmployeeId: preferred } : {}), ...(body.meetingActionId ? { meetingActionId: body.meetingActionId } : {}), ...(source ? { baseline: source.baseline } : {}), ...(body.repositoryAnalysis ? { repositoryAnalysis: true } : {}), ...(body.designFirst ? { designFirst: true } : {}) });
      const known = this.db.get<{ card_id: string; request_hash: string }>('SELECT card_id,request_hash FROM chat_card_requests WHERE chat_id=? AND request_id=?', ctx.chatId, body.requestId);
      if (known) {
        if (known.request_hash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已用于另一需求');
        return this.read(ctx, known.card_id).card;
      }
      if (this.store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.forbidden, '紧急停用中');
      const meetingAction = body.meetingActionId ? availableAction(this.store.database, projectId, body.meetingActionId) : undefined;
      const selected = preferred ? [preferred] : [];
      const input = await this.input(projectId, ctx, requestText, selected);
      this.project(ctx);
      if (preferred && !input.employees.some(e => e.id === preferred && (body.repositoryAnalysis
        ? e.stages.includes('design') : e.stages.includes('build') || e.stages.includes('design'))))
        throw new RdError(ErrorCodes.assignment_invalid, '这名员工暂时无法接手，请检查项目和岗位。');
      if (!input.turns.length && !requestText) throw new RdError(ErrorCodes.text_required, '先说说要做什么，或者写成 /do <需求描述>');
      const seq = this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM chat_turns WHERE chat_id=? AND state='completed'", ctx.chatId)!.seq;
      const prompt = taskCardPrompt(input);
      const inputHash = requestHash(source ? [prompt, source.baseline] : body.repositoryAnalysis ? [prompt, 'repository_analysis'] : body.designFirst ? [prompt, 'design_first'] : prompt);
      const hash = preferred ? requestHash([inputHash, 'employee', preferred]) : meetingAction ? requestHash([inputHash, meetingAction.id]) : inputHash;
      const cached = this.db.get<Stored>("SELECT * FROM chat_task_cards WHERE chat_id=? AND state='proposed' AND turn_seq=? AND input_hash=? AND prompt_version=? AND created_at>? ORDER BY rowid DESC LIMIT 1", ctx.chatId, seq, hash, TASK_CARD_PROMPT_VERSION, new Date(Date.now() - 60_000).toISOString());
      if (cached) {
        const card = TaskCard.parse(JSON.parse(cached.card_json));
        this.db.run('INSERT INTO chat_card_requests VALUES(?,?,?,?)', ctx.chatId, body.requestId, card.id, digest);
        return card;
      }
      ctx.admit?.();
      const startedAt = Date.now();
      const timeout = AbortSignal.timeout(60_000);
      const signal = AbortSignal.any([timeout, this.closeSignal.signal]);
      let output: TaskCardModelOutput | null;
      let reason: NonNullable<TaskCard['paused']>['reason'] = 'invalid_output';
      try {
        if (source && requestText) {
          const developers = input.employees.filter(employee => eligible(employee, 'build', 'feature'));
          const developer = developers.find(employee => employee.id === source.employeeId) ?? developers[0];
          output = { title: requestText.split('\n')[0]!.slice(0, 80), acceptance: ['完成本次需求并通过项目必需测试'],
            workType: 'feature', needsDesign: false, signals: [], reasons: ['从指定的已验收交付继续开发'],
            assignments: developer ? [{ stage: 'build', employeeId: developer.id }] : [] };
        } else output = body.repositoryAnalysis && requestText ? repositoryAnalysis(input, requestText)
          : this.simulated ? syntheticTaskCard(input) : await measureCall(this.store.database, 'task_card', () => modelTaskCard(this.runtime, prompt, signal));
        signal.throwIfAborted();
      } catch { output = null; reason = timeout.aborted ? 'runtime_timeout' : 'runtime_failed'; }
      if (output?.workType === 'analysis') output.needsDesign = false;
      const current = output ? await this.input(projectId, ctx, requestText, selected) : input;
      if (output && preferred) {
        const stage = output.workType === 'analysis' ? 'design' : 'build';
        const employee = current.employees.find(e => e.id === preferred);
        if (!employee || !eligible(employee, stage, output.workType))
          throw new RdError(ErrorCodes.assignment_invalid, stage === 'build' ? '这名员工不能负责本次开发，请检查项目和岗位。' : '这名员工不能负责只读分析，请检查项目和岗位。');
        output.assignments = output.assignments.filter(a => a.stage !== stage && !(a.stage === 'review' && a.employeeId === preferred));
        output.assignments.push({ stage, employeeId: preferred });
      }
      if (output && output.workType !== 'analysis' && body.designFirst) {
        output.needsDesign = true;
        const architect = current.employees.find(e => e.templateId === 'architect' && e.stages.includes('design'));
        output.assignments = output.assignments.filter(a => a.stage !== 'design');
        if (architect) output.assignments.unshift({ stage: 'design', employeeId: architect.id });
        output.reasons = ['已选择先生成技术方案草稿，方案通过后才会转开发'];
      }
      this.project(ctx);
      if (this.closeSignal.signal.aborted || this.store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.forbidden, '任务整理已停止');
      const at = new Date().toISOString();
      const restrict = requestsDiffOnly(requestText ?? input.turns.at(-1)?.text ?? '');
      const card = TaskCard.parse({ title: '', acceptance: [], workType: 'feature', signals: [], needsDesign: false, reasons: [], ...output,
        ...(body.repositoryAnalysis && output ? { repositoryAnalysis: true } : {}),
        ...(source && output ? { baseline: source.baseline } : {}),
        ...(meetingAction ? { meetingAction } : {}),
        ...(output && output.workType !== 'analysis' && (source || isIndependentWorkspace(this.store, projectId))
          ? { diffOnly: true, diffOnlyRequired: true } : output && output.workType !== 'analysis' && restrict ? {diffOnly:true} : {}),
        assignments: output ? assignments(current, output.needsDesign, output.assignments, output.workType) : [],
        eligibleEmployeeIds: eligibleIds(current.employees, output?.workType ?? 'feature'),
        id: 'tcard_' + randomUUID(), chatId: ctx.chatId, projectId, state: output ? 'proposed' : 'paused', version: 1,
        paused: output ? null : { reason, at, ...(preferred ? { preferredEmployeeId: preferred } : {}), ...(body.designFirst ? { designFirst: true } : {}) }, startedTaskId: null, startedPlan: null, designHandoff: null,
        requestText, simulated: this.simulated, createdAt: at, updatedAt: at });
      this.db.tx(() => {
        if (!seq && requestText) this.bindDiscovery(ctx,projectId,card.id,requestText);
        this.db.run('INSERT INTO chat_task_cards(id,chat_id,owner,project_id,request_id,turn_seq,request_text,version,state,card_json,input_hash,prompt_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
          card.id, ctx.chatId, ctx.owner, projectId, body.requestId, seq, requestText, card.version, card.state, JSON.stringify(card), hash, TASK_CARD_PROMPT_VERSION, at);
        this.db.run('INSERT INTO chat_card_requests VALUES(?,?,?,?)', ctx.chatId, body.requestId, card.id, digest);
      });
      const ms = Date.now() - startedAt;
      log.info(output ? 'task_card.generated' : 'task_card.paused', { cardId: card.id, projectId, ms, needsDesign: card.needsDesign, reason: card.paused?.reason });
      if (!output) this.store.audit('task_card.paused', [ctx.chatId, card.id, reason].join(' '), {});
      return card;
    });
  }

  private assertProposed(card: TaskCard, version: number) {
    if (card.version !== version || card.state !== 'proposed') throw new RdError(ErrorCodes.version_conflict, '任务卡已更新');
  }

  private save(card: TaskCard, update: Partial<TaskCard>) {
    const next = TaskCard.parse({ ...card, ...update, version: card.version + 1, updatedAt: new Date().toISOString() });
    if (!this.db.run('UPDATE chat_task_cards SET state=?,version=?,card_json=? WHERE id=? AND version=?', next.state, next.version, JSON.stringify(next), card.id, card.version).changes)
      throw new RdError(ErrorCodes.version_conflict, '任务卡已更新');
    return next;
  }

  adjust(ctx: CardContext, id: string, body: TaskCardAdjust) {
    return this.serial(ctx.chatId, async () => {
      const { card, row } = this.read(ctx, id);
      this.assertProposed(card, body.expectedVersion);
      if (row.start_request_id) throw new RdError(ErrorCodes.conflict, '任务正在启动');
      if (card.workType === 'analysis' && (body.diffOnly || body.needsDesign || body.assignments?.some(a => a.stage !== 'design')))
        throw new RdError(ErrorCodes.validation, '只读分析不能变更为开发任务');
      if (body.diffOnly === false && (card.diffOnlyRequired || isIndependentWorkspace(this.store, card.projectId)))
        throw new RdError(ErrorCodes.forbidden, '独立工作区仅交付代码差异');
      if (card.baseline && body.needsDesign) throw new RdError(ErrorCodes.validation, '续做任务请直接安排开发');
      const needsDesign = body.needsDesign ?? card.needsDesign;
      const choices = body.assignments ?? card.assignments.flatMap(a => a.employeeId ? [{ stage: a.stage, employeeId: a.employeeId }] : []);
      const input = await this.input(card.projectId, ctx, card.requestText, choices.map(a => a.employeeId));
      this.project(ctx);
      // Editing criteria must not silently drop an offline reviewer. Start revalidates the entire team.
      const reassign = body.assignments !== undefined || needsDesign !== card.needsDesign;
      const next = this.save(card, {
        needsDesign, eligibleEmployeeIds: eligibleIds(input.employees, card.workType),
        ...(reassign ? { assignments: assignments(input, needsDesign, choices, card.workType) } : {}),
        ...(body.acceptance !== undefined ? { acceptance: body.acceptance } : {}),
        ...(body.diffOnly !== undefined ? { diffOnly: body.diffOnly } : {}),
      });
      this.store.audit('task_card.adjusted', card.id, {});
      return next;
    });
  }

  dismiss(ctx: CardContext, id: string, expectedVersion: number) {
    return this.serial(ctx.chatId, async () => {
      const { card, row } = this.read(ctx, id);
      if (row.start_request_id || card.state === 'started' || card.version !== expectedVersion) throw new RdError(ErrorCodes.version_conflict, '任务卡已更新');
      const next = this.save(card, { state: 'dismissed' });
      this.store.audit('task_card.dismissed', card.id, {});
      return next;
    });
  }

  start(ctx: CardContext, id: string, body: TaskCardStart, launch: Launch, authorizeDispatch: (card: TaskCard) => void) {
    return this.serial(ctx.chatId, async () => {
      const { row, card } = this.read(ctx, id);
      authorizeDispatch(card);
      if (row.start_request_id && row.start_request_id !== body.requestId) throw new RdError(ErrorCodes.conflict, '任务卡已有启动请求');
      if (card.state === 'started') return { card, taskId: card.startedTaskId! };
      this.assertProposed(card, body.expectedVersion);
      const input = await this.input(card.projectId, ctx, card.requestText, card.assignments.map(a => a.employeeId));
      this.project(ctx);
      authorizeDispatch(card);
      const choices = card.assignments.flatMap(a => a.employeeId ? [{ stage: a.stage, employeeId: a.employeeId }] : []);
      const checked = assignments(input, card.needsDesign, choices, card.workType);
      if (checked.some(a => !a.employeeId && (a.stage !== 'review' || choices.some(choice => choice.stage === 'review'))))
        throw new RdError(ErrorCodes.assignment_invalid, '分工已失效，请调整分工', { assignments: checked });
      this.db.run('UPDATE chat_task_cards SET start_request_id=? WHERE id=?', body.requestId, id);
      let started: Awaited<ReturnType<Launch>>;
      try { started = await launch(card); }
      catch (error) { this.db.run('UPDATE chat_task_cards SET start_request_id=NULL WHERE id=?', id); throw error; }
      const next = this.save(card, { ...started, state: 'started' });
      log.info('task_card.started', { cardId: id, projectId: card.projectId, needsDesign: card.needsDesign, taskId: next.startedTaskId });
      this.store.audit('task_card.started', [ctx.chatId, card.id, ...choices.map(c => c.stage + '=' + c.employeeId)].join(' '), { taskId: started.startedTaskId });
      return { card: next, taskId: next.startedTaskId! };
    });
  }
}
