import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { KstaffPreview, ONBOARDING_GOAL, requestHash } from '@starmeta-ai/contracts/rd';
import { kstaffClient, kstaffFromEnv } from '../src/kstaff-client';
import { checkKstaff, scopedOmissions } from '../src/kstaff-operator';
import { prepareKstaff } from '../src/kstaff-preview';
import { reportDrafts, reportPeriod, type KstaffBinding } from '../src/kstaff-reports';
import { RateLimited } from '../src/limits';
import { openDatabase } from '../src/db';
import { Store } from '../src/store';
import { recordGrowthActivity } from '../src/p1/growth-support';
import { removeTestDir } from './helpers';
import { issuer, openPair } from './p1-pair';

const env = { KSTAFF_BASE_URL: 'https://reports.example.test', KSTAFF_REPORT_TOKEN: 'test-only' };
const weekly = { projectId: 'p', periodType: 'weekly', period: '2024-12-31' } as const;
const binding = { employeeId: 'emp', projectId: 'p', employeeCode: 'v1', metricIds: { reviewed: 1, accepted: 2, firstPassRate: 3 } };

it('uses Beijing calendar boundaries and counts only scoped, deduplicated root reviews', () => {
  const db = openDatabase(':memory:');
  try {
    const now = new Date('2025-01-06T00:00Z');
    const range = reportPeriod(weekly, now);
    expect(range).toEqual({ start: '2024-12-30', end: '2025-01-05',
      since: '2024-12-29T16:00:00.000Z', until: '2025-01-05T16:00:00.000Z' });
    expect(reportPeriod({ ...weekly, periodType: 'monthly', period: '2024-02-10' }, now).end).toBe('2024-02-29');
    const decide = (id: string, action = 'accept', at = range.since) =>
      db.run("INSERT INTO reviews VALUES (?,?,1,NULL,?,NULL,'none','human',?)", id + action, id, action, at);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'child', 'elsewhere', 'trial', 'other', 'later', 'health', 'card-health']) {
      db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
        created_at,updated_at,parent_task_id,trial) VALUES (?,?,'private','private',?,?,'done',?,'trace','{}',?,?,?,?)`,
      id, id, id === 'other' ? 'peer' : 'emp', id === 'elsewhere' ? 'x' : 'p', id, range.since, range.since,
      id === 'child' ? 'a' : null, Number(id === 'trial'));
      if (id === 'b') decide(id, 'reject', '2024-12-29T15:59:59.999Z');
      decide(id, id === 'c' ? 'partial' : 'accept', id === 'later' ? range.until : range.since);
    }
    db.run("UPDATE tasks SET work_kind='analysis', source_kind='web',goal=? WHERE id='health'", ONBOARDING_GOAL);
    db.run("UPDATE tasks SET work_kind='analysis',source_kind='task_card',source_ref_json=? WHERE id='card-health'",
      JSON.stringify({ cardId: 'trial-onboard' }));
    const reports = reportDrafts(db, 'emp', weekly, range, binding);
    expect(reports[1]?.metrics).toEqual([{ metric_id: 1, data: '5' }, { metric_id: 2, data: '4' }, { metric_id: 3, data: '60.0%' }]);
    expect(reports[2]?.blocked).toBeTruthy();
    expect(JSON.stringify(reports)).not.toContain('private');
    expect(reportDrafts(db, 'emp', { ...weekly, periodType: 'daily' }, range)).toHaveLength(1);
    const clipped = reportDrafts(db, 'emp', weekly, range, { ...binding, startDate: '2025-01-01' });
    expect(clipped[1]?.metrics).toEqual([{ metric_id: 1, data: '0' }, { metric_id: 2, data: '0' }]);
    expect(clipped[1]?.blocked).toBeUndefined();
    expect(clipped[1]?.notice).toContain('只报两项');
  } finally { db.raw.close(); }
});

async function provision({ server, signIn }: ReturnType<typeof openPair>) {
  await server.ready;
  const alice = await signIn('alice'), bob = await signIn('bob');
  const project = await alice.write('POST', '/projects', { requestId: 'kstaff', name: '测试', codeHostKind: 'fake',
    repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'project');
  const projectId = project.json().project.id as string;
  const employee = await alice.write('POST', '/employees', { requestId: 'dev', name: '开发同事', responsibility: '开发',
    skills: ['code'], projectIds: [projectId], templateId: 'fullstack-engineer' }, 'hire');
  const employeeId = employee.json().employee.id as string;
  const query = { ...weekly, projectId };
  const path = '/employees/' + employeeId + '/kstaff';
  return { alice, bob, projectId, employeeId, query, path };
}

it('requires the project owner, rechecks the preview and persists a pending receipt without sending twice', async () => {
  const bindings: KstaffBinding[] = [];
  const requests: string[] = [];
  let landed = false;
  const client = kstaffClient(env, async (url, init) => {
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-only');
    requests.push(String(url));
    if (init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ employee_code: 'v1', period_type: 'weekly', period: '2024-12-30',
        metrics: [{ metric_id: 26, data: '0' }, { metric_id: 27, data: '0' }] });
      return Response.json({ code: 200, data: { record_id: 99, status: 'pending' } });
    }
    return Response.json({ code: 200, data: { status: landed ? 'success' : 'pending' } });
  });
  const pair = openPair(undefined, { kstaff: { client, bindings, wait: async () => {} } });
  const { server, dir } = pair;
  try {
    const { alice, bob, projectId, employeeId, query, path } = await provision(pair);
    const url = path + '?' + new URLSearchParams(query);
    expect((await bob.read(url)).statusCode).toBe(404);
    const preview = async () => {
      const response = await alice.read(url);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain('test-only');
      return KstaffPreview.parse(response.json());
    };
    const unbound = await preview();
    expect(unbound.blocked).toBeTruthy();
    expect(unbound.reports[0]!.sections.map(s => s.content)).toEqual([
      '本期没有新接的主工作项。', '本期没有新增的验证通过记录，也没有收到人工审阅结果。',
    ]);
    const { knowledge, database } = server.cp.store;
    const proposal = knowledge.createMemory({ scope: 'employee', scopeRef: employeeId, state: 'proposed', text: 'private note', sourceKind: 'manual' });
    database.run('UPDATE memories SET origin_project_id=? WHERE id=?', projectId, proposal.id);
    const lesson = knowledge.changeMemory(proposal, 'confirm');
    recordGrowthActivity(database, { employeeId, projectId, kind: 'memory.confirm', taskId: null, memoryId: lesson.id,
      revision: lesson.revision, at: '2024-12-30T04:00:00.000Z' });
    const growth = (await preview()).reports[2]!;
    expect(growth.sections[0]?.content).toContain('确认了 1 条经验');
    expect(JSON.stringify(growth)).not.toContain('private note');
    knowledge.changeMemory(lesson, 'forget');
    expect((await preview()).reports[2]!.sections).toHaveLength(0);
    bindings.push({ projectId, employeeId, employeeCode: 'v1', metricIds: { reviewed: 26, accepted: 27, firstPassRate: 28 } });
    const body = (p: KstaffPreview, action = 'submit') => ({ ...query, action, kind: 'metric', confirmation: p.reports[1]!.confirmation });
    expect((await alice.write('POST', path, body(unbound), 'stale')).statusCode).toBe(409);
    const initial = await preview();
    expect((await bob.write('POST', path, body(initial), 'deny')).statusCode).toBe(404);
    expect((await alice.write('POST', path, { ...body(initial), employeeCode: 'v2' }, 'spoof')).statusCode).toBe(400);
    expect(requests).toHaveLength(0);
    const submitted = await alice.write('POST', path, body(initial), 'submit');
    expect(submitted.statusCode, submitted.body).toBe(200);
    const pending = await preview();
    expect(pending.reports[1]?.receipt).toMatchObject({ status: 'pending', recordId: '99' });
    expect((await alice.write('POST', path, body(pending), 'duplicate')).statusCode).toBe(409);
    landed = true;
    expect((await alice.write('POST', path, body(pending, 'receipt'), 'read')).json().reports[1].receipt.status).toBe('success');
    expect(requests[0]).toBe(env.KSTAFF_BASE_URL + '/api/open/v1/upload/metric');
    expect(requests.slice(1)).toEqual(Array(5).fill(env.KSTAFF_BASE_URL + '/api/open/v1/data/receipt/99'));
    const done = await preview();
    expect((await alice.write('POST', path, body(done), 'same')).statusCode).toBe(409);
    server.cp.store.database.run("UPDATE employee_projects SET status='suspended' WHERE employee_id=?", employeeId);
    expect((await alice.read(url)).statusCode).toBe(404);
  } finally { await server.release(); removeTestDir(dir); }
});

it('fails closed on ambiguous configuration and provider authorization, with no response body leakage', async () => {
  expect(() => kstaffClient({ ...env, KSTAFF_BASE_URL: 'http://reports.example.test' })).toThrow('HTTPS');
  expect(() => kstaffClient({ ...env, STARMATE_MODEL_API_KEY: env.KSTAFF_REPORT_TOKEN })).toThrow('专用上报凭证');
  expect(() => kstaffFromEnv({ ...env, STARMATE_KSTAFF_BINDINGS: JSON.stringify([binding, binding]) })).toThrow('绑定');
  for (const metricIds of [{ reviewed: 1 }, { ...binding.metricIds, accepted: 1 }, { ...binding.metricIds, firstPassRate: -1 }]) {
    expect(() => kstaffFromEnv({ ...env, STARMATE_KSTAFF_BINDINGS: JSON.stringify([{ ...binding, metricIds }]) })).toThrow('绑定');
  }
  const send = vi.fn(async () => Response.json({ code: 401, message: 'sensitive' }));
  const client = kstaffClient(env, send);
  await expect(client.missing('2025-01-01', '2025-01-05')).rejects.toThrow('请核对 KStaff 上报凭证及工号授权。');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(env.KSTAFF_BASE_URL + '/api/open/v1/data/upload-status?startDate=2025-01-01&endDate=2025-01-05', expect.anything());
});
it('sums accepted task trees once, attributes work to the right period, omits unmeasured costs and private fields', () => {
  const db = openDatabase(':memory:');
  try {
    const range = reportPeriod(weekly, new Date('2025-01-07T00:00:00Z'));
    for (const [id, parent, price] of [['root', null, 100], ['child', 'root', 26], ['nested', 'child', 14],
      ['unrelated', 'root', 1000], ['test', 'root', 1000], ['unreviewed', null, 1000]] as const) {
      db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
        created_at,updated_at,parent_task_id,root_task_id,trial,source_kind,trigger_id)
        VALUES (?,?,'sensitive','sensitive',?,?,'done',?,'trace',?,?,?,?,?,?,?,?)`,
      id, id, parent ? 'peer' : 'emp', id === 'unrelated' ? 'x' : 'p', id,
      JSON.stringify({ costUnknown: false, spentModelCostMilli: price }), range.since, range.since, parent, 'root',
      Number(id === 'test'), id === 'root' ? 'im_wps' : 'web', id === 'unreviewed' ? 'auto' : null);
    }
    for (const version of [1, 2]) {
      db.run("INSERT INTO reviews VALUES (?,'root',?,NULL,?,'private comment','none','human',?)",
        'd' + version, version, version === 1 ? 'reject' : 'accept', range.since);
      db.run(`INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,
        range_check,checks_json,replay_cmd,passed,created_at) VALUES (?,'root',?,'p','c','b','[]','pass','[]','cmd',1,?)`,
      'e' + version, version, range.since);
    }
    const reports = reportDrafts(db, 'emp', weekly, range, binding);
    expect(reports[0]?.sections[0]?.content).toContain('2 个主工作项，触发器发起 1 个，来自 WPS 协作 1 个');
    expect(reports[0]?.sections[0]?.content).toContain('2 个协作子任务');
    expect(reports[0]?.sections[1]?.content).toContain('1 个主工作项留下验证通过记录');
    expect(reports[0]?.sections[2]?.content).toContain('140 毫');
    expect(reports[1]?.metrics).toEqual([{ metric_id: 1, data: '1' }, { metric_id: 2, data: '1' }]);
    expect(JSON.stringify(reports)).not.toMatch(/sensitive|private comment|peer/);
    db.run("UPDATE tasks SET budget_json='{}' WHERE id='nested'");
    expect(reportDrafts(db, 'emp', weekly, range)[0]?.notice).toContain('不汇总费用');
    db.run("UPDATE tasks SET source_kind='task_card' WHERE id='root'");
    expect(reportDrafts(db, 'emp', weekly, range)[0]?.sections[0]?.content).not.toContain('WPS');
    db.run("UPDATE tasks SET channel='im_wps' WHERE id='root'");
    db.run("UPDATE tasks SET source_kind='inbound',trigger_id=NULL WHERE id='unreviewed'");
    db.run("INSERT INTO github_comments VALUES ('p','event','unreviewed','disabled')");
    expect(reportDrafts(db, 'emp', weekly, range)[0]?.sections[0]?.content).toContain('来自 WPS 协作 1 个，来自 GitHub 评论 1 个');
  } finally { db.raw.close(); }
});

