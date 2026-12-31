import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KstaffPreview, KstaffSchedule, KstaffScheduleInfo, type CallerContext } from '@starmeta-ai/contracts/rd';
import { kstaffClient, type KstaffOptions } from '../src/kstaff-client';
import { KstaffReporting, nextReportAt, readKstaffSchedule } from '../src/kstaff-schedule';
import { prepareKstaff } from '../src/kstaff-preview';
import { openDatabase } from '../src/db';
import { Store } from '../src/store';
import { migrateProjectAccess } from '../src/p1/project-access';
import { issuer, openPair } from './p1-pair';
import { removeTestDir } from './helpers';

const product = { employeeCode: 'star', metricIds: { reviewed: 1, accepted: 2, firstPassRate: 3 } };
const owner: CallerContext = { kind: 'user', issuer, subjectId: 'alice', traceId: 'configure' };
const disabled = { daily: null, weekly: null, monthly: null };
const daily = { ...disabled, daily: '00:10' };
const before = new Date('2023-12-31T15:59:00Z');
const slot = new Date('2023-12-31T16:10:00Z'); // Monday, 1 January in Beijing.
const query = { periodType: 'daily', period: '2023-12-31' } as const;
const queued = () => Response.json({ code: 200, data: { record_id: 11, status: 'pending' } });
const success = () => Response.json({ code: 200, data: { status: 'success' } });

function reportingStore(path = ':memory:') {
  const db = openDatabase(path);
  migrateProjectAccess(db);
  return new Store(db);
}

function options(send: Parameters<typeof kstaffClient>[1]): KstaffOptions {
  return { product, client: kstaffClient({ KSTAFF_BASE_URL: 'https://reports.example.test', KSTAFF_REPORT_TOKEN: 'test-only' }, send),
    wait: async () => {} };
}

afterEach(() => { vi.useRealTimers(); });

it('schedules the next Beijing boundary strictly after authorization, including leap day and year rollover', () => {
  for (const type of ['daily', 'weekly', 'monthly'] as const) expect(nextReportAt(type, '00:10', before)).toBe(slot.toISOString());
  expect(nextReportAt('daily', '00:10', slot)).toBe('2024-01-01T16:10:00.000Z');
  expect(nextReportAt('weekly', '00:10', slot)).toBe('2024-01-07T16:10:00.000Z');
  expect(nextReportAt('monthly', '09:30', new Date('2024-02-29T15:55Z'))).toBe('2024-03-01T01:30:00.000Z');
});

