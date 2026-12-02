import { randomUUID } from 'node:crypto';
import type { ExecutionStore } from '../execution-store';
import type { AgentRuntime, AttemptContext, RuntimeResult } from '../runtime';
import type { Runner } from './types';

export class LocalRunner implements Runner {
  readonly id = 'local';
  readonly kind = 'local' as const;
  readonly label = '本地';
  private running = 0;
  constructor(private readonly runtime: AgentRuntime, readonly capacity = 3, private readonly handles?: ExecutionStore) {}
  health() { return { available: true, freeSlots: Math.max(0, this.capacity - this.running) }; }
  async run(req: AttemptContext): Promise<RuntimeResult> {
    if (this.running >= this.capacity) throw new Error('runner.local_capacity');
    this.running++;
    const handle = req.snapshot.autonomyPolicy === 'v2_publish' && this.handles
      ? this.handles.insert({ sessionId: req.taskId, runId: req.runId, attemptId: req.attemptId,
        runnerId: this.id, runnerKind: this.kind, epoch: req.epoch, submissionId: randomUUID() }) : undefined;
    if (handle) {
      this.handles!.transition(handle.id, 'accept');
      this.handles!.transition(handle.id, 'start');
    }
    try {
      const result = await this.runtime.run(req);
      if (handle) this.handles!.transition(handle.id, 'succeed');
      return result;
    } catch (error) {
      if (handle) this.handles!.transition(handle.id, 'fail');
      throw error;
    } finally { this.running--; }
  }
}