it('allows only scoped, ended, complete omission records and never prints arbitrary provider fields', () => {
  const now = new Date('2025-02-10T00:00:00Z');
  const dates = { startDate: '2025-01-01', endDate: '2025-01-31' };
  const record = { employee_code: 'v1', data_type: 'work_report', period_type: 'weekly', period_start: '2024-12-30', note: 'private' };
  const data = { total: 3, items: [record, { ...record, employee_code: 'unbound' },
    { employeeCode: 'v1', reportType: 'growth', periodType: 'monthly', periodStart: '2025-01-01' }] };
  const result = scopedOmissions(data, [binding], dates, now);
  expect(result.items).toEqual([
    { binding: 1, kind: 'work-report', periodType: 'weekly', period: '2024-12-30' },
    { binding: 1, kind: 'growth', periodType: 'monthly', period: '2025-01-01' },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/unbound|private|v1/);
  expect(scopedOmissions({ items: [], total: 0 }, [binding], dates, now).message).toContain('仍需核对');
  for (const unsupported of [{ total: 1, items: [] }, [], { total: 1, items: [{ unknown: 1 }] },
    { total: 1, items: [{ ...record, data_type: 'other' }] }, { total: 1, items: [{ ...record, period_start: '2025-02-10' }] },
    { total: 1, items: [{ ...record, period_start: '2024-12-23' }] }, { total: 1, items: [{ ...record, status: 'success' }] },
    { total: 1, items: [{ ...record, status: 'pending' }] }, { total: 1, items: [{ ...record, period_start: '2025-02-03' }] }]) {
    expect(() => scopedOmissions(unsupported, [binding], dates, now)).toThrow();
  }
});

it('checks receipt identity, retries only safe reads and stops immediately when rate limited', async () => {
  const read = vi.fn(async () => Response.json({ code: 500 }));
  const delay = vi.fn(async (_ms: number) => {});
  const client = kstaffClient(env, read, delay);
  const guard = vi.fn();
  await expect(client.receipt('v1', '123', { guard })).rejects.toThrow('回执无法核实');
  expect(read).toHaveBeenCalledTimes(3);
  expect(guard).toHaveBeenCalledTimes(3);
  expect(delay.mock.calls).toEqual([[3000], [3000]]);
  await expect(client.upload({ kind: 'metric', period: '2024-12-30', period_type: 'weekly', employee_code: 'v1',
    metrics: [{ metric_id: 1, data: '1' }] })).rejects.toThrow('回执无法核实');
  expect(read).toHaveBeenCalledTimes(4);
  const mismatch = kstaffClient(env, async () => Response.json({ code: 200, data: { status: 'success', record_id: 124 } }));
  await expect(mismatch.receipt('v1', '123')).rejects.toThrow('回执无法核实');
  const wrongEmployee = kstaffClient(env, async () => Response.json({ code: 200, data: { status: 'success', employee_code: 'v2' } }));
  await expect(wrongEmployee.receipt('v1', '123')).rejects.toThrow('回执无法核实');
  const limited = vi.fn(async () => Response.json({ code: 429 }));
  const rate = kstaffClient(env, limited);
  await expect(rate.receipt('v1', '123')).rejects.toBeInstanceOf(RateLimited);
  await expect(rate.receipt('v1', '123')).rejects.toBeInstanceOf(RateLimited);
  expect(limited).toHaveBeenCalledTimes(1);
});

it('limits each employee independently and never treats failed receipts as successful', async () => {
  const send = vi.fn(async () => Response.json({ code: 200, data: { status: 'failed', error: 'private' } }));
  const client = kstaffClient(env, send);
  for (let i = 0; i < 40; i++) expect(await client.receipt('v1', '1')).toBe('failed');
  await expect(client.receipt('v1', '1')).rejects.toBeInstanceOf(RateLimited);
  expect(await client.receipt('v2', '2')).toBe('failed');
  expect(send).toHaveBeenCalledTimes(41);
});

it('keeps both the employee quota and a provider pause when reopening the control plane database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-kstaff-limit-'));
  const file = join(dir, 'starmate.sqlite');
  const now = Date.parse('2026-01-01T00:00:18Z');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const send = vi.fn(async () => Response.json({ code: 200, data: { status: 'success' } }));
  let db = openDatabase(file);
  try {
    const store = new Store(db);
    const client = kstaffClient(env, send);
    for (let i = 0; i < 40; i++) await client.receipt('v1', '1', { store });
    send.mockResolvedValueOnce(Response.json({ code: 429 }));
    await expect(client.receipt('v2', '2', { store })).rejects.toBeInstanceOf(RateLimited);
    db.raw.close();
    db = openDatabase(file);
    const reopened = { store: new Store(db) };
    const fresh = kstaffClient(env, send);
    clock.mockReturnValue(now + 41_000);
    await expect(fresh.receipt('v2', '2', reopened)).rejects.toBeInstanceOf(RateLimited);
    clock.mockReturnValue(now + 42_000);
    expect(await fresh.receipt('v2', '2', reopened)).toBe('success');
    await expect(fresh.receipt('v1', '1', reopened)).rejects.toBeInstanceOf(RateLimited);
    clock.mockReturnValue(now + 60_000);
    expect(await fresh.receipt('v1', '1', reopened)).toBe('success');
    expect(send).toHaveBeenCalledTimes(43);
  } finally { clock.mockRestore(); db.raw.close(); removeTestDir(dir); }
});

