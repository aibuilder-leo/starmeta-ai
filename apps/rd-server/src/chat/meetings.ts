import { MeetingReviews } from './meeting-review';
import type { PersonalAgent } from '../personal/agent';
import { MeetingTrash, MeetingEdit, MeetingWatch } from '@starmeta-ai/contracts/rd';
import { researchEndpoints } from './research';
import type { FastifyInstance } from 'fastify';
import { ErrorCodes, MeetingActionPatch, MeetingListQuery, type MeetingPending, MeetingStatusQuery, MeetingInput, RdError, requestHash } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Store } from '../store';
import type { P1Http } from '../p1/http';
import { log } from '../log';
import { MinuteLimit } from '../limits';
import { memberContext } from './groups';
import type { ReadOnlyRounds } from './discussion';
import type { MeetingNotes } from './meeting-notes';

export function speechEndpoint(env: NodeJS.ProcessEnv) {
  if (!env.STARMATE_ASR_URL || !env.STARMATE_ASR_MODEL) return null;
  try {
    const url = new URL(env.STARMATE_ASR_URL);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

const formats = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/wav'];
const maxBytes = 12 * 1024 * 1024;
export function registerMeetings(app: FastifyInstance, store: Store, rounds: ReadOnlyRounds, notes: MeetingNotes, p1?: P1Http, personal?: PersonalAgent) {
  const reviews=new MeetingReviews(store,notes,!!p1);
  const notesLimit = new MinuteLimit(6), voiceLimit = new MinuteLimit(20);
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
  app.get('/api/meetings', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { projectId, noteId } = MeetingListQuery.parse(req.query);
    const who = memberContext(req, store, p1);
    if (!who.active() || !who.canRead(projectId)) throw new RdError(ErrorCodes.not_found, '项目不存在');
    let canEdit = true;
    try { p1?.cardDispatcher(req, projectId); } catch { canEdit = false; }
    return { notes: notes.list(projectId, who.userId, noteId), assigned: notes.assigned(projectId, who.userId), canEdit, viewerId: who.userId,
      members: canEdit ? notes.directory(projectId) : [], recipients:canEdit?reviews.members(projectId,who.userId):[],
      trash:canEdit?notes.trash(projectId,who.userId):[],shared:reviews.shared(projectId,who.userId), assistant:!!personal };
  });
  app.get('/api/meetings/review', async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const {projectId,noteId}=MeetingListQuery.required().parse(req.query);
    const who=memberContext(req,store,p1);
    if (!who.active() || !who.canRead(projectId)) throw new RdError(ErrorCodes.not_found,'纪要不可见');
    return reviews.details(projectId,who.userId,noteId);
  });
  app.post('/api/meetings/trash',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const {projectId,noteId,deleted}=MeetingTrash.parse(req.body),who=memberContext(req,store,p1);
    if(!who.active()||!who.canRead(projectId))throw new RdError(ErrorCodes.not_found,'纪要不可见');
    p1?.cardDispatcher(req,projectId);
    if(store.getSetting('kill_switch'))throw new RdError(ErrorCodes.forbidden,'当前已紧急停用');
    notes.setDeleted(projectId,who.userId,noteId,deleted);
    return {deleted};
  });
  app.post('/api/meetings/review', async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const edit=MeetingEdit.parse(req.body),who=memberContext(req,store,p1);
    if (!who.active() || !who.canRead(edit.projectId)) throw new RdError(ErrorCodes.not_found,'纪要不可见');
    p1?.cardDispatcher(req,edit.projectId);
    return reviews.change(who.userId,edit);
  });
  app.post('/api/meetings/watch', async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const form=MeetingWatch.parse(req.body),who=memberContext(req,store,p1);
    if (!personal || !who.active() || !who.canRead(form.projectId)) throw new RdError(ErrorCodes.not_found,'纪要不可见');
    const caller=p1?.decision(req).caller;
    const viewer={user:who.userId,issuer:caller?.issuer??'',active:who.active};
    const item=await personal.watchMeeting(viewer,form,notes);
    return {id:item.id};
  });
  // There is one writer. Only active work lives here; the saved note is the completion record.
  const running = new Map<string, { hash: string; projectId: string; work: ReturnType<MeetingNotes['create']> }>();
  const jobKey = (user: string, request: string) => requestHash([user, request]);
  const pending = (requestId: string): MeetingPending => ({ state: 'pending', requestId });
  app.get('/api/meetings/status', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const who = memberContext(req, store, p1);
    const query = MeetingStatusQuery.safeParse(req.query).data;
    if (!query) throw new RdError(ErrorCodes.validation, '请指定项目和要查的整理记录。');
    const { projectId, requestId } = query;
    if (!who.active() || !who.canRead(projectId)) throw new RdError(ErrorCodes.not_found, '纪要不可见');
    if (running.get(jobKey(who.userId, requestId))?.projectId === projectId)
      return reply.code(202).send(pending(requestId));
    const note = notes.byRequest(who.userId, requestId);
    if (!note || note.projectId !== projectId) throw new RdError(ErrorCodes.not_found, '没找到整理结果。请检查项目权限，或用原文重新整理。');
    return note;
  });
  app.post('/api/meetings', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const who = memberContext(req, store, p1);
    const input = MeetingInput.safeParse(req.body).data;
    if (!input) throw new RdError(ErrorCodes.validation, '请检查会议主题和原文，原文最多 32000 字。');
    const active = () => {
      if (!who.active() || !who.canRead(input.projectId)) return false;
      try { p1?.cardDispatcher(req, input.projectId); return true; } catch { return false; }
    };
    if (!who.active() || !who.canRead(input.projectId)) throw new RdError(ErrorCodes.not_found, '项目不存在');
    p1?.cardDispatcher(req, input.projectId);
    const { projectId, requestId } = input;
    const key = jobKey(who.userId, requestId), hash = requestHash(input);
    const job = running.get(key);
    if (job && job.hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, '这份纪要还在整理，不能替换原文。');
    const saved = notes.byRequest(who.userId, requestId, hash);
    if (saved) return saved;
    if (store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden, '服务已暂停，请恢复后再整理。');
    if (!job) notesLimit.take(who.userId);
    const work = job?.work ?? notes.create({ ...input, userId: who.userId }, active);
    if (!job) {
      running.set(key, { hash, projectId, work });
      const clear = () => running.delete(key);
      void work.then(clear, clear);
    }
    if (req.headers.prefer === 'respond-async') return reply.code(202).send(pending(requestId));
    const { note, created } = await work;
    if (!active()) throw new RdError(ErrorCodes.forbidden, '项目访问权限已变更');
    return reply.code(created && !job ? 201 : 200).send(note);
  });
  app.post('/api/meetings/actions/:id', async req => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const patch = MeetingActionPatch.parse(req.body);
    const who = memberContext(req, store, p1), projectId = notes.actionProject(id);
    if (!projectId || !who.active() || !who.canRead(projectId)) throw new RdError(ErrorCodes.not_found, '会议行动项不存在');
    if (store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden, '紧急停用期间无法更新行动项');
    let canEdit = true;
    try { p1?.cardDispatcher(req, projectId); } catch (error) {
      if (!patch.follow) throw error;
      canEdit = false;
    }
    return notes.update(id, patch, { userId: who.userId, canEdit });
  });
}
