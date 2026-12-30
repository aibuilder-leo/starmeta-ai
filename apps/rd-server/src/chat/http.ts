import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ChatCancel, ChatCreate, ChatId, ChatSend, ErrorCodes, RdError, type DiscoverySource } from '@starmeta-ai/contracts/rd';
import { MinuteLimit } from '../limits';
import type { TaskCards } from './task-cards';
import type { PersonalHistory } from './history-tool';
import type { PersonalWps } from './wps-tool';
import type { ChatService } from './service';
import { cardPaths } from './task-card-http';
import type { HandoffDraftContext } from './handoff-prompt';

const defaultCollection = '/api/chats';

function endpoints(collection: string) {
  const chat = collection + '/:id';
  return { chat, stream: chat + '/stream', messages: chat + '/messages', cancel: chat + '/cancel' };
}

export function chatRoutes(collection = defaultCollection) {
  const { chat, stream, messages, cancel } = endpoints(collection);
  return {
    read: [collection, chat, stream, ...(collection === defaultCollection ? [cardPaths.collection] : [])],
    write: [...[collection, messages, cancel].map(route => 'POST ' + route), ...(collection === defaultCollection ? ['DELETE ' + chat, ...Object.values(cardPaths).map(path => 'POST ' + path)] : [])],
  };
}

type ChatIdentity = (request: FastifyRequest) => { owner: string; active: () => boolean; wps?: PersonalWps; history?: PersonalHistory; handoff?: () => HandoffDraftContext };

const id = (request: FastifyRequest) => ChatId.parse((request.params as { id: string }).id);

/** 对话绑定项目时校验调用者能访问该项目；没有提供时不允许绑定。 */
type ProjectAllowed = (request: FastifyRequest, projectId: string) => boolean;
/** 员工私聊时按实际身份、当前绑定和员工状态校验能否对话。 */
type EmployeeAllowed = (request: FastifyRequest, employeeId: string) => boolean;

export function registerChat(app: FastifyInstance, service: ChatService, identity: ChatIdentity, collection = defaultCollection, projectAllowed?: ProjectAllowed, employeeAllowed?: EmployeeAllowed,
  audit?: (employeeId: string, chatId: string) => void, cards?: TaskCards,
  discoveryAllowed?:(request:FastifyRequest,project:string,source:DiscoverySource)=>boolean): void {
  const privateLimit = new MinuteLimit(20);
  const { chat, stream, messages, cancel } = endpoints(collection);
  const streams = new Set<() => void>();
  // 历史读取和删除仍然只认本人，继续生成和订阅实时回复需要当前授权。
  function liveAccess(request: FastifyRequest, owner: string, active: () => boolean, chatId: string) {
    const { projectId, employeeId } = service.requireChat(owner, chatId);
    const allowed = () => {
      try {
        return active() && (!projectId || Boolean(projectAllowed?.(request, projectId))) &&
          (!employeeId || Boolean(employeeAllowed?.(request, employeeId)));
      } catch { return false; }
    };
    if (!allowed()) throw new RdError(ErrorCodes.forbidden, '当前不可继续对话');
    return { employeeId, allowed };
  }
  app.addHook('preClose', async () => { for (const end of streams) end(); });
  app.get(collection, async (request, reply) => {
    const { owner, active } = identity(request);
    const chats = service.list(owner);
    const visible = cards && projectAllowed && active()
      ? cards.history(owner,chats,projectId=>projectAllowed(request,projectId)) : chats;
    return reply.header('Cache-Control', 'private, no-store').send({ chats: visible });
  });
  app.post(collection, async (request, reply) => {
    const owner = identity(request).owner;
    const parsed = ChatCreate.safeParse(request.body ?? {});
    if (!parsed.success) throw new RdError(ErrorCodes.validation, '请分别创建项目对话和员工私聊');
    const { projectId, employeeId, discovery } = parsed.data;
    if (projectId && !projectAllowed?.(request, projectId)) throw new RdError(ErrorCodes.not_found, '项目不存在');
    if (employeeId && !employeeAllowed?.(request, employeeId)) throw new RdError(ErrorCodes.not_found, '员工不存在');
    if (discovery && projectId) {
      if (!cards || !discoveryAllowed?.(request,projectId,discovery))
        throw new RdError(ErrorCodes.version_conflict,'探索建议或项目权限已变化，请刷新后再试。');
      cards.checkDiscoveryDraft(owner,projectId,discovery);
      return reply.code(201).send(service.createFromDiscovery(owner,projectId,discovery));
    }
    const created = service.create(owner, projectId ?? null, employeeId ?? null);
    if (employeeId) audit?.(employeeId, created.id);
    return reply.code(201).send(created);
  });
  app.get(chat, async (request, reply) => reply.header('Cache-Control', 'private, no-store').send(service.get(identity(request).owner, id(request))));
  if (collection === defaultCollection) app.delete(chat, async (request, reply) => {
    const chatId = id(request);
    await service.remove(identity(request).owner, chatId, cards?.isProcessing(chatId));
    return reply.code(204).send();
  });
  app.post(messages, async (request, reply) => {
    const { owner, active, handoff, wps, history } = identity(request);
    const chatId = id(request);
    const { employeeId, allowed } = liveAccess(request, owner, active, chatId);
    const body = ChatSend.parse(request.body);
    const draft = employeeId || handoff ? undefined : cards?.draftTurn(owner, chatId, body.text);
    return reply.code(202).send(service.send(owner, chatId, body, allowed, handoff?.(),
      employeeId ? () => privateLimit.take(owner) : undefined, draft, {wps, history}));
  });
  app.post(cancel, async (request, reply) => {
    service.cancel(identity(request).owner, id(request), ChatCancel.parse(request.body).turnId);
    return reply.code(204).send();
  });
  app.get(stream, { exposeHeadRoute: false }, async (request, reply) => {
    const { owner, active } = identity(request);
    const chatId = id(request);
    const { allowed } = liveAccess(request, owner, active, chatId);
    reply.hijack();
    reply.raw.writeHead(200, {
      'X-Starmate-API': '1',
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Accel-Buffering': 'no',
    });
    const stop = service.watch(owner, chatId, (event) => {
      if (event.type === 'deleted' || !allowed() || reply.raw.writableLength > 1_048_576) {
        reply.raw.end();
        return;
      }
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      if (allowed() && reply.raw.writableLength <= 1_048_576) reply.raw.write(': keep-alive\n\n');
      else reply.raw.end();
    }, 5000);
    heartbeat.unref();
    const end = () => reply.raw.end();
    streams.add(end);
    reply.raw.on('close', () => { streams.delete(end); clearInterval(heartbeat); stop(); });
  });
}
