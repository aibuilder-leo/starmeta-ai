import { randomUUID } from 'node:crypto';
import { ErrorCodes, MemoryRecord, RdError, selectMemories, transitionMemory,
  type MemoryScope, type MemorySourceKind, type MemoryState, type SkillInstallScope } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import { activeSkills, employeeMemoryProjectFilter, findKnowledgeTask, inheritedSkills, knowledgeRoot, knowledgeTask,
  markedSnapshot, readKnowledgeSnapshot, saveKnowledgeSnapshot, scopedEntries } from './knowledge-scope';
import { trustedMemorySourceFilter } from './knowledge-access';
import { containsPrivateSkill, derivedSkillIds } from './private-skill-lineage';
import { activeMemoryConflict } from './memory-conflicts';

export interface MemoryRow {
  id: string; scope: MemoryScope; scope_ref: string | null; text: string; state: MemoryState; revision: number; version: number;
  source_kind: MemorySourceKind; source_session_id: string | null; source_quote: string | null; use_count: number;
  last_used_at: string | null; purge_pending: number; request_id: string | null; request_hash: string | null;
  created_at: string; updated_at: string;
}
export interface FrozenMemory { id: string; revision: number; scope: MemoryScope; text: string }
export interface FrozenSkill { skillId: string; version: string; contentHash: string; source: 'catalog' | 'local' }
export interface SkillInstallRow {
  id: string; skill_id: string; version: string; content_hash: string; scope: SkillInstallScope; scope_ref: string | null;
  source: 'catalog' | 'local'; state: 'installed' | 'removed'; installed_at: string; removed_at: string | null;
  request_id: string; request_hash: string;
}
export interface LocalSkillRow {
  id: string; skill_id: string; version: string; title: string; summary: string; category: string; content: string;
  content_hash: string; source_session_id: string; state: 'draft' | 'active' | 'archived'; created_at: string; updated_at: string; version_no: number;
}
const id = (prefix: string) => `${prefix}_${randomUUID()}`;

export class KnowledgeStore {
  constructor(private readonly db: Db, private readonly now: () => string) {}

