import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { SqliteProjectAccess, migrateProjectAccess } from '../src/p1/project-access';
import type { ObservationEvidencePort, ObservationScreenshotResult } from '../src/p1/ports';
import { P1WorkbenchObservations, WORKBENCH_SCREENSHOT_MAX_BYTES } from '../src/p1/workbench-observations';
import { contentHash } from '../src/runtime-files';
import { removeTestDir } from './helpers';

const when = '2026-12-01T10:00:00.000Z';
const viewer: CallerContext = { kind: 'user', subjectId: 'viewer', issuer: 'https://idp.invalid', traceId: 'visible-trace' };
const outsider = { ...viewer, subjectId: 'outside', traceId: 'outside-trace' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const live: Array<{ db: Db; dataDir: string }> = [];
const pngResult = (stream = Readable.from([png]), byteLength = png.length): ObservationScreenshotResult => ({
  status: 'available', contentType: 'image/png', byteLength, stream,
});

afterEach(() => {
  for (const { db, dataDir } of live.splice(0)) {
    db.raw.close();
    removeTestDir(dataDir);
  }
});

function fixture() {
  const db = openDatabase(':memory:');
  const dataDir = mkdtempSync(join(tmpdir(), 'p1-observe-'));
  live.push({ db, dataDir });
  db.tx(() => { migrateAuth(db); migrateProjectAccess(db); });
  for (const caller of [viewer, outsider]) {
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', caller.subjectId, caller.issuer, caller.subjectId, caller.subjectId);
  }
  for (const [project, task, number, system, caller] of [
    ['project-a', 'task-a', 'W-1', 'system-a', viewer.subjectId],
    ['project-b', 'task-b', 'W-2', 'system-b', outsider.subjectId],
  ] as const) {
    db.run('INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES (?,?,?,?,?,?,?)',
      project, project, 'local://fixture', 'main', '/fixture', '[]', '[]');
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'viewer')", project, caller);
    db.run('INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      task, number, '诊断', '读取仪表盘', 'employee', project, 'review', 'fixture', 'trace', '{}', when, when);
    db.run('INSERT INTO project_systems(id,project_id,kind,name,url,environment,account_label,how_to,read_only_confirmed,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      system, project, 'monitor', system, 'https://monitor.invalid/dash?local-fixture-marker=1#ignored', 'staging', 'not-exposed', '查看', 1, when, when);
  }

  function insert(id: string, task: string, system: string, screenshot: string | null, text = '') {
    const textPath = text ? join(dataDir, 'artifacts', 'observations', task, id + '.txt') : '';
    if (textPath) {
      mkdirSync(dirname(textPath), { recursive: true });
      writeFileSync(textPath, text);
    }
    db.run('INSERT INTO observations(id,task_id,system_id,url,captured_at,screenshot_artifact_id,text_digest,text_bytes,text_path) VALUES (?,?,?,?,?,?,?,?,?)',
      id, task, system, 'https://monitor.invalid/dash/actual?local-fixture-marker=2#ignored', when, screenshot, contentHash(text), Buffer.byteLength(text), textPath);
    return textPath;
  }
  const textPath = insert('obs-good', 'task-a', 'system-a', 'opaque-good', '仪表盘文本');
  insert('obs-history', 'task-a', 'system-a', null, '无截图历史文本');
  insert('obs-cross-row', 'task-a', 'system-b', 'opaque-cross');
  insert('obs-outside', 'task-b', 'system-b', 'opaque-outside');
  return {
    db, dataDir, textPath, access: new SqliteProjectAccess(db),
    revoke() { db.run("DELETE FROM p1_project_members WHERE project_id='project-a' AND user_id=?", viewer.subjectId); },
  };
}

async function collect(name: ObservationScreenshotResult): Promise<Buffer> {
  if (name.status !== 'available') throw new Error('Expected an available screenshot');
  const chunks: Buffer[] = [];
  for await (const chunk of name.stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('P1 A7 observation privacy and access', () => {
  it('shows authorized historical text and metadata without storage locations', () => {
    const { db, dataDir, textPath, access } = fixture();
    const readScreenshot = vi.fn(async () => pngResult());
    const service = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot } });
    const { observations } = service.list(viewer, 'W-1');
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'obs-good', systemId: 'system-a', systemName: 'system-a', url: 'https://monitor.invalid/dash',
        observationUrl: 'https://monitor.invalid/dash/actual', capturedAt: when, text: '仪表盘文本',
        textAvailable: true, screenshot: { status: 'retained' } }),
      expect.objectContaining({ id: 'obs-history', text: '无截图历史文本', screenshot: { status: 'unavailable', reason: 'not_captured' } }),
    ]));
    expect(observations).toHaveLength(2);
    expect(JSON.stringify(observations)).not.toMatch(/opaque|local-fixture-marker|artifacts|not-exposed/);
    expect(readScreenshot).not.toHaveBeenCalled();
    expect(() => service.list(outsider, 'task-a')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    writeFileSync(textPath, '可疑替换文本');
    expect(service.list(viewer, 'task-a').observations[0]).toMatchObject({ id: 'obs-good', text: '', textAvailable: false });
    db.run("UPDATE observations SET text_path=? WHERE id='obs-good'", join(dataDir, 'unmanaged.txt'));
    expect(service.list(viewer, 'task-a').observations[0]?.textAvailable).toBe(false);
  });

  it('returns 404 for forged task/system combinations and aborts pending provider responses after revocation', async () => {
    const { db, dataDir, access, revoke } = fixture();
    let release!: (result: ObservationScreenshotResult) => void;
    const readScreenshot = vi.fn(() => new Promise<ObservationScreenshotResult>((resolve) => { release = resolve; }));
    const service = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot } });
    await expect(service.readScreenshot(viewer, 'W-1', 'obs-outside')).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.readScreenshot(viewer, 'W-1', 'obs-cross-row')).rejects.toMatchObject({ code: 'not_found' });
    await expect(service.readScreenshot(outsider, 'W-1', 'obs-good')).rejects.toMatchObject({ code: 'not_found' });
    expect(readScreenshot).not.toHaveBeenCalled();
    const pending = service.readScreenshot(viewer, 'W-1', 'obs-good');
    expect(readScreenshot).toHaveBeenCalledExactlyOnceWith({ projectId: 'project-a', taskId: 'task-a', observationId: 'obs-good' });
    revoke();
    const source = Readable.from([png]);
    release(pngResult(source));
    await expect(pending).rejects.toMatchObject({ code: 'not_found' });
    expect(source.destroyed).toBe(true);
  });

  it('requires a live RD session before provider access and after a pending request loses its session', async () => {
    const { db, dataDir, access } = fixture();
    let active = false;
    let complete!: (result: ObservationScreenshotResult) => void;
    const readScreenshot = vi.fn(() => new Promise<ObservationScreenshotResult>((resolve) => { complete = resolve; }));
    const service = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot } });
    const read = () => service.readScreenshot(viewer, 'task-a', 'obs-good', () => active);

    await expect(read()).rejects.toMatchObject({ code: 'auth_required' });
    expect(readScreenshot).not.toHaveBeenCalled();

    active = true;
    const pending = read();
    expect(readScreenshot).toHaveBeenCalledOnce();
    active = false;
    const source = Readable.from([png]);
    complete(pngResult(source));
    await expect(pending).rejects.toMatchObject({ code: 'auth_required' });
    expect(source.destroyed).toBe(true);
    expect(service.list(viewer, 'task-a').observations[0]?.textAvailable).toBe(true);
  });

  it('rejects an expired session before the delayed PNG prefix can be sent', async () => {
    const { db, dataDir, access } = fixture();
    let now = 0;
    let started!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const progress = new Promise<void>((resolve) => { release = resolve; });
    const source = Readable.from((async function* () {
      started();
      await progress;
      yield png;
    })());
    const service = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot: async () => pngResult(source) } });
    const pending = service.readScreenshot(viewer, 'task-a', 'obs-good', () => now < 100);
    await reading;
    now = 100;
    release();
    await expect(pending).rejects.toMatchObject({ code: 'auth_required' });
    expect(source.destroyed).toBe(true);
  });

  it('retains text and explicit missing reasons without opening restricted screenshot bytes', async () => {
    const { db, dataDir, access } = fixture();
    const readScreenshot: ObservationEvidencePort['readScreenshot'] = vi.fn(async (): Promise<ObservationScreenshotResult> => ({ status: 'unavailable', reason: 'purged' }));
    const sensitive = new P1WorkbenchObservations(db, access, {
      dataDir, evidence: { readScreenshot }, screenshotPrivacy: ({ observationId }) => observationId === 'obs-good' ? 'sensitive_page' : undefined,
    });
    expect(sensitive.list(viewer, 'task-a').observations[0]).toMatchObject({
      text: '仪表盘文本', screenshot: { status: 'unavailable', reason: 'sensitive_page' },
    });
    await expect(sensitive.readScreenshot(viewer, 'task-a', 'obs-good')).resolves.toEqual({ status: 'unavailable', reason: 'sensitive_page' });
    await expect(sensitive.readScreenshot(viewer, 'task-a', 'obs-history')).resolves.toEqual({ status: 'unavailable', reason: 'not_captured' });
    expect(readScreenshot).not.toHaveBeenCalled();
    const member = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot } });
    await expect(member.readScreenshot(viewer, 'task-a', 'obs-good')).resolves.toEqual({ status: 'unavailable', reason: 'purged' });
    db.run("UPDATE project_systems SET read_only_confirmed=0 WHERE id='system-a'");
    await expect(member.readScreenshot(viewer, 'task-a', 'obs-good')).resolves.toEqual({ status: 'unavailable', reason: 'not_captured' });
    expect(readScreenshot).toHaveBeenCalledTimes(1);
  });

  it('allows bounded PNG streaming and rejects wrong MIME, signature and actual lengths', async () => {
    const { db, dataDir, access } = fixture();
    const oversized = Readable.from([png]);
    const nonPng = Readable.from([Buffer.from('<html>synthetic fixture</html>')]);
    const wrongType = Readable.from([png]);
    const readScreenshot = vi.fn()
      .mockResolvedValueOnce(pngResult(Readable.from([png.subarray(0, 4), png.subarray(4)])))
      .mockResolvedValueOnce(pngResult(oversized, WORKBENCH_SCREENSHOT_MAX_BYTES + 1))
      .mockResolvedValueOnce({ status: 'available', stream: wrongType, contentType: 'text/html', byteLength: png.length })
      .mockResolvedValueOnce(pngResult(nonPng, 31))
      .mockResolvedValueOnce(pngResult(Readable.from([png.subarray(0, 16), png.subarray(16)]), png.length - 1))
      .mockResolvedValueOnce(pngResult(Readable.from([png]), png.length + 1))
      .mockResolvedValueOnce(null);
    const service = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot } });
    const read = () => service.readScreenshot(viewer, 'task-a', 'obs-good');
    const available = await read();
    expect(available).toMatchObject({ status: 'available', contentType: 'image/png', byteLength: png.length });
    await expect(collect(available)).resolves.toEqual(png);
    for (const source of [oversized, wrongType, nonPng]) {
      await expect(read()).resolves.toEqual({ status: 'unavailable', reason: 'missing_artifact' });
      expect(source.destroyed).toBe(true);
    }
    await expect(collect(await read())).rejects.toMatchObject({ code: 'not_found' });
    await expect(collect(await read())).rejects.toMatchObject({ code: 'not_found' });
    await expect(read()).resolves.toEqual({ status: 'unavailable', reason: 'missing_artifact' });
  });

  it.each(['project', 'session'] as const)('stops bytes still held by the provider when %s access is revoked mid-stream', async (boundary) => {
    const { db, dataDir, access, revoke } = fixture();
    let release!: () => void;
    const progress = new Promise<void>((resolve) => { release = resolve; });
    const source = Readable.from((async function* () {
      yield png.subarray(0, 8);
      await progress;
      yield png.subarray(8);
    })());
    const service = new P1WorkbenchObservations(db, access, { dataDir, evidence: { readScreenshot: async () => pngResult(source) } });
    let active = true;
    const result = await service.readScreenshot(viewer, 'task-a', 'obs-good', () => active);
    expect(result.status).toBe('available');
    if (result.status !== 'available') throw new Error('PNG fixture missing');
    const iterator = result.stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual(png.subarray(0, 8));
    if (boundary === 'project') revoke();
    else active = false;
    release();
    await expect(iterator.next()).rejects.toMatchObject({ code: boundary === 'project' ? 'not_found' : 'auth_required' });
    expect(source.destroyed).toBe(true);
  });
});
