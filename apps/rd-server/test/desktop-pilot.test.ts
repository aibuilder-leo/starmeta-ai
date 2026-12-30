import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type DesktopCase, type DesktopCheck, type DesktopProof, type DesktopRound, type DesktopRun } from '@starmeta-ai/contracts/rd';
import { DesktopPilot } from '../src/desktop/pilot';
import { digest, routes, studioFile } from '../src/desktop/recipes';
import { quotaWait, recordStream } from '../src/desktop/model';
import { validateProof, verdict, verificationInputs } from '../src/desktop/decision';
import type { DesktopDriver } from '../src/desktop/studio';
import type { DesktopReviewer } from '../src/desktop/reviewer';
import type { AgentRuntime } from '../src/runtime';
import { gitOk } from '../src/git';
import { tempServer, hire, removeTestDir } from './helpers';

// Deterministic control-plane regression only. No fixture enters the operator's evidence store.
const at = new Date().toISOString();
const model = 'unit-test';
const round = (role: DesktopRound['role']): DesktopRound => ({ id: randomUUID(), at, role, model, summary: role });
const reviewer: DesktopReviewer = {
  discover: async () => ({ value: { summary: 'test', routes: Object.values(routes) }, round: round('map') }),
  match: async () => ({ value: { summary: 'test', path: 'D01' }, round: round('match') }),
  probe: async () => ({ value: { summary: 'test', query: '助手', edit: '明天巡检' }, round: round('probe') }),
  judge: async (_goal, checks) => {
    const failed = checks.filter(c => c.outcome === 'fail').map(c => c.id);
    return { value: { summary: 'test', verdict: failed.length ? 'fail' : 'pass', failed }, round: round('judge') };
  },
};

function sample(phase: DesktopProof['phase'], sha: string, ids: DesktopCase[], failed: DesktopCase[], image: string): DesktopProof {
  const id = randomUUID();
  const checks: DesktopCheck[] = ids.map(key => ({ id: key, outcome: failed.includes(key) ? 'fail' : 'pass',
    actual: failed.includes(key) ? '仍在原页' : '符合预期', steps: routes[key].actions.map(action => ({ action, at, image, observed: 'test' })) }));
  return { id, sha, phase, checks, profile: digest(id), client: digest(sha), loaded: digest(sha), response: digest('test'),
    host: 'test', dsh: '0.4.0-rc.1', plugin: 'test', electron: '44', arch: 'arm64', processId: 7, startedAt: at, endedAt: at,
    ...(ids.includes('M01') ? { turn: { model, marker: id, requestId: id, request: digest(id), reply: digest(id), session: digest(id) } } : {}) };
}

