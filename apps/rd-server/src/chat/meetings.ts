import { researchEndpoints } from './research';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ErrorCodes, MeetingInput, MeetingNote, MeetingSummary, RdError, requestHash } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Store } from '../store';
import type { P1Http } from '../p1/http';
import { log } from '../log';
import { MinuteLimit } from '../limits';
import { memberContext } from './groups';
import type { ReadOnlyRounds } from './discussion';

type NoteRow = { id: string; title: string; text: string; project_id: string; summary_json: string; created_at: string; simulated: number; input_hash: string };
function note(row: NoteRow) {
  return MeetingNote.parse({ id: row.id, title: row.title, text: row.text, projectId: row.project_id, summary: JSON.parse(row.summary_json),
    createdAt: row.created_at, simulated: Boolean(row.simulated) });
}

function mockSummary(text: string): MeetingSummary {
  const rows = text.split(/[\n。；]+/u).map(row => row.trim().slice(0, 500)).filter(Boolean).slice(0, 16);
  const decisions = rows.filter(row => /决定|确定|同意|选定/.test(row));
  const todos = rows.filter(row => /需要|完成|负责|待办|跟进|新增|修复/.test(row));
  return { discussion: rows, decisions, todos, candidates: todos.length ? todos : rows.slice(0, 1) };
}

export function speechEndpoint(env: NodeJS.ProcessEnv) {
  if (!env.STARMATE_ASR_URL || !env.STARMATE_ASR_MODEL) return null;
  try {
    const url = new URL(env.STARMATE_ASR_URL);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

const formats = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/wav'];
const maxBytes = 12 * 1024 * 1024;
export function registerMeetings(app: FastifyInstance, store: Store, rounds: ReadOnlyRounds, p1?: P1Http) {
  const db = store.database, notesLimit = new MinuteLimit(6), voiceLimit = new MinuteLimit(20);
  const endpoint = speechEndpoint(process.env);
  const model = process.env.STARMATE_ASR_MODEL;
  const key = process.env.STARMATE_ASR_API_KEY;
  app.get('/api/collaboration', async () => ({ meetings: true, groups: true, research: researchEndpoints().length > 0, speech: Boolean(endpoint), simulated: rounds.simulated }));
  app.addContentTypeParser(formats, { parseAs: 'buffer', bodyLimit: maxBytes }, (_req, body, done) => done(null, body));
  app.post('/api/speech/transcribe', { bodyLimit: maxBytes }, async (req, reply) => {
    const who = memberContext(req, store, p1);
    if (!endpoint || !model) return reply.code(503).send({ error: { code: 'speech_unavailable', message: '尚未配置语音识别' } });
    const format = req.headers['content-type']?.split(';')[0]?.trim();
    if (!format || !formats.includes(format) || !Buffer.isBuffer(req.body) || !req.body.length || req.body.length > maxBytes)
      throw new RdError(ErrorCodes.validation, '音频格式或大小无效');
    if (!who.active() || store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden, '语音识别当前不可用');
    voiceLimit.take(who.userId);
    const start = Date.now();
    let ok = false;
    try {
      const form = new FormData();
      form.set('model', model);
      form.set('file', new Blob([new Uint8Array(req.body)], { type: format }), 'recording.' + format.slice(6));
      const response = await fetch(endpoint, { method: 'POST', redirect: 'error', body: form,
        headers: key ? { authorization: 'Bearer ' + key } : {}, signal: AbortSignal.timeout(90000) });
      if (!response.ok || !who.active() || store.getSetting('kill_switch')) throw Error('not_available');
      const result = z.object({ text: z.string().trim().min(1).max(32000) }).parse(await response.json());
      ok = true;
      return reply.header('Cache-Control', 'no-store').send(result);
    } catch {
      return reply.code(502).send({ error: { code: 'speech_failed', message: '识别失败，请重试或改用文字输入' } });
    } finally { log.info('speech.transcribe', { ms: Date.now() - start, ok }); }
  });
  app.get('/api/meetings', async req => {
    const { projectId } = z.strictObject({ projectId: z.string().min(1) }).parse(req.query);
    if (!memberContext(req, store, p1).canRead(projectId)) throw new RdError(ErrorCodes.not_found, '项目不存在');
    return { notes: db.all<NoteRow>('SELECT * FROM meeting_notes WHERE project_id=? ORDER BY created_at DESC LIMIT 30', projectId).map(note) };
  });
  app.post('/api/meetings', async (req, reply) => {
    const who = memberContext(req, store, p1);
    const input = MeetingInput.parse(req.body);
    const active = () => who.active() && who.canRead(input.projectId);
    if (!active()) throw new RdError(ErrorCodes.not_found, '项目不存在');
    p1?.cardDispatcher(req, input.projectId);
    const hash = requestHash(input);
    const known = () => {
      const existing = db.get<NoteRow>('SELECT * FROM meeting_notes WHERE created_by=? AND request_id=?', who.userId, input.requestId);
      if (existing && existing.input_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已使用');
      return existing && note(existing);
    };
    const previous = known();
    if (previous) return previous;
    notesLimit.take(who.userId);
    let summary: MeetingSummary;
    try {
      const raw = await rounds.run('meeting', '整理会议。只输出 JSON 对象，discussion 讨论要点、decisions 已决定事项、todos 待办、candidates 研发需求候选。每项是至多16条、每条不超过500字的字符串数组。无依据时用空数组。',
        JSON.stringify({ title: input.title, content: input.text }), active, () => JSON.stringify(mockSummary(input.text)));
      summary = MeetingSummary.parse(JSON.parse(raw));
    } catch { throw new RdError(ErrorCodes.not_ready, '会议纪要未能整理，请稍后重试'); }
    if (!active()) throw new RdError(ErrorCodes.forbidden, '项目访问权限已变更');
    p1?.cardDispatcher(req, input.projectId);
    const raced = known();
    if (raced) return raced;
    const id = randomUUID();
    db.tx(() => {
      db.run('INSERT INTO meeting_notes(id,project_id,title,text,summary_json,created_by,created_at,simulated,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
        id, input.projectId, input.title, input.text, JSON.stringify(summary), who.userId, new Date().toISOString(), Number(rounds.simulated), input.requestId, hash);
      store.audit('meeting.created', id, {});
    });
    return reply.code(201).send(known());
  });
}
