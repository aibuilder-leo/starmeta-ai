import { ErrorCodes, GrowthCloudCheck, GrowthDecisionReceipt, GrowthMemoryDecision, GrowthMemoryQuery, GrowthTimelinePage, ProjectMemoryReceipt, ProjectMemorySuggestion, RdError, sha256, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sanitizeEvidenceText } from '../evidence-text';
import type { P1Growth } from './growth';
import type { P1GrowthWriteback } from './growth-writeback';
import type { P1Learning } from './learning';
import { p1LearningReadRoutes, p1LearningWriteRoutes, registerP1LearningRoutes } from './learning-http';

const growth = '/api/employees/:id/growth';
const memory = '/api/memories/:id/growth';
const proposals = '/api/memories/:id/repository-proposals';
const proposal = proposals + '/:proposalId';
const preview = proposal + '/preview';

export const p1GrowthReadRoutes = [growth, memory, proposals, proposal, preview, ...p1LearningReadRoutes] as const;
export const p1GrowthWriteRoutes = ['POST ' + growth + '/suggestions', 'POST ' + memory + '/decision', 'POST ' + memory + '/verify', 'POST ' + proposals, 'POST ' + proposal + '/decision', ...p1LearningWriteRoutes] as const;

interface PreviewRequest { projectId: string; memoryId: string; proposalId: string; previewRef: string; patchDigest: string }
export interface P1GrowthHttpOptions {
  growth: P1Growth;
  learning?: P1Learning;
  writeback?: P1GrowthWriteback;
  /** Read the retained preparation artifact. The returned patch must be the exact frozen, reviewable text. */
  readPreview?(request: PreviewRequest): Promise<string | undefined>;
}

const id = z.string().min(1).max(200);
const version = z.number().int().positive();
const queryVersion = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(version);
const projectOnly = z.strictObject({ projectId: id });
const cursorShape = z.strictObject({ projectId: id, employeeId: id, at: z.iso.datetime(), id });
const historyQuery = projectOnly.extend({
  before: z.string().max(1024).regex(/^[A-Za-z0-9_-]+$/).optional(),
  limit: queryVersion.refine((value) => value <= 100).optional(),
});
const memoryDecisionFields = projectOnly.extend({ expectedVersion: version });
const proposalRequest = projectOnly.extend({ memoryRevision: version });
const proposalDecision = projectOnly.extend({ expectedVersion: version, decision: z.enum(['approve', 'reject']) });
const key = (req: FastifyRequest) => z.string().min(1).max(180).regex(/^\S+$/).parse(req.headers['idempotency-key']);
const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'private, no-store');
const memoryId = (req: FastifyRequest) => z.strictObject({ id }).parse(req.params).id;
const proposalIds = (req: FastifyRequest) => {
  const params = z.strictObject({ id, proposalId: id }).parse(req.params);
  return { memoryId: params.id, proposalId: params.proposalId };
};

function decodeCursor(encoded: string, scope: { projectId: string; employeeId: string }) {
  try {
    const cursor = cursorShape.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
    if (cursor.projectId === scope.projectId && cursor.employeeId === scope.employeeId) {
      return { at: cursor.at, id: cursor.id };
    }
  } catch { /* Invalid cursors map to a single validation error. */ }
  throw new RdError(ErrorCodes.validation, '时间线游标无效');
}

