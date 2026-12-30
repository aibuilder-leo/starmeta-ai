import { replyStyle } from '../plain-language';
import { meetingRequest, type MeetingRequest } from './meeting-query';
import { asksHistory, type PersonalHistory } from './history-tool';
import { asksWps, type PersonalWps } from './wps-tool';
import { measureCall } from '../operations-metrics';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCodes, RdError, type ChatSend, type ChatSummary, type ChatTurn, type ChatView, type DiscoverySource, type TaskCard } from '@starmeta-ai/contracts/rd';
import { Db } from '../db';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { syntheticHandoff, type HandoffDraftContext } from './handoff-prompt';

const chatSchema = `
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleting INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chats_owner_updated ON chats(owner, updated_at);
CREATE TABLE IF NOT EXISTS chat_discovery_links (
  chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  report_id TEXT NOT NULL, idea_id TEXT NOT NULL, card_id TEXT
);
CREATE INDEX IF NOT EXISTS discovery_chats_by_report ON chat_discovery_links(report_id,idea_id);

CREATE TABLE IF NOT EXISTS chat_turns (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  text TEXT NOT NULL,
  reply TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'cancelled', 'failed')),
  created_at TEXT NOT NULL,
  UNIQUE (chat_id, request_id)
);
CREATE TABLE IF NOT EXISTS chat_review_links (
  turn_id TEXT PRIMARY KEY REFERENCES chat_turns(id) ON DELETE CASCADE, task_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS chat_turns_order ON chat_turns(chat_id, seq);
`;

export function openChatDatabase(path: string): Db {
  const db = new Db(new DatabaseSync(path));
  try {
    if (path !== ':memory:') chmodSync(path, 0o600);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
    db.exec(chatSchema);
    if (!db.all<{ name: string }>('PRAGMA table_info(chats)').some(column => column.name === 'deleting')) {
      db.exec('ALTER TABLE chats ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0');
    }
    return db;
  } catch (error) {
    db.raw.close();
    throw error;
  }
}

interface PrivateReads {
  wps?: PersonalWps | undefined;
  history?: PersonalHistory | undefined;
}

export interface ChatRun extends PrivateReads {
  /** Server-selected budget for a read-only round. The configured model limit still wins. */
  readTimeoutMs?: number;
  meetings?: MeetingRequest;
  progress?: (value: NonNullable<ChatTurn['meetingProgress']>) => void;
  employeeId?: string;
  modelTaskId?: string;
  chatId: string;
  text: string;
  signal: AbortSignal;
  /** 覆盖默认对话人设；复盘回合用它要求“只输出一个 JSON 对象”。 */
  system?: string;
  draft?: Pick<TaskCard, 'title' | 'requestText' | 'acceptance' | 'workType' | 'latestBranch' | 'diffOnly'>;
  handoff?: HandoffDraftContext;
  emit: (delta: string) => void;
}

export interface ChatRuntime {
  available?(): boolean;
  run(input: ChatRun): Promise<void>;
  removeHistory?(chatId: string): Promise<void>;
}

export class FakeChatRuntime implements ChatRuntime {
  async run({ text, emit, signal, handoff }: ChatRun): Promise<void> {
    if (handoff) {
      await delay(200, undefined, { signal });
      emit(syntheticHandoff(handoff, text));
      return;
    }
    emit('本地模拟回复\n\n');
    await delay(200, undefined, { signal });
    emit(text);
  }
}

type ActiveTurn = { turn: ChatTurn; controller: AbortController; done: Promise<void> };
type ChatEvent = { type: 'snapshot'; data: ChatView } | { type: 'turn'; data: ChatTurn } | { type: 'deleted' };

const maximumReplyLength = 64_000;

export class ChatService {
  private readonly active = new Map<string, ActiveTurn>();
  private readonly deleting = new Map<string, Promise<void>>();
  private readonly listeners = new Map<string, Set<(event: ChatEvent) => void>>();
  private closing = false;