  memory(id: string): MemoryRow | undefined { return this.db.get('SELECT * FROM memories WHERE id = ?', id); }
  mustMemory(id: string): MemoryRow {
    const row = this.memory(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '记忆不存在');
    return row;
  }
  memoryByRequest(request: string): MemoryRow | undefined { return this.db.get('SELECT * FROM memories WHERE request_id = ?', request); }
  memories(): MemoryRow[] { return this.db.all('SELECT * FROM memories ORDER BY created_at DESC, id'); }
  employeeMemoryProjectFilter(): string { return employeeMemoryProjectFilter(this.db); }
  employeeLessons(employeeId: string, projectId: string): string[] {
    return this.db.all<{ text: string }>(`SELECT m.text FROM memories m
      WHERE m.scope='employee' AND m.scope_ref=? AND m.state='active' AND m.purge_pending=0
      AND ${this.employeeMemoryProjectFilter()} ORDER BY m.updated_at DESC LIMIT 100`, employeeId, projectId).map(row => row.text);
  }
  memoryJson(row: MemoryRow): MemoryRecord {
    return MemoryRecord.parse({ id: row.id, scope: row.scope, scopeRef: row.scope_ref, text: row.text, state: row.state,
      revision: row.revision, version: row.version, purgePending: Boolean(row.purge_pending),
      source: { kind: row.source_kind, ...(row.source_session_id ? { sessionId: row.source_session_id } : {}),
        ...(row.source_quote ? { quote: row.source_quote } : {}) }, createdAt: row.created_at, updatedAt: row.updated_at,
      useCount: row.use_count, lastUsedAt: row.last_used_at });
  }
  createMemory(input: { scope: MemoryScope; scopeRef: string | null; text: string; state: 'active' | 'proposed';
    sourceKind: MemorySourceKind; sessionId?: string; quote?: string; requestId?: string; requestHash?: string }): MemoryRow {
    const memoryId = id('mem'); const at = this.now();
    this.db.run(`INSERT INTO memories(id,scope,scope_ref,text,state,revision,version,source_kind,source_session_id,source_quote,request_id,request_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,1,1,?,?,?,?,?,?,?)`, memoryId, input.scope, input.scopeRef, input.text, input.state,
    input.sourceKind, input.sessionId ?? null, input.quote ?? null, input.requestId ?? null, input.requestHash ?? null, at, at);
    this.db.run(`INSERT INTO memory_revisions(memory_id,revision,text,scope,scope_ref,reason,actor,at)
      VALUES (?,1,?,?,?,?,?,?)`, memoryId, input.text, input.scope, input.scopeRef, 'created', input.sourceKind, at);
    return this.mustMemory(memoryId);
  }
  rememberCall(key: string): string | undefined {
    return this.db.get<{ memory_id: string }>('SELECT memory_id FROM memory_remember_calls WHERE request_key = ?', key)?.memory_id;
  }
  rememberCount(runId: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_remember_calls WHERE run_id = ?', runId)?.n ?? 0;
  }
  recordRemember(key: string, runId: string, memoryId: string): void {
    this.db.run('INSERT INTO memory_remember_calls(request_key,run_id,memory_id) VALUES (?,?,?)', key, runId, memoryId);
  }
  rememberedExecutions(memoryId: string): Array<{ remote_ref: string; run_id: string; request_key: string }> {
    return this.db.all(`SELECT DISTINCT h.remote_ref,c.run_id,c.request_key FROM memory_remember_calls c
      JOIN execution_handles h ON h.run_id = c.run_id WHERE c.memory_id = ? AND h.remote_ref IS NOT NULL`, memoryId);
  }
  revise(row: MemoryRow, input: { text: string; scope: MemoryScope; scopeRef: string | null }): MemoryRow {
    if (row.state === 'purged' || row.purge_pending) throw new RdError(ErrorCodes.conflict, '记忆已清除或正在清除');
    const at = this.now();
    const changed = this.db.run(`UPDATE memories SET text = ?,scope = ?,scope_ref = ?,revision = revision + 1,version = version + 1,updated_at = ?
      WHERE id = ? AND version = ?`, input.text, input.scope, input.scopeRef, at, row.id, row.version);
    if (!changed.changes) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
    this.db.run('INSERT INTO memory_revisions(memory_id,revision,text,scope,scope_ref,reason,actor,at) VALUES (?,?,?,?,?,?,?,?)',
      row.id, row.revision + 1, input.text, input.scope, input.scopeRef, 'corrected', 'user', at);
    return this.mustMemory(row.id);
  }
  changeMemory(row: MemoryRow, event: 'confirm' | 'forget' | 'restore' | 'purge', pending = false): MemoryRow {
    if (row.purge_pending) throw new RdError(ErrorCodes.conflict, '记忆正在清除');
    const state = pending && row.state === 'forgotten' ? 'forgotten' : transitionMemory(row.state, pending ? 'forget' : event);
    if (state === 'active' && activeMemoryConflict(this.db, row.id)) {
      throw new RdError(ErrorCodes.conflict, '请先对照原有经验，选择保留哪个版本');
    }
    const at = this.now();
    const changed = this.db.run('UPDATE memories SET state = ?,purge_pending = ?,version = version + 1,updated_at = ? WHERE id = ? AND version = ?',
      state, pending ? 1 : 0, at, row.id, row.version);
    if (!changed.changes) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
    this.db.run('INSERT INTO memory_events(memory_id,event,at) VALUES (?,?,?)', row.id, pending ? 'purge_pending' : event, at);
    return this.mustMemory(row.id);
  }
  revisions(memoryId: string) {
    return this.db.all('SELECT revision,text,scope,scope_ref AS scopeRef,reason,actor,at FROM memory_revisions WHERE memory_id = ? ORDER BY revision', memoryId);
  }
  uses(memoryId: string) {
    return this.db.all(`SELECT u.revision,u.session_id AS sessionId,t.public_number AS publicNumber,u.at
      FROM memory_uses u LEFT JOIN tasks t ON t.id = u.session_id WHERE u.memory_id = ? ORDER BY u.at DESC`, memoryId);
  }
  events(memoryId: string) {
    return this.db.all('SELECT event,at FROM memory_events WHERE memory_id = ? ORDER BY id', memoryId);
  }
  pending(): MemoryRow[] { return this.db.all('SELECT * FROM memories WHERE purge_pending = 1'); }
  /** Old deployments copied the entire lead snapshot. Never replay another employee's private memory on a child. */
  frozenMemories(taskId: string): FrozenMemory[] {
    const row = findKnowledgeTask(this.db, taskId);
    if (!row) return [];
    const entries = JSON.parse(row.memory_set_json) as FrozenMemory[];
    const root = knowledgeRoot(this.db, row);
    if (!root) return [];
    return entries.filter(item => item.scope !== 'employee' || root.employee_id === row.employee_id);
  }
  /** Keep child receipts for audit but count the primary selection only. */
  recordSelection(taskId: string, item: Pick<FrozenMemory, 'id' | 'revision'>, at: string): void {
    const inserted = this.db.run('INSERT OR IGNORE INTO memory_uses(memory_id,revision,session_id,at) VALUES (?,?,?,?)',
      item.id, item.revision, taskId, at);
    if (inserted.changes) this.db.run(`UPDATE memories SET use_count=use_count+1,last_used_at=? WHERE id=?
      AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND parent_task_id IS NULL AND COALESCE(root_task_id,id)=id AND COALESCE(trial,0)=0)`,
    at, item.id, taskId);
  }
  freeze(taskId: string, ctx: { projectId: string; employeeId: string; templateId: string; rootId?: string }): void {
    const row = knowledgeTask(this.db, taskId);
    const rootId = row.root_task_id ?? row.id;
    if (row.project_id !== ctx.projectId || row.employee_id !== ctx.employeeId || row.template_id !== ctx.templateId ||
        rootId !== (ctx.rootId ?? taskId)) throw new RdError(ErrorCodes.assignment_invalid, '工作项派工信息已变化');
    const root = knowledgeRoot(this.db, row);
    if (!root) throw new RdError(ErrorCodes.not_found, '无法继承其他项目或非根工作项的记忆');
    if (row.memory_set_hash !== null || row.skill_set_hash !== null) {
      readKnowledgeSnapshot(row, false);
      return;
    }
    const marked = rootId === taskId ? undefined : markedSnapshot(this.db, root);
    let selected: FrozenMemory[];
    let skills: FrozenSkill[];
    if (rootId !== taskId) {
      const snapshot = marked ?? readKnowledgeSnapshot(root, false);
      selected = scopedEntries(this.db, row, root, snapshot.memories, Boolean(marked));
      skills = inheritedSkills(this, row, root, snapshot.skills);
    } else {
      const candidates = this.db.all<MemoryRow>(`SELECT m.* FROM memories m WHERE m.purge_pending=0 AND m.state='active'
        AND ${trustedMemorySourceFilter(this.db)}
        AND (m.scope!='employee' OR (m.scope_ref=? AND ${this.employeeMemoryProjectFilter()}))
        ORDER BY m.created_at DESC, m.id`, ctx.employeeId, ctx.projectId);
      const chosen = selectMemories(candidates.map(row => this.memoryJson(row)), ctx);
      selected = chosen.map(({ id: memoryId, revision, scope, text }) => ({ id: memoryId, revision, scope, text }));
      skills = activeSkills(this, row);
    }
    saveKnowledgeSnapshot(this.db, this, row, selected, skills, this.now(), Boolean(marked));
  }
  tasksUsing(memoryId: string): Array<{ id: string; memory_set_json: string }> {
    const derived = derivedSkillIds(this.db, memoryId);
    const revisions = new Set<string>();
    if (derived.length) {
      const candidates = this.db.all<{ id: string; manifest_json: string }>(
        "SELECT id,manifest_json FROM employee_revisions WHERE instr(manifest_json,'skills/learned-')>0");
      for (const row of candidates) if (derived.some(id => containsPrivateSkill(row.manifest_json, id))) revisions.add(row.id);
    }
    return this.db.all<{ id: string; memory_set_json: string; revision_id: string }>(
      'SELECT id,memory_set_json,revision_id FROM tasks WHERE memory_set_json IS NOT NULL')
      .filter(row => revisions.has(row.revision_id) || (JSON.parse(row.memory_set_json) as FrozenMemory[]).some(item => item.id === memoryId))
      .map(({ id, memory_set_json }) => ({ id, memory_set_json }));
  }
  requestsUsing(memoryId: string): Array<{ handle_id: string; input_json: string; remote_ref: string | null; state: string }> {
    return this.db.all<{ handle_id: string; input_json: string; remote_ref: string | null; state: string }>(
      'SELECT r.handle_id,r.input_json,h.remote_ref,h.state FROM execution_requests r JOIN execution_handles h ON h.id = r.handle_id')
      .filter((row) => (JSON.parse(row.input_json) as { memories?: FrozenMemory[] }).memories?.some((item) => item.id === memoryId));
  }
  finalizePurge(row: MemoryRow): void {
    const at = this.now();
    // Purge overrides frozen-copy reproducibility; historical hashes remain commitments, not recoverable inputs.
    for (const task of this.tasksUsing(row.id)) {
      const set = (JSON.parse(task.memory_set_json) as FrozenMemory[]).map((item) => item.id === row.id ? { ...item, text: '[已清除]' } : item);
      this.db.run('UPDATE tasks SET memory_set_json = ? WHERE id = ?', JSON.stringify(set), task.id);
    }
    for (const request of this.requestsUsing(row.id)) {
      const input = JSON.parse(request.input_json) as { memories: FrozenMemory[] };
      input.memories = input.memories.map((item) => item.id === row.id ? { ...item, text: '[已清除]' } : item);
      this.db.run('UPDATE execution_requests SET input_json = ?,input_redacted = 1 WHERE handle_id = ?', JSON.stringify(input), request.handle_id);
    }
    const eventIds = new Set<number>();
    for (const event of this.db.all<{ id: number; payload_json: string }>("SELECT id,payload_json FROM run_events WHERE type = 'memory.remembered'")) {
      const payload = JSON.parse(event.payload_json) as { memoryId?: string; summary?: string };
      if (payload.memoryId === row.id) {
        eventIds.add(event.id);
        this.db.run('UPDATE run_events SET payload_json = ? WHERE id = ?', JSON.stringify({ ...payload, summary: '已记住：[已清除]' }), event.id);
      }
    }
    const derived = new Set(derivedSkillIds(this.db, row.id));
    const scrub = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(scrub); return; }
      if (!value || typeof value !== 'object') return;
      const object = value as Record<string, unknown>;
      if (object.source === 'employee-private' && typeof object.skillId === 'string' && derived.has(object.skillId) && 'content' in object)
        object.content = '[已清除]';
      if (object.id === row.id && 'text' in object) {
        object.text = 'state' in object ? '' : '[已清除]';
        if ('state' in object) { object.state = 'purged'; object.version = row.version + 1; object.purgePending = false; }
        if (object.source && typeof object.source === 'object') delete (object.source as Record<string, unknown>).quote;
      }
      if (object.memory && typeof object.memory === 'object' && (object.memory as { id?: unknown }).id === row.id && Array.isArray(object.revisions)) {
        for (const revision of object.revisions) if (revision && typeof revision === 'object') (revision as Record<string, unknown>).text = '';
      }
      if (typeof object.eventId === 'number' && eventIds.has(object.eventId)) object.summary = '已记住：[已清除]';
      Object.values(object).forEach(scrub);
    };
    for (const entry of this.db.all<{ key: string; response_json: string }>('SELECT key,response_json FROM idempotency_keys WHERE response_json IS NOT NULL')) {
      const value: unknown = JSON.parse(entry.response_json);
      scrub(value);
      const next = JSON.stringify(value);
      if (next !== entry.response_json) this.db.run('UPDATE idempotency_keys SET response_json = ? WHERE key = ?', next, entry.key);
    }
    this.db.run("UPDATE memory_revisions SET text = '' WHERE memory_id = ?", row.id);
    this.db.run("UPDATE memories SET state = 'purged',text = '',source_quote = NULL,purge_pending = 0,version = version + 1,updated_at = ? WHERE id = ?", at, row.id);
    this.db.run("INSERT INTO memory_events(memory_id,event,at) VALUES (?,'purge',?)", row.id, at);
  }
  hasPending(set: FrozenMemory[]): boolean { return set.some((item) => Boolean(this.memory(item.id)?.purge_pending)); }

  installed(): SkillInstallRow[] { return this.db.all("SELECT * FROM skill_installs WHERE state = 'installed' ORDER BY installed_at,id"); }
  installByRequest(requestId: string): SkillInstallRow | undefined { return this.db.get('SELECT * FROM skill_installs WHERE request_id = ?', requestId); }
  installById(id: string): SkillInstallRow | undefined { return this.db.get('SELECT * FROM skill_installs WHERE id = ?', id); }
  insertInstall(input: { skillId: string; version: string; contentHash: string; scope: SkillInstallScope; scopeRef: string | null;
    source: 'catalog' | 'local'; requestId: string; requestHash: string }): SkillInstallRow {
    const installId = id('install');
    this.db.run(`INSERT INTO skill_installs(id,skill_id,version,content_hash,scope,scope_ref,source,state,installed_at,request_id,request_hash)
      VALUES (?,?,?,?,?,?,?,'installed',?,?,?)`, installId, input.skillId, input.version, input.contentHash, input.scope,
    input.scopeRef, input.source, this.now(), input.requestId, input.requestHash);
    return this.installById(installId)!;
  }
  removeInstall(installId: string): void {
    const changed = this.db.run("UPDATE skill_installs SET state = 'removed',removed_at = ? WHERE id = ? AND state = 'installed'", this.now(), installId);
    if (!changed.changes) throw new RdError(ErrorCodes.not_found, '安装记录不存在');
  }
  localSkills(): LocalSkillRow[] { return this.db.all('SELECT * FROM local_skills ORDER BY created_at DESC'); }
  localSkill(id: string): LocalSkillRow | undefined { return this.db.get('SELECT * FROM local_skills WHERE id = ?', id); }
  localSkillVersion(skillId: string, version: string): LocalSkillRow | undefined {
    return this.db.get("SELECT * FROM local_skills WHERE skill_id = ? AND version = ? AND state = 'active'", skillId, version);
  }
  insertLocal(input: { skillId: string; version: string; title: string; summary: string; category: string;
    content: string; contentHash: string; sourceSessionId: string }): LocalSkillRow {
    const localId = id('skill'); const at = this.now();
    this.db.run(`INSERT INTO local_skills(id,skill_id,version,title,summary,category,content,content_hash,source_session_id,state,created_at,updated_at,version_no)
      VALUES (?,?,?,?,?,?,?,?,?,'draft',?,?,1)`, localId, input.skillId, input.version, input.title, input.summary, input.category,
    input.content, input.contentHash, input.sourceSessionId, at, at);
    return this.localSkill(localId)!;
  }
  editLocal(row: LocalSkillRow, input: { title: string; summary: string; content: string; contentHash: string }): LocalSkillRow {
    const changed = this.db.run(`UPDATE local_skills SET title = ?,summary = ?,content = ?,content_hash = ?,version_no = version_no + 1,updated_at = ?
      WHERE id = ? AND version_no = ? AND state = 'draft'`, input.title, input.summary, input.content, input.contentHash, this.now(), row.id, row.version_no);
    if (!changed.changes) throw new RdError(ErrorCodes.version_conflict, '草稿已变化');
    return this.localSkill(row.id)!;
  }
  activateLocal(row: LocalSkillRow): LocalSkillRow {
    const changed = this.db.run("UPDATE local_skills SET state = 'active',version_no = version_no + 1,updated_at = ? WHERE id = ? AND version_no = ? AND state = 'draft'", this.now(), row.id, row.version_no);
    if (!changed.changes) throw new RdError(ErrorCodes.version_conflict, '草稿已变化');
    return this.localSkill(row.id)!;
  }
}