export function registerP1GrowthRoutes(
  app: FastifyInstance,
  options: P1GrowthHttpOptions,
  callerFor: (req: FastifyRequest) => CallerContext,
): void {
  if (options.learning) registerP1LearningRoutes(app, options.learning, callerFor);
  type ProposalView = ReturnType<P1GrowthWriteback['read']>;
  function publicProposal(row: ProposalView) {
    const { previewRef, ...record } = row;
    return { ...record, previewAvailable: Boolean(options.readPreview && previewRef && row.patchDigest) };
  }

  app.get(growth, async (req, reply) => {
    noStore(reply);
    const { projectId, before, limit } = historyQuery.parse(req.query);
    const scope = { projectId, employeeId: z.strictObject({ id }).parse(req.params).id };
    const result = options.growth.growthHistory(callerFor(req), { ...scope, limit,
      ...(before ? { before: decodeCursor(before, scope) } : {}) });
    return GrowthTimelinePage.parse({ items: result.items, nextBefore: result.nextBefore
      ? Buffer.from(JSON.stringify({ ...scope, ...result.nextBefore })).toString('base64url') : null });
  });
  app.post(growth + '/suggestions', async (req, reply) => {
    noStore(reply);
    const employeeId = z.strictObject({ id }).parse(req.params).id;
    return ProjectMemoryReceipt.parse(options.growth.propose(callerFor(req),
      { ...ProjectMemorySuggestion.parse(req.body), employeeId }, key(req)));
  });
  app.get(memory, async (req, reply) => {
    noStore(reply);
    const query = GrowthMemoryQuery.parse(req.query);
    return { memory: options.growth.memoryDetails(callerFor(req), { ...query, memoryId: memoryId(req) }),
      writebackAvailable: Boolean(options.writeback) };
  });
  app.post(memory + '/decision', async (req, reply) => {
    noStore(reply);
    return GrowthDecisionReceipt.parse(await options.growth.decideAndSync(callerFor(req),
      { ...GrowthMemoryDecision.parse(req.body), memoryId: memoryId(req) }, key(req)));
  });
  app.post(memory + '/verify', async (req, reply) => {
    noStore(reply);
    return GrowthCloudCheck.parse(await options.growth.verifyCloud(callerFor(req),
      { ...memoryDecisionFields.parse(req.body), memoryId: memoryId(req) }));
  });

  const writeback = options.writeback;
  if (!writeback) return;

  async function verifiedPreview(caller: CallerContext, ref: { projectId: string; memoryId: string; proposalId: string }) {
    const before = writeback!.read(caller, ref);
    if (!options.readPreview || !before.previewRef || !before.patchDigest) throw new RdError(ErrorCodes.not_found, '未取得写回预览');
    const patch = await options.readPreview({ ...ref, previewRef: before.previewRef, patchDigest: before.patchDigest });
    const after = writeback!.read(caller, ref);
    if (after.previewRef !== before.previewRef || after.patchDigest !== before.patchDigest) {
      throw new RdError(ErrorCodes.version_conflict, '写回预览已经变化');
    }
    if (typeof patch !== 'string' || !patch || Buffer.byteLength(patch) > 65_536 || sha256(patch) !== before.patchDigest ||
        sanitizeEvidenceText(patch, { maxBytes: 65_536 }).text !== patch) {
      throw new RdError(ErrorCodes.not_ready, '写回预览无法核验');
    }
    return { patch, patchDigest: before.patchDigest, baseSha: before.baseSha, commitSha: before.commitSha };
  }

  app.get(proposals, async (req, reply) => {
    noStore(reply);
    const { projectId } = projectOnly.parse(req.query);
    return { proposals: writeback.list(callerFor(req), { projectId, memoryId: memoryId(req) }).map(publicProposal) };
  });
  app.post(proposals, async (req, reply) => {
    noStore(reply).code(202);
    return publicProposal(writeback.request(callerFor(req), { ...proposalRequest.parse(req.body), memoryId: memoryId(req) }, key(req)));
  });
  app.get(proposal, async (req, reply) => {
    noStore(reply);
    return publicProposal(writeback.read(callerFor(req), { ...proposalIds(req), ...projectOnly.parse(req.query) }));
  });
  app.get(preview, async (req, reply) => {
    noStore(reply);
    return verifiedPreview(callerFor(req), { ...proposalIds(req), ...projectOnly.parse(req.query) });
  });
  app.post(proposal + '/decision', async (req, reply) => {
    noStore(reply);
    const caller = callerFor(req);
    const input = { ...proposalIds(req), ...proposalDecision.parse(req.body) };
    if (input.decision === 'approve') await verifiedPreview(caller, input);
    return publicProposal(writeback.decide(caller, input, key(req)));
  });
}