  /** 私聊仅使用员工的只读人设和职责，不注入项目经历。 */
  constructor(private readonly db: Db, private readonly runtime: ChatRuntime, private readonly stopped: () => boolean,
    private readonly persona?: (employeeId: string) => string | undefined,
    private readonly search?: (id: string, query: string, signal: AbortSignal) => Promise<{ context: string; sources: string } | undefined>) {
    db.run("UPDATE chat_turns SET state = 'failed' WHERE state = 'running'");
    const columns = db.all<{ name: string }>('PRAGMA table_info(chats)').map((column) => column.name);
    if (!columns.includes('project_id')) db.run('ALTER TABLE chats ADD COLUMN project_id TEXT');
    if (!columns.includes('employee_id')) db.run('ALTER TABLE chats ADD COLUMN employee_id TEXT');
  }

  create(owner: string, projectId: string | null = null, employeeId: string | null = null): ChatSummary {
    const now = new Date().toISOString();
    const chat = { id: randomUUID(), title: '新对话', createdAt: now, updatedAt: now, projectId, employeeId };
    this.db.run('INSERT INTO chats (id, owner, title, created_at, updated_at, project_id, employee_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      chat.id, owner, chat.title, now, now, projectId, employeeId);
    return chat;
  }

  createFromDiscovery(owner:string,projectId:string,source:DiscoverySource) {
    return this.db.tx(()=>{
      const chat=this.create(owner,projectId);
      this.db.run('INSERT INTO chat_discovery_links(chat_id,report_id,idea_id) VALUES(?,?,?)',chat.id,source.reportId,source.ideaId);
      return chat;
    });
  }

  list(owner: string): ChatSummary[] {
    return this.db.all<ChatSummary>(
      'SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, project_id AS projectId, employee_id AS employeeId FROM chats WHERE owner = ? ORDER BY updated_at DESC, id', owner);
  }

  get(owner: string, id: string): ChatView {
    const chat = this.requireChat(owner, id);
    const turns = this.db.all<ChatTurn>(
      'SELECT id, text, reply, state, created_at AS createdAt, task_id AS reviewTaskId FROM chat_turns LEFT JOIN chat_review_links ON turn_id=id WHERE chat_id = ? ORDER BY seq', id);
    for (const turn of turns) if (!turn.reviewTaskId) delete turn.reviewTaskId;
    const active = this.active.get(id);
    if (active) {
      const last = turns.at(-1);
      if (last?.id === active.turn.id) turns[turns.length - 1] = { ...active.turn };
    }
    return { chat, turns };
  }

  async remove(owner: string, id: string, cardOperationPending = false): Promise<void> {
    this.requireChat(owner, id);
    if (cardOperationPending) throw new RdError(ErrorCodes.conflict, '正在处理任务，请稍后再删除对话');
    if (this.active.has(id)) throw new RdError(ErrorCodes.conflict, '请先停止回复，再删除对话');
    const pending = this.deleting.get(id);
    if (pending) return pending;

    // Keep retries possible after a restart without letting a partially removed history resume.
    this.db.run('UPDATE chats SET deleting = 1 WHERE id = ?', id);
    const removal = Promise.resolve().then(async () => {
      await this.runtime.removeHistory?.(id);
      this.db.run('DELETE FROM chats WHERE id = ?', id);
      this.publish(id, { type: 'deleted' });
    });
    this.deleting.set(id, removal);
    try { await removal; }
    finally { this.deleting.delete(id); }
  }

  recordReview(owner: string, id: string, request: ChatSend, reviewTaskId: string, name: string) {
    this.requireChat(owner, id);
    if (this.db.get('SELECT 1 FROM chat_review_links WHERE task_id=?', reviewTaskId)) return;
    const turn: ChatTurn = { id: randomUUID(), text: request.text, reply: '已派给 ' + name, state: 'completed', createdAt: new Date().toISOString(), reviewTaskId };
    this.db.tx(() => {
      this.db.run('UPDATE chats SET title=CASE WHEN EXISTS (SELECT 1 FROM chat_turns WHERE chat_id=?) THEN title ELSE ? END,updated_at=? WHERE id=?',
        id, turn.text.slice(0, 60), turn.createdAt, id);
      this.db.run('INSERT INTO chat_turns (id, chat_id, request_id, text, reply, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        turn.id, id, 'review:' + request.requestId, turn.text, turn.reply, turn.state, turn.createdAt);
      this.db.run('INSERT INTO chat_review_links VALUES (?,?)', turn.id, reviewTaskId);
    });
    this.publish(id, { type: 'turn', data: turn });
  }

  send(owner: string, id: string, request: ChatSend, authorized: () => boolean, handoff?: HandoffDraftContext, admit?: () => void, draft?: ChatRun['draft'] | 'supplement', reads?: PrivateReads): ChatTurn {
    this.requireChat(owner, id);
    if (this.db.get<{ deleting: number }>('SELECT deleting FROM chats WHERE id = ?', id)?.deleting === 1) {
      throw new RdError(ErrorCodes.conflict, '此对话正在删除，请重试删除操作');
    }
    const existing = this.db.get<ChatTurn>(
      'SELECT id, text, reply, state, created_at AS createdAt FROM chat_turns WHERE chat_id = ? AND request_id = ?', id, request.requestId);
    if (existing) {
      if (existing.text !== request.text) throw new RdError(ErrorCodes.conflict, '此消息编号已被使用');
      const active = this.active.get(id);
      if (active?.turn.id === existing.id) return { ...active.turn };
      return existing;
    }
    if (this.closing || this.stopped() || !authorized()) throw new RdError(ErrorCodes.forbidden, '当前无法开始对话');
    if (this.active.has(id)) throw new RdError(ErrorCodes.conflict, '请等待当前回复完成');

    admit?.();
    // Corrections wait for the owner's decision on the card. Questions can discuss the draft.
    const supplement = draft === 'supplement';
    const turn: ChatTurn = { id: randomUUID(), text: request.text, createdAt: new Date().toISOString(),
      reply: supplement ? '任务卡还没改。请核对补充内容，再点「更新这张卡」。' : '',
      state: supplement ? 'completed' : 'running' };
    this.db.tx(() => {
      this.db.run(`UPDATE chats SET
        title = CASE WHEN EXISTS (SELECT 1 FROM chat_turns WHERE chat_id = ?) THEN title ELSE ? END,
        updated_at = ? WHERE id = ?`, id, turn.text.replace(/\s+/gu, ' ').slice(0, 60), turn.createdAt, id);
      this.db.run('INSERT INTO chat_turns (id, chat_id, request_id, text, reply, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        turn.id, id, request.requestId, turn.text, turn.reply, turn.state, turn.createdAt);
    });

    if (supplement) {
      this.publish(id, { type: 'turn', data: turn });
      return { ...turn };
    }
    const controller = new AbortController();
    // Start after installing the active record, including for synchronous test runtimes.
    const done = Promise.resolve().then(() => this.run(id, turn, controller, authorized, handoff, draft, reads));
    this.active.set(id, { turn, controller, done });
    this.publish(id, { type: 'turn', data: turn });
    return { ...turn };
  }

  cancel(owner: string, id: string, turnId: string): void {
    this.requireChat(owner, id);
    const active = this.active.get(id);
    if (active?.turn.id === turnId) active.controller.abort();
  }

  watch(owner: string, id: string, onEvent: (event: ChatEvent) => void): () => void {
    const snapshot = this.get(owner, id);
    const listeners = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, listeners);
    listeners.add(onEvent);
    onEvent({ type: 'snapshot', data: snapshot });
    return () => {
      listeners.delete(onEvent);
      if (listeners.size === 0) this.listeners.delete(id);
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    const running = [...this.active.values()];
    for (const { controller } of running) controller.abort();
    await Promise.allSettled([...running.map(({ done }) => done), ...this.deleting.values()]);
  }

  requireChat(owner: string, id: string): ChatSummary {
    const chat = this.db.get<ChatSummary>(
      'SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, project_id AS projectId, employee_id AS employeeId FROM chats WHERE id = ? AND owner = ?', id, owner);
    if (!chat) throw new RdError(ErrorCodes.not_found, '对话不存在');
    return chat;
  }

  private publish(id: string, event: ChatEvent): void {
    for (const listener of this.listeners.get(id) ?? []) listener(event);
  }

  private async run(id: string, turn: ChatTurn, controller: AbortController, authorized: () => boolean, handoff?: HandoffDraftContext, draft?: ChatRun['draft'],{wps,history}: PrivateReads = {}): Promise<void> {
    const signal = controller.signal;
    const live = () => !signal.aborted && !this.stopped() && authorized();
    let current: (() => boolean) | undefined;
    const allowed = () => live() && (!current || current());
    let update: ReturnType<typeof setTimeout> | undefined;
    const check = setInterval(() => { if (!allowed()) controller.abort(); }, 1000);
    check.unref();
    try {
      signal.throwIfAborted();
      const employeeId = this.db.get<{ employee_id: string | null }>('SELECT employee_id FROM chats WHERE id = ?', id)?.employee_id;
      if (!allowed()) throw new Error('chat.revoked');
      const references = employeeId ? await this.search?.(employeeId, turn.text, signal) : undefined;
      const system = employeeId ? replyStyle + '\n' + (this.persona?.(employeeId) ?? '') + (references?.context ?? '') : undefined;
      if (!allowed()) throw new Error('chat.revoked');
      const personal = !employeeId && !draft && !handoff;
      // Only the signed-in web assistant receives both private capabilities.
      const meetings = personal && history && wps ? meetingRequest(turn.text) : undefined;
      const progress: NonNullable<ChatRun['progress']> = value => {
        if (!allowed()) { controller.abort(); return; }
        turn.meetingProgress = value;
        this.publish(id, { type: 'turn', data: { ...turn } });
      };
      if (meetings) progress({stage:'list'});
      await measureCall(this.db, employeeId ? 'private_chat' : 'chat', () => this.runtime.run({
        chatId: id,
        ...(employeeId ? { employeeId } : {}),
        ...(personal && !meetings && history && asksHistory(turn.text)
          ? {history:async (op, valid) => {
            if (!live()) return;
            const result = await history(op, () => live() && valid());
            current = result?.active;
            if (allowed()) return result;
          }} : personal && wps && (meetings || asksWps(turn.text))
            ? {...(meetings ? {meetings, progress} : {}), wps:async (op)=>{ signal.throwIfAborted(); return allowed()?wps(op):undefined; }} : {}),
        text: turn.text,
        signal,
        ...(system ? { system } : {}),
        ...(draft ? { draft } : {}),
        ...(handoff ? { handoff } : {}),
        emit: (delta) => {
          if (signal.aborted || !allowed()) {
            controller.abort();
            return;
          }
          turn.reply += delta.slice(0, maximumReplyLength - turn.reply.length);
          if (turn.reply.length >= maximumReplyLength) throw new Error('chat.response_too_long');
          update ??= setTimeout(() => {
            update = undefined;
            if (!allowed()) { controller.abort(); return; }
            this.publish(id, { type: 'turn', data: turn });
          }, 40);
        },
      }));
      if (!allowed()) controller.abort();
      if (references && !signal.aborted) turn.reply = turn.reply.slice(0,maximumReplyLength - references.sources.length) + references.sources;
      turn.state = signal.aborted ? 'cancelled' : 'completed';
    } catch {
      turn.state = signal.aborted ? 'cancelled' : 'failed';
    } finally {
      delete turn.meetingProgress;
      clearInterval(check);
      clearTimeout(update);
      this.active.delete(id);
      this.db.run('UPDATE chat_turns SET reply = ?, state = ? WHERE id = ?', turn.reply, turn.state, turn.id);
      this.publish(id, { type: 'turn', data: turn });
    }
  }
}
