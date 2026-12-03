import { pathToFileURL } from 'node:url';
import { createAuthService } from '../../src/auth';
import { openServer } from '../../src/boot';
import { createWritableP1 } from '../../src/p1/writable';
import type { P1StartRequests } from '../../src/p1/start-requests';
import { FakeSandboxProvider } from '../../src/providers/fake-sandbox';
import { FakeRuntime, type AttemptContext, type RuntimeResult } from '../../src/runtime';
import { acknowledgeCloud, hire } from '../helpers';

const issuer = 'https://id.example.test';
export function openCrashFixture(dir: string, runtime: FakeRuntime, sandboxProvider: FakeSandboxProvider) {
  const origin = 'https://rd.example.test';
  let starts!: P1StartRequests;
  const writable = createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin), existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({ repository, publicOrigin: origin,
      challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 4) } }, csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 3) } },
      oidc: { async authorize() { throw Error('unused'); }, async exchange() { throw Error('unused'); } } }),
  });
  const server = openServer(dir, { runtime, sandboxProvider, p1: { ...writable, http(db, cp) {
    const options = writable.http(db, cp);
    starts = options.start!;
    return options;
  } } });
  return { server, starts };
}

async function runWorker(dir: string) {
  let parked!: (ctx: AttemptContext) => void;
  const entered = new Promise<AttemptContext>(resolve => { parked = resolve; });
  class HoldingRuntime extends FakeRuntime {
    override async run(ctx: AttemptContext): Promise<RuntimeResult> {
      if (ctx.nodeType !== 'execute') return super.run(ctx);
      parked(ctx);
      // The parent kills this process while its control-plane drive still owns this attempt.
      return new Promise<RuntimeResult>(() => {});
    }
  }
  const { server, starts } = openCrashFixture(dir, new HoldingRuntime(), new FakeSandboxProvider({ dataDir: dir }));
  await server.ready;
  acknowledgeCloud(server);
  const employee = await hire(server.cp);
  const callerId = server.cp.store.database.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', issuer, 'owner')!.id;
  const start = (key: string) => starts.start({ kind: 'user', subjectId: callerId, issuer, traceId: key },
    { goal: key, requestId: key, employeeId: employee.id, projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, key);
  const first = await start('first company write');
  void starts.drain().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
  const context = await entered;
  const second = await start('second company write');
  if (context.taskId !== first.task.id || server.cp.store.mustProject('prj_demo').write_lock_holder_task_id !== first.task.id ||
      !context.sandbox || server.cp.store.v3.mustSandbox(context.sandbox.sandboxId).state !== 'ready' ||
      server.cp.store.mustAttempt(context.attemptId).task_id !== first.task.id) throw Error('missing durable execution, sandbox or lock');
  process.on('message', () => {});
  process.send!({ first: first.task.id, second: second.task.id, attempt: context.attemptId, sandbox: context.sandbox.sandboxId });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runWorker(process.argv[2]!);
}