it('checks a writable database read-only, blocks pre-onboarding dates, and reflects stored receipts without network access', async () => {
  const pair = openPair();
  try {
    const { projectId, employeeId } = await provision(pair);
    const bindings = [{ ...binding, projectId, employeeId, startDate: '2025-01-01' }];
    const configured = { ...env, STARMATE_P1_MODE: 'writable', STARMATE_RUNTIME: 'dsh', STARMATE_DATA_DIR: pair.dir,
      STARMATE_KSTAFF_BINDINGS: JSON.stringify(bindings) };
    const options = kstaffFromEnv(configured)!;
    const store = pair.server.cp.store;
    const now = new Date('2025-01-06T00:00:00Z');
    const { items, preview } = prepareKstaff(store, employeeId, { ...weekly, projectId }, options, now);
    expect(preview.dataStart).toBe('2025-01-01');
    expect(preview.start).toBe('2024-12-30');
    const metric = items[1]!;
    store.setSetting(metric.key, { digest: metric.digest, receipt: { at: now.toISOString(), status: 'pending', recordId: '99' } });
    const snapshot = checkKstaff(configured, now);
    expect(snapshot[0]?.periods[1]?.reports[1]).toMatchObject({ kind: 'metric', receipt: 'pending', changed: false });
    expect(snapshot[0]?.periods[2]?.blocked).toContain('早于上岗日期');
    expect(JSON.stringify(snapshot)).not.toContain(env.KSTAFF_REPORT_TOKEN);
    expect(() => checkKstaff({ ...configured, STARMATE_RUNTIME: 'fake' }, now)).toThrow('企业可写');
    expect(() => checkKstaff({ ...configured, KSTAFF_REPORT_TOKEN: '' }, now)).toThrow('KSTAFF_REPORT_TOKEN');
    store.database.run("UPDATE employee_projects SET status='suspended' WHERE employee_id=?", employeeId);
    expect(() => checkKstaff(configured, now)).toThrow('未就绪');
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});

it('protects unknown POST outcomes, enforces cooldown and requires new confirmation after the source changes', async () => {
  const bindings: KstaffBinding[] = [];
  let writes = 0;
  const client = kstaffClient(env, async (_, init) => {
    if (init?.method === 'POST') {
      writes++;
      if (writes === 1) throw new Error('private transport detail');
      return Response.json({ code: 200, data: { status: 'pending', record_id: '9876' } });
    }
    return Response.json({ code: 200, data: { status: 'success' } });
  });
  const options = { bindings, client, wait: async () => {} };
  const pair = openPair(undefined, { kstaff: options });
  const clock = vi.spyOn(Date, 'now');
  try {
    const { alice, path, projectId, employeeId, query } = await provision(pair);
    bindings.push({ ...binding, projectId, employeeId });
    const store = pair.server.cp.store;
    const view = () => prepareKstaff(store, employeeId, query, options).preview.reports[0]!;
    const send = (action: string, key: string, confirmation = view().confirmation) =>
      alice.write('POST', path, { ...query, action, kind: 'work-report', confirmation }, key);
    const failed = await send('submit', 'lost');
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    expect(failed.body).not.toContain('private transport detail');
    expect(view()).toMatchObject({ requiresOverwrite: true, receipt: { recordId: null, status: 'unknown' } });
    expect((await send('submit', 'ordinary')).statusCode).toBe(409);
    expect((await send('replace', 'early')).statusCode).toBe(429);
    expect(writes).toBe(1);
    clock.mockReturnValue(Date.now() + 32_000);
    expect((await send('replace', 'retry')).statusCode).toBe(200);
    const sent = view();
    expect(sent.receipt?.status).toBe('success');
    expect((await send('replace', 'duplicate')).statusCode).toBe(409);
    store.database.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,
      budget_json,created_at,updated_at) VALUES ('new','new','private','private',?,?,'done','test','t','{}',?,?)`,
    employeeId, projectId, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z');
    expect(view()).toMatchObject({ requiresOverwrite: true, changed: true });
    expect((await send('replace', 'stale', sent.confirmation)).statusCode).toBe(409);
    expect((await send('submit', 'changed')).statusCode).toBe(409);
    expect(writes).toBe(2);
    const events = store.database.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'kstaff.%' ORDER BY id");
    expect(events.map(e => e.action)).toEqual(['kstaff.submit', 'kstaff.unknown', 'kstaff.replace', 'kstaff.pending', 'kstaff.success']);
  } finally { clock.mockRestore(); await pair.server.release(); removeTestDir(pair.dir); }
});

it('rechecks authorization for receipt lookups and refuses to drop an existing rate', async () => {
  const bindings: KstaffBinding[] = [];
  const send = vi.fn(async () => Response.json({ code: 200, data: { status: 'pending', record_id: 33 } }));
  const options = { bindings, client: kstaffClient(env, send), wait: async () => { pair.server.cp.store.setSetting('kill_switch', true); } };
  const pair = openPair(undefined, { kstaff: options });
  try {
    const { alice, path, projectId, employeeId, query } = await provision(pair);
    bindings.push({ ...binding, projectId, employeeId });
    const store = pair.server.cp.store;
    const view = () => prepareKstaff(store, employeeId, query, options);
    const pending = await alice.write('POST', path, { ...query, action: 'submit', kind: 'work-report',
      confirmation: view().preview.reports[0]!.confirmation }, 'suspend');
    expect(pending.statusCode).toBeGreaterThanOrEqual(400);
    store.setSetting('kill_switch', false);
    expect(view().preview.reports[0]!.receipt?.status).toBe('pending');
    const metric = view().items[1]!;
    store.setSetting(metric.key, { digest: 'prior', includesRate: true,
      receipt: { status: 'success', recordId: '12', at: '2025-01-06T00:00:00Z' } });
    const updated = view().preview.reports[1]!;
    expect(updated.blocked).toContain('一次通过率');
    expect((await alice.write('POST', path, { ...query, action: 'replace', kind: 'metric',
      confirmation: updated.confirmation }, 'discard')).statusCode).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});

it('keeps the last confirmed report after a rejected correction and times retries from the latest attempt', async () => {
  const bindings: KstaffBinding[] = [];
  let writes = 0;
  const client = kstaffClient(env, async (_, init) => {
    if (init?.method === 'POST') {
      if (++writes === 2) return Response.json({ code: 400 });
      return Response.json({ code: 200, data: { status: 'pending', record_id: writes } });
    }
    return Response.json({ code: 200, data: { status: writes === 1 ? 'success' : 'failed' } });
  });
  const options = { bindings, client, wait: async () => {} };
  const pair = openPair(undefined, { kstaff: options });
  const clock = vi.spyOn(Date, 'now');
  try {
    const { alice, path, projectId, employeeId, query } = await provision(pair);
    const metricIds = { ...binding.metricIds };
    bindings.push({ ...binding, projectId, employeeId, metricIds });
    const report = () => prepareKstaff(pair.server.cp.store, employeeId, query, options).preview.reports[1]!;
    const submit = (action: string, key: string) => alice.write('POST', path,
      { ...query, kind: 'metric', action, confirmation: report().confirmation }, key);
    expect((await submit('submit', 'original')).statusCode).toBe(200);
    for (const attempt of [2, 3]) {
      metricIds.reviewed = 88;
      clock.mockReturnValue(Date.now() + 32_000);
      expect((await submit('replace', 'update' + attempt)).statusCode).toBe(attempt === 2 ? 400 : 200);
      expect(report()).toMatchObject({ changed: true, receipt: { status: 'success', recordId: '1' } });
      expect(report().notice).toContain('更正失败');
      expect((await submit('replace', 'early' + attempt)).statusCode).toBe(429);
      metricIds.reviewed = binding.metricIds.reviewed;
      clock.mockReturnValue(Date.now() + 32_000);
      expect(report().changed).toBe(false);
      expect((await submit('replace', 'duplicate' + attempt)).statusCode).toBe(409);
      expect(writes).toBe(attempt);
    }
  } finally { clock.mockRestore(); await pair.server.release(); removeTestDir(pair.dir); }
});

it('guards a legacy pending report after a project reassignment even when the old assignment was removed', async () => {
  const pair = openPair();
  try {
    const { projectId, employeeId, query } = await provision(pair);
    const store = pair.server.cp.store;
    const options = { bindings: [{ ...binding, projectId, employeeId }], client: kstaffClient(env), wait: async () => {} };
    const legacy = 'kstaff.' + requestHash([options.client.origin, employeeId, projectId, binding.employeeCode,
      query.periodType, '2024-12-30', 'metric']);
    store.setSetting(legacy, { digest: 'before', receipt: { at: '2025-01-06T00:00:00.000Z', recordId: '19', status: 'pending' } });
    store.database.run(`INSERT INTO audit_log(at,action,employee_id,project_id,summary)
      VALUES (?, 'kstaff.pending', ?, ?, 'KStaff weekly 2024-12-30 metric pending')`, new Date().toISOString(), employeeId, projectId);
    expect(prepareKstaff(store, employeeId, query, options).preview.reports[1]!.receipt?.recordId).toBe('19');
    store.database.run('DELETE FROM employee_projects WHERE employee_id=? AND project_id=?', employeeId, projectId);
    options.bindings[0]!.projectId = 'reassigned';
    expect(() => prepareKstaff(store, employeeId, { ...query, projectId: 'reassigned' }, options)).toThrow('其他绑定');
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});
