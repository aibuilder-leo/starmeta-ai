import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCodes, type MeetingPending, RdError, type WpsHostedResult } from '@starmeta-ai/contracts/rd';
import { MinuteLimit } from '../limits';
import type { AuthSession } from '../auth';

type Receipt = WpsHostedResult | { saved: boolean; message: string };
interface Job { owner: string; projectId: string; result?: Receipt | null }

/** A one-time WPS grant cannot be replayed. Keep just the receipt for its login, never the grant or meeting. */
export class WpsMeetingJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly limit = new MinuteLimit(6);
  private readonly running = new Set<Promise<void>>();

  async close() {
    await Promise.allSettled(this.running);
    this.jobs.clear();
  }

  run(req: FastifyRequest, reply: FastifyReply, session: AuthSession, projectId: string, work: () => Promise<Receipt>) {
    if (req.headers.prefer !== 'respond-async') return work();
    this.limit.take(session.userId);
    const requestId = randomUUID();
    const job: Job = { owner: session.tokenHash, projectId };
    this.jobs.set(requestId, job);
    const finish = (result: Receipt | null) => {
      job.result = result;
      setTimeout(() => this.jobs.delete(requestId), 120_000).unref();
    };
    const task = work().then(result => {
      if ('saved' in result) finish(result);
      else finish({ meetings: [], ...(result.noteId ? { noteId: result.noteId } : { message: result.message ?? '请重新选择这场会议。' }) });
    }, () => finish(null));
    this.running.add(task);
    void task.then(() => this.running.delete(task));
    return this.status(reply, session, projectId, requestId);
  }

  status(reply: FastifyReply, session: AuthSession, projectId: string, requestId: string) {
    const job = this.jobs.get(requestId);
    if (!job || job.owner !== session.tokenHash || job.projectId !== projectId)
      throw new RdError(ErrorCodes.not_found, '找不到这次整理记录，请查看个人纪要列表。');
    if (job.result === null) throw new RdError(ErrorCodes.not_ready, '没收到整理结果，请检查个人纪要列表和 WPS 授权。');
    if (job.result) return job.result;
    return reply.code(202).send({ state: 'pending', requestId } satisfies MeetingPending);
  }
}
