import {
  GrowthLearningDecision, GrowthLearningPage, GrowthLearningQuery, GrowthLearningTarget, type CallerContext,
  PracticeCheckDecision, PracticeLookup, PracticePreparation,
} from '@starmeta-ai/contracts/rd';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { P1Learning } from './learning';

const pagePath = '/api/employees/:id/growth/learning';
const decisionPath = pagePath + '/:proposalId';
const preparation = decisionPath + '/preparation';
const key = z.string().min(1).max(180).regex(/^\S+$/);
export const p1LearningReadRoutes = [pagePath, preparation] as const;
export const p1LearningWriteRoutes = ['POST ' + decisionPath, 'POST ' + preparation] as const;

export function registerP1LearningRoutes(app: FastifyInstance, learning: P1Learning, callerFor: (req: FastifyRequest) => CallerContext) {
  app.get(pagePath, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id } = GrowthLearningTarget.pick({ id: true }).parse(req.params);
    const { projectId } = GrowthLearningQuery.parse(req.query);
    return GrowthLearningPage.parse(learning.page(callerFor(req), { employeeId: id, projectId }));
  });
  app.post(decisionPath, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id, proposalId } = GrowthLearningTarget.parse(req.params);
    return GrowthLearningPage.parse(learning.decide(callerFor(req), { employeeId: id, proposalId },
      GrowthLearningDecision.parse(req.body), key.parse(req.headers['idempotency-key'])));
  });
  app.get(preparation, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id, proposalId } = GrowthLearningTarget.parse(req.params);
    return PracticePreparation.parse(learning.practice.read(callerFor(req),
      { employeeId: id, proposalId, ...PracticeLookup.parse(req.query) }));
  });
  app.post(preparation, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id, proposalId } = GrowthLearningTarget.parse(req.params);
    return PracticePreparation.parse(learning.practice.decide(callerFor(req), { employeeId: id, proposalId },
      PracticeCheckDecision.parse(req.body), key.parse(req.headers['idempotency-key'])));
  });
}