it('uses the real admin route and scheduler once per due report, even when all cycles coincide', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: before });
  const writes: string[] = [];
  const sentSections = new Map<string, unknown>();
  const config = options(async (url, init) => {
    if (init?.method !== 'POST') return success();
    const body = JSON.parse(String(init.body));
    if (body.sections) sentSections.set(body.period_type, body.sections);
    writes.push([body.employee_code, body.period_type, body.period, String(url).split('/').at(-1)].join('/'));
    return queued();
  });
  const pair = openPair(undefined, { kstaff: config });
  try {
    await pair.server.ready;
    const alice = await pair.signIn('alice'), bob = await pair.signIn('bob');
    const path = '/settings/kstaff';
    const preview = async () => KstaffPreview.parse((await alice.read(path + '?' + new URLSearchParams(query))).json());
    const endpoint = path + '/schedule';
    const settings = async () => KstaffScheduleInfo.parse((await alice.read(endpoint)).json());
    expect((await bob.read(endpoint)).statusCode).toBe(403);
    const initial = (await settings()).schedule!;
    expect(initial.times).toEqual(disabled);
    const payload = { times: { daily: '00:10', weekly: '00:10', monthly: '00:10' }, expectedVersion: initial.version };
    expect((await bob.write('PUT', endpoint, payload, 'forbidden')).statusCode).toBe(403);
    expect((await alice.write('PUT', endpoint, { ...payload, employeeId: 'subagent' }, 'override')).statusCode).toBe(400);
    const saved = await alice.write('PUT', endpoint, payload, 'enable');
    expect(saved.statusCode, saved.body).toBe(200);
    const plan = KstaffSchedule.parse(saved.json());
    expect(plan.next.weekly).toBe(slot.toISOString());
    expect((await alice.write('PUT', endpoint, payload, 'stale')).statusCode).toBe(409);
    const at = '2023-12-31T10:00:00.000Z';
    const db = pair.server.cp.store.database;
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at) VALUES ('delivery','task','private','private','emp','p','done','isolated','trace','{}',?,?)`, at, at);
    db.run("INSERT INTO reviews VALUES ('r','delivery',1,NULL,'accept',NULL,'none','human',?)", at);
    await pair.server.scheduler.tick(before);
    expect(writes).toEqual([]);
    for (let i = 0; i < 8; i++) {
      vi.setSystemTime(slot.getTime() + i * 15_000);
      await pair.server.scheduler.tick(new Date());
    }
    expect(writes).toEqual([
      'star/daily/2023-12-31/work-report', 'star/weekly/2023-12-25/work-report', 'star/weekly/2023-12-25/metric',
      'star/monthly/2023-12-01/work-report', 'star/monthly/2023-12-01/metric',
    ]);
    for (const periodType of ['daily', 'weekly'] as const) {
      const url = path + '?' + new URLSearchParams({ ...query, periodType });
      const report = KstaffPreview.parse((await alice.read(url)).json()).reports[0]!;
      expect(report.sections[0]).toMatchObject({ title: '任务承接与验收', content: expect.stringContaining('1 项通过人工验收') });
      expect(report.sections[1]?.title).toBe('方案设计与开发');
      expect(sentSections.get(periodType)).toEqual(report.sections);
      expect(report.changed).toBe(false);
      expect(report.receipt?.status).toBe('success');
    }
    expect(sentSections.get('monthly')).toMatchObject([{ title: '任务与协作' }, { title: '验证与验收' }]);
    const done = await preview();
    expect((await settings()).schedule!.last.monthly).toMatchObject({ status: 'success', message: expect.stringContaining('跳过成长记录') });
    expect(done.reports[0]?.receipt?.status).toBe('success');
    expect((await alice.write('POST', path, { ...query, kind: 'work-report', action: 'submit',
      confirmation: done.reports[0]!.confirmation }, 'manual')).statusCode).toBe(409);
    pair.server.cp.store.setSetting('kill_switch', true);
    expect((await alice.read(path + '?' + new URLSearchParams(query))).statusCode).not.toBe(200);
    expect(await settings()).toMatchObject({ stopped: true, schedule: { times: payload.times } });
    expect((await alice.write('PUT', endpoint, { expectedVersion: plan.version, times: daily }, 'active')).statusCode).not.toBe(200);
    expect((await alice.write('PUT', endpoint, { expectedVersion: plan.version, times: disabled }, 'off')).statusCode).toBe(200);
    pair.server.cp.store.setSetting('kill_switch', false);
    await pair.server.scheduler.tick(new Date('2024-02-01T02:00:00Z'));
    expect(writes).toHaveLength(5);
    expect(pair.server.cp.store.database.get("SELECT actor_kind,project_id,employee_id FROM audit_log WHERE action='kstaff.submit'"))
      .toMatchObject({ actor_kind: 'service', project_id: null, employee_id: null });
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});

it('retains the schedule on restart and never replaces a changed manual report or an uncertain upload', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: slot });
  const store = reportingStore();
  const send = vi.fn(async () => { throw new Error('connection lost'); });
  const config = options(send);
  const reopen = () => new KstaffReporting(store, config, () => true);
  try {
    const original = reopen();
    original.save({ times: daily, expectedVersion: original.view().version }, owner, before);
    store.setSetting('kill_switch', true);
    await original.tick(slot);
    expect(send).not.toHaveBeenCalled();
    store.setSetting('kill_switch', false);
    await reopen().tick(slot);
    const journal = prepareKstaff(store, query, config, slot).items[0]!;
    expect(journal.view.receipt?.status).toBe('unknown');
    expect(reopen().view().last.daily?.status).toBe('attention');
    const plan = reopen();
    plan.save({ times: disabled, expectedVersion: plan.view().version }, owner, before);
    plan.save({ times: daily, expectedVersion: plan.view().version }, owner, before);
    await plan.tick(slot);
    store.setSetting(journal.key, { scope: 'starmate', digest: 'other', receipt: { status: 'success', recordId: '25', at: slot.toISOString() } });
    const next = reopen();
    next.save({ times: disabled, expectedVersion: next.view().version }, owner, before);
    next.save({ times: daily, expectedVersion: next.view().version }, owner, before);
    await next.tick(slot);
    expect(send).toHaveBeenCalledTimes(1);
    expect(next.view().last.daily?.status).toBe('attention');
    expect(new KstaffReporting(store, { ...config, product: { ...product, employeeCode: 'other' } }, () => true).view().times).toEqual(disabled);
  } finally { store.close(); }
});

it('pauses on permission loss before the next run and on provider denial, without sending an expired week', async () => {
  const store = reportingStore();
  const send = vi.fn(async () => Response.json({ code: 403, message: 'private' }));
  let admin = true;
  const reports = new KstaffReporting(store, options(send), () => admin);
  try {
    const enable = () => reports.save({ times: { ...disabled, weekly: '00:10' }, expectedVersion: reports.view().version }, owner, before);
    enable();
    admin = false;
    await reports.tick(before);
    admin = true;
    await reports.tick(slot);
    expect(reports.view().paused).toContain('授权');
    expect(send).not.toHaveBeenCalled();
    enable();
    await reports.tick(new Date('2024-01-02T00:10Z'));
    expect(reports.view().last.weekly?.message).toContain('手动补报');
    expect(send).not.toHaveBeenCalled();
    await reports.tick(new Date('2024-01-07T16:10Z'));
    expect(reports.view().paused).toContain('授权');
    expect(reports.view().last.weekly).toMatchObject({ status: 'attention', period: '2024-01-01', message: expect.stringContaining('拒绝') });
    expect(JSON.stringify(reports.view())).not.toContain('private');
    await reports.tick(new Date('2024-01-14T16:10Z'));
    expect(send).toHaveBeenCalledTimes(1);
  } finally { store.close(); }
});

it('requires fresh consent after switching identities and switching back, but preflight never changes authorization', async () => {
  const store = reportingStore();
  const send = vi.fn(async () => queued());
  const config = options(send);
  const changed = { ...config, product: { ...product, employeeCode: 'other' } };
  const open = (settings = config) => new KstaffReporting(store, settings, () => true);
  try {
    const reports = open();
    const initial = reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    expect(readKstaffSchedule(store, changed, () => true).times).toEqual(disabled);
    expect(reports.view()).toEqual(initial);
    expect(open(changed).view().times).toEqual(disabled);
    const restored = open();
    await restored.tick(slot);
    expect(send).not.toHaveBeenCalled();
    expect(restored.view().paused).toContain('重新保存');
    expect(() => restored.save({ times: daily, expectedVersion: initial.version }, owner)).toThrow('已变化');
  } finally { store.close(); }
});

it('reports the newest due day after a long outage and flags older missed days for manual review', async () => {
  const now = new Date('2024-01-01T16:11:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now });
  const store = reportingStore();
  const writes: string[] = [];
  const reports = new KstaffReporting(store, options(async (_, init) => {
    if (init?.method !== 'POST') return success();
    writes.push(JSON.parse(String(init.body)).period);
    return queued();
  }), () => true);
  try {
    reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    await reports.tick(now);
    await reports.tick(now);
    expect(writes).toEqual(['2024-01-01']);
    expect(reports.view().last.daily).toMatchObject({ status: 'attention', message: expect.stringContaining('手动补报') });
    expect(reports.view().next.daily).toBe('2024-01-02T16:10:00.000Z');
  } finally { store.close(); }
});

it('resumes only the receipt after a 429 and a database restart, with no duplicate upload', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: slot });
  const dir = mkdtempSync(join(tmpdir(), 'kstaff-receipt-'));
  const file = join(dir, 'starmate.sqlite');
  let store = reportingStore(file);
  const calls: string[] = [];
  const config = options(async (url, init) => {
    calls.push(init!.method + ' ' + String(url).split('/').at(-1));
    if (init?.method === 'POST') return queued();
    return calls.length === 2 ? Response.json({ code: 429 }) : success();
  });
  try {
    const reports = new KstaffReporting(store, config, () => true);
    reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    await reports.tick(slot);
    await reports.stop();
    store.close();
    store = new Store(openDatabase(file));
    const restarted = new KstaffReporting(store, config, () => true);
    vi.setSystemTime(slot.getTime() + 15_000);
    await restarted.tick(new Date());
    expect(calls).toEqual(['POST work-report', 'GET 11']);
    vi.setSystemTime(slot.getTime() + 60_000);
    await restarted.tick(new Date());
    expect(calls).toEqual(['POST work-report', 'GET 11', 'GET 11']);
    expect(restarted.view().last.daily?.status).toBe('success');
  } finally { if (store.database.raw.isOpen) store.close(); removeTestDir(dir); }
});

it('stops polling pending reports at four checks and leaves the outcome for an administrator', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: slot });
  const store = reportingStore();
  const send = vi.fn(async () => queued());
  const reports = new KstaffReporting(store, options(send), () => true);
  try {
    reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    await reports.tick(slot);
    await reports.tick(new Date(slot.getTime() + 15_000));
    expect(send).toHaveBeenCalledTimes(5);
    expect(reports.view().last.daily?.status).toBe('attention');
  } finally { store.close(); }
});

it.each(['upload', 'receipt'])('pauses the shared schedule only on a provider denial during manual %s', async phase => {
  vi.useFakeTimers({ toFake: ['Date'], now: before });
  const send = vi.fn(async () => new Response('', { status: 403 }));
  if (phase === 'receipt') send.mockResolvedValueOnce(queued());
  const pair = openPair(undefined, { kstaff: options(send) });
  try {
    await pair.server.ready;
    const alice = await pair.signIn('alice'), bob = await pair.signIn('bob');
    const path = '/settings/kstaff', endpoint = path + '/schedule';
    const plan = async () => KstaffScheduleInfo.parse((await alice.read(endpoint)).json()).schedule!;
    const enabled = await alice.write('PUT', endpoint, { expectedVersion: (await plan()).version, times: daily }, 'enable');
    expect(enabled.statusCode).toBe(200);
    const manual = { ...query, period: '2023-12-30' };
    const view = KstaffPreview.parse((await alice.read(path + '?' + new URLSearchParams(manual))).json());
    const input = { ...manual, action: 'submit', kind: 'work-report', confirmation: view.reports[0]!.confirmation };
    expect((await bob.write('POST', path, input, 'local-denial')).statusCode).toBe(403);
    expect((await plan()).paused).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect((await alice.write('POST', path, input, 'provider-denial')).statusCode).toBe(403);
    expect((await plan()).paused).toContain('KStaff');
    expect((await plan()).last.daily).toBeNull();
    vi.setSystemTime(slot);
    await pair.server.scheduler.tick(slot);
    expect(send).toHaveBeenCalledTimes(phase === 'upload' ? 1 : 2);
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});

it.each(['stop', 'kill'])('keeps an in-flight KStaff denial paused after %s and restart', async mode => {
  vi.useFakeTimers({ toFake: ['Date'], now: slot });
  const store = reportingStore();
  let deny!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { deny = resolve; });
  const send = vi.fn(() => pending);
  const config = options(send);
  const open = () => new KstaffReporting(store, config, () => true);
  try {
    const reports = open();
    reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    const run = reports.tick(slot);
    expect(send).toHaveBeenCalledOnce();
    if (mode === 'kill') store.setSetting('kill_switch', true);
    const stopping = mode === 'stop' ? reports.stop() : undefined;
    deny(Response.json({ code: 401 }));
    await Promise.all([run, stopping]);
    store.setSetting('kill_switch', false);
    const restarted = open();
    await restarted.tick(new Date('2024-01-01T16:10:00Z'));
    expect(restarted.view().paused).toContain('KStaff');
    expect(restarted.view().last.daily).toMatchObject({ status: 'attention', period: '2023-12-31' });
    expect(send).toHaveBeenCalledOnce();
  } finally { store.close(); }
});

it('waits out explicit throttling and never restarts a schedule disabled during receipt verification', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: slot });
  const store = reportingStore();
  const send = vi.fn(async () => queued()).mockResolvedValueOnce(Response.json({ code: 429 }));
  const config = options(send);
  const reports = new KstaffReporting(store, config, () => true);
  config.wait = async () => { reports.save({ times: disabled, expectedVersion: reports.view().version }, owner); };
  try {
    reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    await reports.tick(slot);
    vi.setSystemTime(slot.getTime() + 58_000);
    await reports.tick(new Date());
    expect(send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(slot.getTime() + 60_000);
    await reports.tick(new Date());
    expect(send).toHaveBeenCalledTimes(2);
    expect(reports.view().times).toEqual(disabled);
    expect(prepareKstaff(store, query, config).preview.reports[0]?.receipt?.status).toBe('pending');
  } finally { store.close(); }
});
