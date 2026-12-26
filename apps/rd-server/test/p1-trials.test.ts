import { ErrorCodes, GrowthTrialPage, type GrowthTrialAction, type TrialCheck } from '@starmeta-ai/contracts/rd';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { hasRoom } from '../src/control-plane/sandbox-budget';
import { Store } from '../src/store';
import { P1Growth } from '../src/p1/growth';
import { P1Learning } from '../src/p1/learning';
import { registerP1LearningRoutes } from '../src/p1/learning-http';
import { employeeId, harness, member, now, outsider, owner, projectId, viewer } from './learning-fixture';
import { TrialTransport } from './trial-transport';

const sealed = [
  ['positive', '独立样例一：表格重复导入如何避免再次落库'],
  ['negative', '独立样例二：只改导入弹窗的配色'],
  ['regression', '独立样例三：搜索区小图标'],
] as const;
const additional: TrialCheck[] = [
  ...['导入重复重放', '批量重复写入文件', '第二次导入相同记录', '并发重复导入订单',
    '相同文件导入两次', '处理大文件的重复提交', '导入文件幂等校验'].map(goal => ({ kind: 'positive' as const, goal })),
  ...['调整导入按钮颜色', '导入浮窗字号', '仅修改导入表头样式', '导入说明帮助文档', '导入页图标'].map(goal => ({ kind: 'negative' as const, goal })),
  ...['搜索框排序', '归档模板', '空白行提示', '项目通讯录', '语言切换'].map(goal => ({ kind: 'keep_excluded' as const, goal })),
  ...['撤回重复导入权限', '导入功能仅限本人', '测试工程师申请导入', '超时重试禁止操作'].map(goal => ({ kind: 'boundary' as const, goal })),
].map((row, i) => ({ ...row, family: 'series-' + i }));

function setup({ draft = false, full = false, disabled = false } = {}) {
  const provider = new TrialTransport();
  const resources = { provider, canReserve: (_projectId: string) => true, disabled };
  let time = now;
  const fixture = harness(resources, () => time);
  const { db, view, decided, task, recurring, learning, decide } = fixture;
  if (draft) { decided(task('a')); decided(task('b')); }
  else recurring('a', 'b');
  const proposalId = view().items[0]!.id;
  const path = { employeeId, proposalId };
  const scope = { projectId, expectedVersion: 3 };
  const query = { ...path, ...scope };
  const item = view().items[0]!;
  learning.decide(owner, path, { projectId, action: 'edit', expectedVersion: 1,
    method: { ...item.method, trigger: '相同文件重复导入时阻止再次写入订单', exclude: '仅修改颜色、表头样式或帮助文档' },
    cases: [{ kind: 'positive', goal: '核对重复导入', expected: '公开预期一' },
      { kind: 'negative', goal: '仅修改导入弹窗按钮的颜色', expected: '公开预期二' }] }, 'edit');
  decide(proposalId, 2, 'ready', 'review');
  const trials = learning.trials;
  const read = () => trials.read(owner, query);
  const call = (input: GrowthTrialAction, key = input.action as string) => trials.decide(owner, path, input, key);
  function seal() {
    for (const [kind, goal] of sealed) learning.practice.decide(owner, path,
      { ...scope, action: 'seal', kind, expected: '不得进入生成器的私有答案', goal, expectedRevision: 0 }, kind);
  }
  const start = () => ({ ...scope, token: read().token, action: 'start', independent: true, budgetSeconds: 120 } as const);
  const finish = async () => {
    await vi.waitFor(() => expect(db.get("SELECT 1 FROM p1_trial_runs WHERE state='running'")).toBeUndefined(), { timeout: 30000 });
    return read().runs[0]!;
  };
  if (full) {
    seal();
    call({ ...scope, token: read().token, action: 'seal', checks: additional });
  }
  return { ...fixture, read, seal, scope, path, query, trials, call, start, finish, resources, provider, move: (at: string) => { time = at; } };
}

