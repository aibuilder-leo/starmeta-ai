import { afterEach, expect, it, vi } from 'vitest';
import { KstaffPreview, KstaffSchedule, type CallerContext } from '@starmeta-ai/contracts/rd';
import { kstaffClient, type KstaffOptions } from '../src/kstaff-client';
import { KstaffReporting, nextReportAt } from '../src/kstaff-schedule';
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

function reportingStore() {
  const db = openDatabase(':memory:');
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
  const config = options(async (url, init) => {
    if (init?.method !== 'POST') return success();
    const body = JSON.parse(String(init.body));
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
    const initial = (await preview()).schedule!;
    expect(initial.times).toEqual(disabled);
    const payload = { times: { daily: '00:10', weekly: '00:10', monthly: '00:10' }, expectedVersion: initial.version };
    expect((await bob.write('PUT', endpoint, payload, 'forbidden')).statusCode).toBe(403);
    expect((await alice.write('PUT', endpoint, { ...payload, employeeId: 'subagent' }, 'override')).statusCode).toBe(400);
    const saved = await alice.write('PUT', endpoint, payload, 'enable');
    expect(saved.statusCode, saved.body).toBe(200);
    const plan = KstaffSchedule.parse(saved.json());
    expect(plan.next.weekly).toBe(slot.toISOString());
    expect((await alice.write('PUT', endpoint, payload, 'stale')).statusCode).toBe(409);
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
    const done = await preview();
    expect(done.schedule!.last.monthly).toMatchObject({ status: 'success', message: expect.stringContaining('跳过成长记录') });
    expect(done.reports[0]?.receipt?.status).toBe('success');
    expect((await alice.write('POST', path, { ...query, kind: 'work-report', action: 'submit',
      confirmation: done.reports[0]!.confirmation }, 'manual')).statusCode).toBe(409);
    expect((await alice.write('PUT', endpoint, { expectedVersion: plan.version, times: disabled }, 'off')).statusCode).toBe(200);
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

it('pauses automatic delivery on revocation or provider denial and never silently backfills missed days', async () => {
  const store = reportingStore();
  const send = vi.fn(async () => Response.json({ code: 403, message: 'private' }));
  let admin = true;
  const reports = new KstaffReporting(store, options(send), () => admin);
  try {
    const enable = () => reports.save({ times: daily, expectedVersion: reports.view().version }, owner, before);
    enable();
    admin = false;
    await reports.tick(slot);
    expect(reports.view().paused).toContain('授权');
    expect(send).not.toHaveBeenCalled();
    admin = true;
    enable();
    await reports.tick(new Date('2024-01-02T00:10Z'));
    expect(reports.view().last.daily?.message).toContain('手动补报');
    expect(send).not.toHaveBeenCalled();
    await reports.tick(new Date('2024-01-02T16:10Z'));
    expect(reports.view().paused).toContain('授权');
    expect(JSON.stringify(reports.view())).not.toContain('private');
    await reports.tick(new Date('2024-01-03T16:10Z'));
    expect(send).toHaveBeenCalledTimes(1);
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
