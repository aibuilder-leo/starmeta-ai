import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { FakeRuntime } from '../src/runtime';
import { openCrashFixture } from './fixtures/p1-kill-worker';
import { removeTestDir } from './helpers';

it('retains the project lock across a hard process kill until the provider confirms the parked sandbox is stopped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-hard-kill-'));
  const worker = fileURLToPath(new URL('./fixtures/p1-kill-worker.ts', import.meta.url));
  const child = fork(worker, [dir], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  const exited = once(child, 'exit');
  let server: ReturnType<typeof openCrashFixture>['server'] | undefined;
  try {
    const message = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(100_000) }).then(([value]) => value),
      exited.then(() => { throw Error('Worker exited before its execute attempt: ' + stderr); }),
    ]) as { first: string; second: string; attempt: string; sandbox: string };
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;
    class ReopenedSandbox extends FakeSandboxProvider {
      stopped = false;
      override async release(id: string) {
        return id === message.sandbox ? { confirmed: this.stopped } : super.release(id);
      }
    }
    const provider = new ReopenedSandbox({ dataDir: dir });
    const opened = openCrashFixture(dir, new FakeRuntime(), provider);
    server = opened.server;
    await server.ready;
    const { cp } = server;
    await cp.recoverP1InterruptedWork();
    expect(cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(message.first);
    expect(cp.store.mustAttempt(message.attempt).status).toBe('lost');
    expect(cp.store.v3.mustSandbox(message.sandbox).state).toBe('release_unconfirmed');
    await opened.starts.drain();
    expect(cp.store.mustTask(message.second).state).toBe('queued');
    expect(cp.store.v3.sandboxesForTask(message.second)).toHaveLength(0);
    provider.stopped = true;
    await cp.recoverP1InterruptedWork();
    expect(cp.store.mustTask(message.first)).toMatchObject({ state: 'failed', stopping: 0 });
    expect(cp.store.v3.mustSandbox(message.sandbox).state).toBe('released');
    expect(cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    await opened.starts.drain();
    expect(cp.getSession(message.second).task.state).toBe('review');
    expect(cp.store.listEvidence(message.first)).toHaveLength(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    await server?.release();
    removeTestDir(dir);
  }
}, 180_000);
