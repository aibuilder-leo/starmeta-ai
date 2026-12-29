import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ReviewCommand, ChatId, ErrorCodes, RdError, TaskCardAdjust, TaskCardDismiss, TaskCardGenerate, TaskCardStart } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { P1Http } from '../p1/http';
import { MinuteLimit } from '../limits';
import type { TaskCards } from './task-cards';
import { startFromCard, type CardActor } from './task-start';

const collection = '/api/chats/:id/task-card';
const item = collection + '/:cardId';
export const cardPaths = { collection, review: '/api/chats/:id/review', adjust: item + '/adjust', start: item + '/start', dismiss: item + '/dismiss' };

export function registerTaskCards(app: FastifyInstance, cards: TaskCards, cp: ControlPlane, p1?: P1Http) {
  const limit = new MinuteLimit(6);
  const context = (req: FastifyRequest, requireDispatch = false) => {
    const { owner, active } = p1?.chatIdentity(req) ?? { owner: 'local', active: () => true };
    return { owner, userId: p1?.collaborationIdentity(req).userId ?? 'local', admit: () => limit.take(owner), chatId: ChatId.parse((req.params as { id: string }).id), authorize(project: string) {
      if (!active()) throw new RdError(ErrorCodes.auth_required, '请重新登录');
      p1?.requireProjectRead(req, project);
      if (requireDispatch) p1?.cardDispatcher(req, project);
      cp.store.mustProject(project);
    } };
  };
  const cardId = (req: FastifyRequest) => (req.params as { cardId: string }).cardId;
  app.get(collection, async (req, reply) => reply.header('Cache-Control', 'private, no-store').send(await cards.latest(context(req))));
  app.post(collection, async (req, reply) => {
    const parsed = TaskCardGenerate.safeParse(req.body);
    if (!parsed.success) throw new RdError(ErrorCodes.validation,'请核对任务内容、来源和交付方式。只读要求请选择「先核实证据」。');
    const body = parsed.data;
    if (body.report) p1?.requireTaskRead(req,body.report.taskId);
    return reply.code(202).send(await cards.generate(context(req, !!body.preferredEmployeeId || !!body.report), body, (projectId, baseline) => {
      p1?.cardDispatcher(req, projectId);
      p1?.requireTaskRead(req, baseline.taskId);
      return cp.deliveryBaseline(projectId, baseline);
    }));
  });
  app.post(cardPaths.review, async req => {
    const command = ReviewCommand.parse(req.body);
    return cards.review(context(req), command, async (projectId, requestId) => {
      p1?.cardDispatcher(req, projectId);
      const body = { requestId, projectId, goal: '只读评审 GitHub PR #' + command.iid, workKind: 'review' as const,
        mergeRequestIid: command.iid, reviewTarget: { provider: 'github' as const, repository: command.repository, iid: command.iid },
        memberEmployeeIds: [], runnerPref: 'auto' as const };
      return p1 ? p1.start(req, body, undefined, true) : (await cp.createSession(body, requestId)).body;
    });
  });
  app.post(cardPaths.adjust, async req => cards.adjust(context(req), cardId(req), TaskCardAdjust.parse(req.body)));
  app.post(cardPaths.dismiss, async req => cards.dismiss(context(req), cardId(req), TaskCardDismiss.parse(req.body).expectedVersion));
  app.post(cardPaths.start, async req => {
    const actor = (project: string): CardActor => p1 ? p1.cardDispatcher(req, project) : { kind: 'local' };
    return cards.start(context(req), cardId(req), TaskCardStart.parse(req.body), card => startFromCard(card, actor(card.projectId),
      async (body, source) => p1 ? p1.start(req, body, source) : (await cp.createSession(body, body.requestId, source)).body),
    card => {
      actor(card.projectId);
      if (card.reportSource) p1?.requireTaskRead(req,card.reportSource.taskId);
      if (card.baseline) p1?.requireTaskRead(req, card.baseline.taskId);
    });
  });
}