async function trial(mode: 'retry' | 'exhaust' | 'flaky' | 'absent' | 'stale' | 'revoke' | 'stop' | 'lost-frame' | 'pass' | 'interrupted' | 'missing-evidence' | 'changed-workspace') {
  const lostEvidence = mode === 'missing-evidence' || mode === 'changed-workspace';
  const interrupted = mode === 'interrupted' || lostEvidence;
  const events: string[] = [];
  const entered: Array<[string, string]> = [];
  let changes = 0;
  let beforeWrite: () => Promise<void> = async () => {};
  const path = 'src/client/example.mjs';
  const runtime: AgentRuntime = {
    id: 'fake',
    async run(ctx) {
      const data = ctx.snapshot.failureEvidence as { desktop: { phase: string } };
      events.push(ctx.nodeType + ':' + data.desktop.phase);
      if (ctx.nodeType === 'understand') return { type: 'plan', plan: {
        goal: ctx.snapshot.goal, context: {}, stages: [{ name: '实现', detail: '修改前端' }],
        acceptance: ['运行测试'], allowedPaths: [path], forbidden: [], delivery: 'diff',
      } };
      await beforeWrite();
      ctx.fence(ctx.epoch);
      mkdirSync(join(ctx.cwd!, 'src/client'), { recursive: true });
      writeFileSync(join(ctx.cwd!, path), 'export default ' + ++changes + ';\n');
      gitOk(ctx.cwd!, ['add', '--', path], ctx.home!);
      gitOk(ctx.cwd!, ['commit', '-m', 'test'], ctx.home!);
      return { type: 'submit_delivery', claimedSha: gitOk(ctx.cwd!, ['rev-parse', 'HEAD'], ctx.home!), changedPaths: [path] };
    },
  };
  const server = tempServer({ runtime });
  const { cp, dir } = server;
  let environment = digest('original');
  try {
    await hire(cp);
    const project = cp.store.mustProject('prj_demo');
    const baseSha = gitOk(project.repo_path, ['rev-parse', project.base_branch], dir);
    const driver: DesktopDriver = {
      config: { projectId: project.id, baseSha, app: '/test', modules: '/test', isolated: true },
      environment: async () => environment,
      async run({ plan, save, sha, phase }) {
        events.push(phase);
        if (phase === 'verify' || phase === 'confirm') entered.push([plan.query, plan.edit]);
        if (interrupted && phase === 'verify' && events.filter(item => item === 'verify').length === 1)
          throw new Error('offline');
        const failed: DesktopCase[] = phase === 'map' || phase === 'reproduce' ? (mode === 'absent' ? [] : ['D01'])
          : (mode === 'flaky' && phase === 'confirm') || (mode === 'retry' && changes === 2) || mode === 'pass' || interrupted ? [] : ['D03'];
        return sample(phase, sha, plan.ids, failed, await save(Buffer.from(phase)));
      },
    };
    const desk = new DesktopPilot(cp.store, driver, {
      ...reviewer,
      probe: async () => ({ value: { summary: 'test', query: changes > 1 ? '巡检' : '助手',
        edit: changes > 1 ? '后天巡检' : '明天巡检' }, round: round('probe') }),
      match: async (goal, map, signal) => {
        if (mode === 'absent' && events.includes('reproduce')) expect(goal).toContain('从筛选后的详情返回');
        return reviewer.match(goal, map, signal);
      },
    }, dir);
    cp.enableDesktop(desk);
    const draft = (await desk.command(project.id, { action: 'discover' })).draft!;
    const revision = draft.revision;
    const image = draft.calibration.checks[0]!.steps[0]!.image;
    await expect(desk.image('another-project', image)).rejects.toMatchObject({ code: 'unauthorized_action' });
    expect((await desk.image(project.id, image)).toString()).toBe('map');
    await desk.command(project.id, { action: 'approve', revision, confirmed: true });
    const request = { goal: '修复界面', requestId: 'desktop-test', projectId: project.id, runnerPref: 'local' as const, desktopMapRevision: revision };
    if (mode === 'stale' || mode === 'revoke') {
      if (mode === 'stale') environment = digest('updated');
      else await desk.command(project.id, { action: 'revoke', revision });
      await expect(cp.createSession(request, 'create-test')).rejects.toMatchObject({ code: 'conflict' });
      expect(cp.store.taskByRequest(request.requestId)).toBeFalsy();
      return;
    }
    if (mode === 'stop') beforeWrite = async () => { await desk.command(project.id, { action: 'revoke', revision }); };
    if (mode === 'lost-frame') beforeWrite = async () => {
      writeFileSync(join(dir, 'desktop', digest(project.id).slice(7), image.slice(7) + '.png'), 'changed');
    };
    const turn = draft.calibration.turn!;
    expect(() => validateProof(draft, { ...sample('verify', baseSha, ['M01'], [], image), turn }, baseSha, 'verify', ['M01'])).toThrow();
    // The process can stop after the desktop record is durable but before verify_done.
    if (lostEvidence) vi.spyOn(cp.store, 'insertEvidence').mockImplementationOnce(() => { throw new Error('interrupted write'); });
    const created = await cp.createSession(request, 'create-test');
    if (mode === 'pass') {
      const duplicate = await cp.createSession(request, 'send-again');
      expect(duplicate.body.task.id).toBe(created.body.task.id);
    }
    if (mode === 'absent') {
      const waiting = cp.getSession(created.body.task.id);
      expect(waiting.task.state).toBe('waiting');
      expect(waiting.task.waitReason).toBe('question');
      await cp.answer(waiting.task.id, { expectedVersion: waiting.task.version,
        answers: [{ questionId: 'q_studio_path', text: '从筛选后的详情返回' }] }, 'supplement');
      expect(cp.getSession(created.body.task.id).desktop!.runs.map(r => r.status)).toEqual(['not_reproduced', 'not_reproduced']);
    }
    if (interrupted) {
      const failed = cp.getSession(created.body.task.id);
      expect(failed.task.state).toBe('failed');
      if (lostEvidence) expect(failed.evidence).toBeFalsy();
      else expect(failed.evidence?.passed).toBe(false);
      const task = cp.store.mustTask(failed.task.id);
      expect(JSON.parse(task.budget_json).verifyFails).toBe(0);
      if (mode === 'changed-workspace') {
        writeFileSync(join(task.workspace_path!, path), 'export default 9;\n');
        await expect(cp.retry(task.id, { expectedVersion: task.version }, 'retry-desktop')).rejects.toMatchObject({ code: 'conflict' });
      } else await cp.retry(task.id, { expectedVersion: task.version }, 'retry-desktop');
    }
    const session = cp.getSession(created.body.task.id);
    return { session, changes, events, entered, history: session.desktop!.runs.map(r => r.status) };
  } finally { await server.release(); removeTestDir(dir); }
}

