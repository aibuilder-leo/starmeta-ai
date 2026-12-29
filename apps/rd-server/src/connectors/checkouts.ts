import {
  ErrorCodes,
  RdError,
  requestHash,
  type CheckoutProgress,
  type ConnectorCommand,
} from '@starmeta-ai/contracts/rd';

type Project = { id: string; name: string };
type Job = { owner: string; digest: string; progress: CheckoutProgress; result?: Project | Error };

// The control plane is single-instance. A retry after a restart uses the durable project operation key.
export class Checkouts {
  private readonly jobs = new Map<string, Job>();

  active(owner: string) {
    for (const job of this.jobs.values()) if (job.owner === owner && !job.result) return job.progress;
  }

  start(
    owner: string,
    key: string,
    cmd: Extract<ConnectorCommand, { action: 'create' }>,
    run: (update: (phase: CheckoutProgress['phase']) => void) => Promise<Project>
  ) {
    const id = requestHash([owner, key]);
    const digest = requestHash(cmd);
    const old = this.jobs.get(id);
    if (old) {
      if (old.digest !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '接入请求已用于其他仓库');
      return this.read(owner, key);
    }
    if (this.active(owner) || [...this.jobs.values()].filter((j) => !j.result).length >= 4)
      throw new RdError(ErrorCodes.conflict, '仓库正在接入，请稍后再试');
    const job: Job = { owner, digest, progress: { key, phase: 'checking' } };
    this.jobs.set(id, job);
    void run((phase) => {
      job.progress.phase = phase;
    })
      .then(
        (result) => {
          job.result = result;
        },
        (error) => {
          job.result =
            error instanceof RdError ? error : new RdError(ErrorCodes.not_ready, '检出未完成，请重新核验登录和授权');
        }
      )
      .finally(() => setTimeout(() => this.jobs.delete(id), 120_000).unref());
    return { checkout: job.progress };
  }

  read(owner: string, key: string) {
    const job = this.jobs.get(requestHash([owner, key]));
    if (!job) throw new RdError(ErrorCodes.not_found, '接入记录已过期，请检查项目列表后重试');
    if (job.result instanceof Error) throw job.result;
    return job.result ? { project: job.result } : { checkout: job.progress };
  }
}