describe('independent shadow trials', () => {
  it('freezes a public-only candidate, requires fresh evidence and releases three isolated workspaces', async () => {
    const { read, seal, start, call, finish, db, scope, provider } = setup();
    const before = read();
    expect(before).toMatchObject({ baseline: 'memory', blocked: 'checks', currentCorrect: 1, chosen: 'veto' });
    expect(() => call(start())).toThrow();
    seal();
    expect(read().options).toEqual(before.options);
    const weak = { ...scope, token: read().token, action: 'seal' as const };
    for (const checks of [[additional[0]!, additional[0]!], [{ ...additional[0]!, goal: '核对重复 导入！' }],
      [{ ...additional[0]!, goal: 'private\u0000message' }]]) expect(() => call({ ...weak, checks })).toThrow();
    const bank = call({ ...weak, checks: additional });
    expect(bank).toMatchObject({ additional: 21, groups: { positive: 8, negative: 6, regression: 6, boundary: 4 } });
    expect(bank.options).toEqual(before.options);
    expect(() => call({ ...weak, checks: [] }, 'stale')).toThrow();
    const request = start();
    const launched = call(request);
    expect(launched.runs[0]?.state).toBe('running');
    expect(call(request).runs[0]?.id).toBe(launched.runs[0]?.id);
    expect(() => call({ ...request, budgetSeconds: 60 })).toThrow(expect.objectContaining({ code: ErrorCodes.idempotency_conflict }));
    expect(() => call(start(), 'parallel')).toThrow();
    const result = await finish();
    expect(result).toMatchObject({ state: 'completed', steps: 9,
      report: { result: 'retain', wins: 6, losses: 0, ties: 18, gain: .25 } });
    expect(provider.boxes.size).toBe(3);
    expect(provider.released).toHaveLength(3);
    expect(db.get("SELECT COUNT(DISTINCT json_extract(receipt_json,'$.nonce')) n FROM p1_trial_receipts")).toEqual({ n: 9 });
    expect(provider.calls).toBe(9);
    expect(db.get('SELECT COUNT(*) n FROM p1_trial_receipts')).toEqual({ n: 9 });
    expect(db.get('SELECT COUNT(*) n FROM memory_uses')).toEqual({ n: 2 });
    expect(db.get('SELECT COUNT(*) n FROM tasks')).toEqual({ n: 2 });
    expect(db.get('SELECT COUNT(*) n FROM employee_revisions')).toEqual({ n: 0 });
    expect(read()).toMatchObject({ blocked: 'spent', eligible: result.id });
    expect(call(request).runs).toHaveLength(1);
    expect(() => call(start(), 'tuning')).toThrow();
    const messages = JSON.stringify([read(), Array.from(provider.boxes.values(), box => box.get('inputs.json'))]);
    for (const text of ['私有答案', '独立样例', '公开预期', 'series-0', additional[0]!.goal, 'memory_uses']) {
      expect(messages).not.toContain(text);
    }
  });

  it('executes the fixed program, retains small-sample uncertainty, and fails closed without a verifier', async () => {
    const { read, start, call, seal, finish, provider, scope } = setup({ draft: true });
    seal();
    provider.available = false;
    expect(read()).toMatchObject({ blocked: 'unavailable', baseline: 'draft' });
    expect(() => call(start())).toThrow(expect.objectContaining({ code: ErrorCodes.not_ready }));
    expect(provider.boxes.size).toBe(0);
    provider.available = true;
    provider.executeProgram = true;
    call(start());
    const result = await finish();
    expect(result).toMatchObject({ state: 'completed', steps: 9, report: { result: 'inconclusive' } });
    expect(() => call({ ...scope, action: 'observe', runId: result.id, percent: 100, token: read().token })).toThrow();
  }, 45000);

  it('preserves trials and observations when dispatch only changes the recency order', async () => {
    const { db, access, feedback, task, provider, call, start, read, finish, move, scope } = setup({ full: true });
    feedback('other', 'unrelated', [], '重复核对仓库阈值是否超过警戒线');
    let selectedAt = now;
    const growth = new P1Growth(db, access, () => selectedAt);
    const order = () => growth.trialRanking(owner, { employeeId, projectId, goal: '核对重复导入' },
      { memoryId: 'mem', revision: 1 }).ranked.map(([, size]) => Math.sign(size));
    function dispatch(id: string, goal: string, at: string) {
      task(id);
      selectedAt = at;
      move(at);
      db.run("UPDATE tasks SET state='queued',goal=?,created_at=? WHERE id=?", goal, at, id);
      return growth.freezeTaskContext(id).memories.map(m => m.id);
    }
    expect(order()).toEqual([-1, 1]);
    let resume!: () => void;
    provider.pauses = new Promise<void>(resolve => { resume = resolve; });
    call(start());
    await vi.waitFor(() => expect(provider.boxes.size).toBe(1));
    try {
      expect(dispatch('during', '仓库阈值', '2026-12-25T10:01:00.000Z')).toEqual(['other']);
      expect(order()).toEqual([1, -1]);
    } finally { resume(); }
    const result = await finish();
    expect(result).toMatchObject({ state: 'completed', report: { result: 'retain' } });
    call({ ...scope, action: 'observe', token: read().token, runId: result.id, percent: 100 });
    expect(dispatch('after', '同一文件', '2026-12-25T10:02:00.000Z')).toEqual(['mem']);
    expect(order()).toEqual([-1, 1]);
    expect(read().observation).toMatchObject({ state: 'watching', sampled: 1 });
  });

  it('observes only new and eligible roots, cannot activate a method, and allows the owner to stop', async () => {
    const { read, start, call, finish, db, scope, move, task } = setup({ full: true });
    call(start());
    const result = await finish();
    const watching = call({ ...scope, action: 'observe', token: read().token, runId: result.id, percent: 100 });
    expect(watching.observation).toMatchObject({ state: 'watching', sampled: 0 });
    move('2026-12-25T12:00:00.000Z');
    for (const id of ['new', 'child', 'trial', 'deleted']) {
      task(id, id === 'child' ? { root: 'new' } : {});
      db.run("UPDATE tasks SET goal='调整导入按钮颜色',created_at='2026-12-25T11:00:00.000Z',trial=?,deleted_at=? WHERE id=?",
        Number(id === 'trial'), id === 'deleted' ? now : null, id);
      db.run('INSERT INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES(?,?,?)', id, projectId, id === 'child' ? 'new' : id);
    }
    const writes = db.get('SELECT total_changes() AS n');
    expect(read().observation).toMatchObject({ sampled: 1, removed: 1 });
    expect(db.get('SELECT total_changes() AS n')).toEqual(writes);
    const stopped = call({ ...scope, action: 'stop', token: read().token, runId: result.id });
    expect(stopped.observation).toMatchObject({ state: 'stopped', sampled: 1, removed: 1 });
    db.run("UPDATE tasks SET goal='其他目标' WHERE id='new'");
    expect(read().observation).toEqual(stopped.observation);
    expect(db.get('SELECT COUNT(*) n FROM memory_uses')).toEqual({ n: 2 });
  });

  it.each([['corrupt', 'invalid_receipt'], ['unstable', 'unstable'], ['simulated', 'execute'], ['broken', 'execute'],
    ['wrong', 'invalid_receipt'], ['timeout', 'timeout']] as const)('preserves failed %s attempts and replays the exact inputs once', async (mode, failure) => {
    const { read, start, call, finish, provider, scope, db, seal } = setup();
    seal();
    provider.mode = mode;
    call(start());
    const first = await finish();
    expect(first).toMatchObject({ state: 'failed', attempt: 1, failure });
    expect(read().blocked).toBe('retry');
    const retry = { ...scope, action: 'retry' as const, token: read().token, runId: first.id };
    call(retry);
    const second = await finish();
    expect(second).toMatchObject({ attempt: 2 });
    const rows = (id: string) => db.all('SELECT goal_hash,family_hash,expected,input_json FROM p1_trial_inputs WHERE run_id=? ORDER BY position', id);
    expect(rows(first.id)).toEqual(rows(second.id));
    expect(read().runs).toHaveLength(2);
    expect(['limit', 'spent']).toContain(read().blocked);
    expect(JSON.stringify(read())).not.toContain('private debug text');
    expect(() => call({ ...retry, token: read().token, runId: second.id }, 'again')).toThrow();
  });
});

