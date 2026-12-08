import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ChatCancel, ChatId, ChatSend } from '@starmeta-ai/contracts/rd';
import type { ChatService } from './service';

const collection = '/api/chats';
const chat = `${collection}/:id`;
const stream = `${chat}/stream`;
const messages = `${chat}/messages`;
const cancel = `${chat}/cancel`;

export const chatReadRoutes = [collection, chat, stream];
export const chatWriteRoutes = [collection, messages, cancel].map(route => 'POST ' + route);

type ChatIdentity = (request: FastifyRequest) => { owner: string; active: () => boolean };

const id = (request: FastifyRequest) => ChatId.parse((request.params as { id: string }).id);

export function registerChat(app: FastifyInstance, service: ChatService, identity: ChatIdentity): void {
  const streams = new Set<() => void>();
  app.addHook('preClose', async () => { for (const end of streams) end(); });
  app.get(collection, async (request, reply) => reply.header('Cache-Control', 'private, no-store').send({ chats: service.list(identity(request).owner) }));
  app.post(collection, async (request, reply) => reply.code(201).send(service.create(identity(request).owner)));
  app.get(chat, async (request, reply) => reply.header('Cache-Control', 'private, no-store').send(service.get(identity(request).owner, id(request))));
  app.post(messages, async (request, reply) => {
    const { owner, active } = identity(request);
    return reply.code(202).send(service.send(owner, id(request), ChatSend.parse(request.body), active));
  });
  app.post(cancel, async (request, reply) => {
    service.cancel(identity(request).owner, id(request), ChatCancel.parse(request.body).turnId);
    return reply.code(204).send();
  });
  app.get(stream, { exposeHeadRoute: false }, async (request, reply) => {
    const { owner, active } = identity(request);
    const chatId = id(request);
    service.requireChat(owner, chatId);
    reply.hijack();
    reply.raw.writeHead(200, {
      'X-Starmate-API': '1',
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Accel-Buffering': 'no',
    });
    const stop = service.watch(owner, chatId, (event) => {
      if (!active() || reply.raw.writableLength > 1_048_576) {
        reply.raw.end();
        return;
      }
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      if (active() && reply.raw.writableLength <= 1_048_576) reply.raw.write(': keep-alive\n\n');
      else reply.raw.end();
    }, 5000);
    heartbeat.unref();
    const end = () => reply.raw.end();
    streams.add(end);
    reply.raw.on('close', () => { streams.delete(end); clearInterval(heartbeat); stop(); });
  });
}