describe('desktop pilot', () => {
  it('binds before planning, replays a failure in another profile and repairs on the same session', async () => {
    const result = (await trial('retry'))!;
    expect(result.events).toEqual(['map', 'reproduce', 'understand:reproduced', 'execute:reproduced', 'verify', 'confirm', 'execute:rework', 'verify']);
    expect(result.history).toEqual(['reproduced', 'rework', 'pass']);
    // A different proposed query may run. The failing edit must be identical.
    expect(result.entered).toEqual([['助手', '明天巡检'], ['助手', '明天巡检'], ['巡检', '明天巡检']]);
    expect(result.session.desktop!.runs.at(-1)!.inputs).toEqual({ query: '巡检', edit: '明天巡检' });
    expect(result.session.task.state).toBe('review');
    expect(result.session.evidence?.passed).toBe(true);
    expect(result.session.mr).toBeFalsy();
  }, 60_000);
  it('does not rework a first-pass delivery or dispatch a duplicate request', async () => {
    const result = (await trial('pass'))!;
    expect(result.history).toEqual(['reproduced', 'pass']);
    expect(result.changes).toBe(1);
    expect(result.session.task.state).toBe('review');
  }, 40_000);
  it.each(['stop', 'lost-frame'] as const)('stops before signing off when evidence or authority is lost (%s)', async mode => {
    const result = (await trial(mode))!;
    expect(result.changes).toBe(mode === 'stop' ? 0 : 1);
    expect(result.events).not.toContain('verify');
    expect(result.session.task.state).not.toBe('review');
    expect(result.session.evidence?.passed).not.toBe(true);
  }, 40_000);
  it('ties a receipt to the completed provider stream and rejects another model', async () => {
    const text = 'data: {"id":"request-1","model":"test","choices":[{"delta":{"content":"机密"}}]}\n\ndata: [DONE]\n';
    const payload = '{"messages":["private"]}';
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream({ start(c) {
      c.enqueue(bytes.slice(0, 18)); c.enqueue(bytes.slice(18)); c.close();
    } });
    const saved: unknown[] = [];
    const result = recordStream(new Response(stream), payload, 'test', r => saved.push(r));
    expect(await result.text()).toBe(text);
    expect(saved).toEqual([{ at: expect.any(String), model: 'test', requestId: 'request-1', request: digest(payload), response: digest(text) }]);
    await expect(recordStream(new Response(text), payload, 'other', r => saved.push(r)).text()).rejects.toThrow();
    const truncated = text.split('data: [DONE]')[0]!;
    await expect(recordStream(new Response(truncated), payload, 'test', r => saved.push(r)).text()).rejects.toThrow();
    const mixed = truncated + text.replace('request-1', 'request-2');
    await expect(recordStream(new Response(mixed), payload, 'test', r => saved.push(r)).text()).rejects.toThrow();
    expect(saved).toHaveLength(1);
  });
  it('limits provider quota retries to short, pre-stream failures', () => {
    const limited = new Response(null, { status: 429, headers: { 'retry-after': '45' } });
    expect(quotaWait(limited, 0)).toBe(45_000);
    expect(quotaWait(limited, 2)).toBeUndefined();
    expect(quotaWait(new Response(null, { status: 429, headers: { 'retry-after': '120' } }), 0)).toBeUndefined();
    expect(quotaWait(new Response(null, { status: 401 }), 0)).toBeUndefined();
  });
  it('refuses to reverify a changed workspace after an interrupted receipt', async () => {
    const result = (await trial('changed-workspace'))!;
    expect(result.history).toEqual(['reproduced', 'blocked']);
    expect(result.changes).toBe(1);
  }, 40_000);
  it.each(['interrupted', 'missing-evidence'] as const)('recovers %s on the same candidate without charging a correction', async mode => {
    const result = (await trial(mode))!;
    expect(result.history).toEqual(['reproduced', 'blocked', 'pass']);
    expect(result.changes).toBe(1);
    const runs = result.session.desktop!.runs;
    expect(runs[1]!.sha).toBe(runs[2]!.sha);
    expect(result.session.task.state).toBe('review');
  }, 40_000);
  it('stops after two automatic corrections', async () => {
    const result = (await trial('exhaust'))!;
    expect(result.history).toEqual(['reproduced', 'rework', 'rework', 'exhausted']);
    expect(result.changes).toBe(3);
    expect(result.session.task.state).toBe('failed');
  }, 60_000);
  it.each(['absent', 'flaky'] as const)('does not return a non-reproducible issue for development (%s)', async mode => {
    const result = (await trial(mode))!;
    expect(result.changes).toBe(mode === 'absent' ? 0 : 1);
    expect(result.history.at(-1)).toBe(mode === 'absent' ? 'not_reproduced' : 'blocked');
    expect(result.session.task.state).not.toBe('review');
  }, 40_000);
  it.each(['stale', 'revoke'] as const)('rejects an invalid selection before dispatch (%s)', async mode => { await trial(mode); }, 20_000);
  it('retains the prior search term from an older confirmation and stops on an unreadable record', () => {
    const confirm = sample('confirm', 'a'.repeat(40), ['D02'], ['D02'], digest('test'));
    const previous: DesktopRun = { id: randomUUID(), at, sha: confirm.sha, ordinal: 1, revision: digest('map'),
      proofs: [confirm], status: 'rework', reason: 'test', rounds: [] };
    const proposed = { query: '巡检' as const, edit: '继续修改描述' };
    expect(() => verificationInputs([previous], proposed)).toThrow();
    confirm.checks[0]!.steps[1]!.observed = '「仅本地」，搜索「助手」，命中巡检助手';
    expect(verificationInputs([previous], proposed)).toEqual({ query: '助手', edit: proposed.edit });
  });
  it('requires agreement on the same counterexample, process profile and client', () => {
    const proof = sample('verify', 'a'.repeat(40), ['D01', 'D03'], ['D03'], digest('test'));
    const confirm = sample('confirm', proof.sha, ['D03'], ['D03'], digest('test'));
    const reject = { verdict: 'fail', failed: ['D03' as const] };
    expect(() => verdict(proof, { verdict: 'pass', failed: [] }, confirm)).toThrow();
    for (const changed of [{ profile: proof.profile }, { client: digest('new') }, { sha: 'b'.repeat(40) }])
      expect(() => verdict(proof, reject, { ...confirm, ...changed })).toThrow();
  });
  it('does not admit command files, paths outside the pilot or traversal', () => {
    for (const path of ['package.json', 'scripts/build.mjs', 'src/client/../server.mjs', 'src/client/tool.sh', 'tests/setup.mjs'])
      expect(studioFile(path)).toBe(false);
    expect(studioFile('src/client/pages/list.mjs')).toBe(true);
  });
});