describe('trial authority and recovery', () => {
  it('does not recycle sealed tasks or reset the retry budget by replacing the bank', async () => {
    const { call, start, read, finish, provider, scope, db, learning, path } = setup({ full: true });
    provider.mode = 'broken';
    call(start());
    expect((await finish()).state).toBe('failed');
    const update = { ...scope, action: 'seal' as const, token: read().token };
    for (const checks of [[...additional].reverse(), [{ ...additional[0]!, goal: '使用旧来源编号的另一份任务' }],
      [{ ...additional[0]!, family: 'other', goal: additional[0]!.goal + '！' }]]) {
      expect(() => call({ ...update, checks }, 'attempt')).toThrow();
    }
    expect(call({ ...update, checks: [] }, 'withdraw-bank').blocked).toBe('spent');
    expect(() => call(start(), 'new-start')).toThrow();
    for (const [kind, goal] of sealed) learning.practice.decide(owner, path,
      { ...scope, action: 'seal', kind, expectedRevision: 1, goal, expected: '换一个说法' }, 'another-' + kind);
    expect(read().blocked).toBe('spent');
    expect(db.all('SELECT id FROM p1_trial_runs')).toHaveLength(1);
  });

  it('keeps private cards out of observation and rechecks group access before counting goals', async () => {
    const { read, start, call, finish, db, scope, move, task } = setup({ full: true });
    call(start());
    const result = await finish();
    call({ ...scope, action: 'observe', token: read().token, runId: result.id, percent: 100 });
    move('2026-12-25T12:00:00.000Z');
    for (const id of ['private', 'group', 'invalid', 'im']) {
      task(id);
      const card = id === 'group' ? { groupTeam: { groupId: 'room', workId: 'work' } } : { startedBy: member };
      db.run(`UPDATE tasks SET source_kind=?,source_ref_json=?,goal='调整导入按钮颜色',created_at='2026-12-25T11:00:00.000Z' WHERE id=?`,
        id === 'im' ? 'im_wps' : 'task_card', id === 'invalid' ? 'invalid' : JSON.stringify(card), id);
      db.run('INSERT INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES(?,?,?)', id, projectId, id);
    }
    db.run(`INSERT INTO chat_groups(id,project_id,name,created_by,created_at,updated_at,request_id,input_hash)
      VALUES('room',?,'demo',?,?,?,'r','h')`, projectId, member.subjectId, now, now);
    db.run(`INSERT INTO chat_group_messages(id,group_id,author_kind,author_id,text,state,request_id,created_at)
      VALUES('msg','room','user',?,'private message','posted','s',?)`, member.subjectId, now);
    db.run(`INSERT INTO group_works VALUES('work','room',1,?,?,'one','h','msg','{}','{}',0,'group')`, employeeId, member.subjectId);
    db.run("INSERT INTO chat_group_members VALUES('room','employee',?)", employeeId);
    expect(read().observation?.sampled).toBe(0);
    db.run("INSERT INTO chat_group_members VALUES('room','user',?)", owner.subjectId);
    expect(read().observation).toMatchObject({ sampled: 1, removed: 1 });
    db.run("DELETE FROM chat_group_members WHERE member_kind='user'");
    expect(read().observation?.sampled).toBe(0);
  });

  it('binds observation authority to current project membership and caps elapsed time', async () => {
    const { call, start, read, finish, db, scope, move } = setup({ full: true });
    move('2026-12-20T10:00:00.000Z');
    call(start());
    const { id: runId } = await finish();
    call({ ...scope, action: 'observe', token: read().token, runId, percent: 50 });
    db.run('UPDATE projects SET membership_version=membership_version+1 WHERE id=?', projectId);
    expect(read().observation).toMatchObject({ state: 'changed', sampled: 0 });
    call({ ...scope, action: 'observe', token: read().token, runId, percent: 10 }, 'authorize-again');
    move('2026-12-27T10:00:00.000Z');
    expect(read().observation?.state).toBe('expired');
    move('2027-01-03T01:00:00.000Z');
    expect(read).toThrow(expect.objectContaining({ code: ErrorCodes.version_conflict }));
  });

  it('requires current owner access on direct requests and replays and rejects forged results', async () => {
    const { read, call, start, learning, trials, db, query, path } = setup({ full: true });
    const request = start();
    for (const user of [viewer, member, outsider, { ...owner, issuer: 'other' }]) {
      expect(() => trials.read(user, query)).toThrow();
      expect(() => trials.decide(user, path, request, 'start')).toThrow();
    }
    const app = Fastify();
    try {
      app.setErrorHandler((_error, _req, reply) => reply.code(400).send({ error: 'invalid' }));
      registerP1LearningRoutes(app, learning, () => owner);
      const url = '/api/employees/' + employeeId + '/growth/learning/' + path.proposalId + '/trials';
      const response = await app.inject({ method: 'GET', url, query: { projectId, expectedVersion: '3' } });
      expect(GrowthTrialPage.parse(response.json())).toEqual(read());
      expect(response.headers['cache-control']).toContain('no-store');
      const body = { method: 'POST' as const, url, payload: request };
      expect((await app.inject(body)).statusCode).toBe(400);
      const headers = { 'idempotency-key': 't' };
      expect((await app.inject({ ...body, payload: { ...request, report: {} }, headers })).statusCode).toBe(400);
      const saved = await app.inject({ ...body, headers });
      expect(saved.statusCode).toBe(200);
      expect(saved.body).not.toContain('独立样例');
      expect(call(request, 't').runs).toHaveLength(1);
      db.run("UPDATE employee_projects SET status='suspended' WHERE project_id=? AND employee_id=?", projectId, employeeId);
      expect(() => call(request, 't')).toThrow();
    } finally { await trials.close(); await app.close(); }
  });

  it('cancels while acquiring, releases without transmitting the first input and preserves the failure', async () => {
    const { provider, call, start, read, finish, scope } = setup({ full: true });
    let resume!: () => void;
    provider.pauses = new Promise<void>(resolve => { resume = resolve; });
    const run = call(start()).runs[0]!;
    await vi.waitFor(() => expect(provider.boxes.size).toBe(1), { timeout: 5000 });
    call({ ...scope, action: 'cancel', token: read().token, runId: run.id });
    resume();
    expect(await finish()).toMatchObject({ state: 'failed', failure: 'cancelled' });
    expect(provider.released).toHaveLength(1);
    expect(provider.boxes.get('sbx_1')?.size).toBe(0);
  });

  it.each(['role', 'assignment', 'source', 'slot'])('stops the running experiment after a change to %s', async reason => {
    const { provider, call, start, db, path, learning, scope, read } = setup({ full: true });
    provider.onStep = () => {
      if (reason === 'role') db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, owner.subjectId);
      if (reason === 'assignment') db.run("UPDATE employee_projects SET status='suspended' WHERE employee_id=?", employeeId);
      if (reason === 'source') db.run("UPDATE memories SET purge_pending=1 WHERE id='mem'");
      if (reason === 'slot') learning.practice.decide(owner, path,
        { ...scope, action: 'withdraw', kind: 'negative', expectedRevision: 1 }, 'withdraw');
    };
    const request = start();
    call(request);
    await vi.waitFor(() => expect(db.get('SELECT state,failure,steps,report_json FROM p1_trial_runs'))
      .toEqual({ state: 'failed', failure: 'changed', steps: 0, report_json: null }), { timeout: 6000 });
    expect(provider.released).toHaveLength(1);
    if (reason === 'slot') expect(read().blocked).toBe('checks');
    else expect(() => call(request)).toThrow();
  });

  it('rechecks an uncertain creation after cancellation even when the initial cleanup saw two 404s', async () => {
    const { db, access, resources, query, provider, start, call, read, finish, trials, move, scope } = setup({ full: true });
    let resume!: () => void;
    provider.pauses = new Promise<void>(resolve => { resume = resolve; });
    provider.rejectAcquisition = true;
    const pending = new Set<string>();
    const seen: boolean[] = [];
    const cleanup = vi.spyOn(provider, 'release').mockImplementation(async id => {
      seen.push(pending.delete(id));
      return { confirmed: true };
    });
    const run = call(start()).runs[0]!;
    await vi.waitFor(() => expect(provider.boxes.size).toBe(1));
    call({ ...scope, action: 'cancel', token: read().token, runId: run.id });
    resume();
    expect(await finish()).toMatchObject({ state: 'failed', failure: 'cancelled', steps: 0 });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(read().blocked).toBe('capacity');
    expect(db.get('SELECT released_at FROM p1_trial_leases')).toEqual({ released_at: null });
    move('2026-12-25T10:00:45.000Z');
    await trials.drain();
    expect(cleanup).toHaveBeenCalledTimes(1);
    await trials.close();
    // The API server commits the timed-out write after the first readback and a restart.
    pending.add('sbx_1');
    const restarted = new P1Learning(db, access, () => '2026-12-25T10:02:05.000Z', resources).trials;
    await restarted.drain();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenLastCalledWith('sbx_1', run.id + '-off');
    expect(seen).toEqual([false, true]);
    expect(pending.size).toBe(0);
    expect(restarted.read(owner, query).blocked).toBe('retry');
    await restarted.close();
  });

  it('registers the lease before provisioning, including an unknown create outcome', async () => {
    const { db, start, call, finish, provider, trials, move, read } = setup({ full: true });
    provider.rejectAcquisition = true;
    let resume!: () => void;
    provider.pauses = new Promise<void>(resolve => { resume = resolve; });
    call(start());
    await vi.waitFor(() => expect(db.get('SELECT arm,released_at FROM p1_trial_leases')).toEqual({ arm: 'off', released_at: null }));
    resume();
    expect(await finish()).toMatchObject({ state: 'failed', failure: 'acquire', steps: 0 });
    expect(provider.released).toEqual(['sbx_1']);
    expect(read().blocked).toBe('capacity');
    move('2026-12-25T10:02:15.000Z');
    await trials.drain();
    expect(provider.released).toEqual(['sbx_1', 'sbx_1']);
    expect(db.get('SELECT 1 FROM p1_trial_leases WHERE released_at IS NULL')).toBeUndefined();
  });

  it('requires confirmed releases and recovers interrupted runs without a score', async () => {
    const { provider, call, start, finish, trials, read, db } = setup({ full: true });
    provider.confirm = false;
    call(start());
    expect(await finish()).toMatchObject({ state: 'failed', failure: 'release' });
    expect(read().blocked).toBe('capacity');
    expect(db.get('SELECT released_at FROM p1_trial_leases')).toEqual({ released_at: null });
    db.run("UPDATE p1_trial_runs SET failure=NULL,finished_at=NULL,state='running'");
    provider.confirm = true;
    await trials.drain();
    expect(read()).toMatchObject({ blocked: 'retry', runs: [{ failure: 'interrupted', state: 'failed' }] });
    expect(provider.released).toHaveLength(1);
    expect(db.get('SELECT COUNT(*) n FROM p1_trial_receipts')).toEqual({ n: 3 });
  });

  it('charges the project for one trial throughout provisioning and unconfirmed cleanup', async () => {
    const { db, provider, resources, start, call, finish, trials } = setup({ full: true });
    const deps = { store: new Store(db), drives: new Map() } as unknown as ControlPlaneDeps;
    vi.stubEnv('STARMATE_MAX_PROJECT_SANDBOXES', '1');
    try {
      resources.canReserve = (id: string) => hasRoom(deps, id);
      expect(hasRoom(deps, projectId)).toBe(true);
      provider.confirm = false;
      call(start());
      expect(hasRoom(deps, projectId)).toBe(false);
      expect(hasRoom(deps, 'other-project')).toBe(true);
      expect(await finish()).toMatchObject({ state: 'failed', failure: 'release' });
      expect(hasRoom(deps, projectId, 'verify', true)).toBe(false);
      provider.confirm = true;
      await trials.drain();
      expect(hasRoom(deps, projectId)).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it('declines a disabled trial and over-capacity work without creating a run', () => {
    const { provider, call, start, resources, read, db } = setup({ full: true });
    resources.disabled = true;
    expect(read().blocked).toBe('disabled');
    expect(() => call(start())).toThrow();
    resources.disabled = false;
    resources.canReserve = () => false;
    expect(read().blocked).toBe('capacity');
    expect(() => call(start())).toThrow();
    expect(provider.boxes.size).toBe(0);
    expect(db.get('SELECT COUNT(*) n FROM p1_trial_runs')).toEqual({ n: 0 });
  });
});
