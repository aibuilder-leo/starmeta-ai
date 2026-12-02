import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PREVIEW_RECENT_RESULT_LIMIT, PreviewDeliveryVerification, PreviewWorkbenchInfo } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService } from '../src/auth';
import { openDatabase, type Db } from '../src/db';
import { openP1PreviewServer } from '../src/p1/preview-server';
import { prepareP1PreviewSnapshot } from '../src/p1/preview-snapshot';
import { P1PreviewWorkbench } from '../src/p1/preview-workbench';
import { Store } from '../src/store';
import { removeTestDir } from './helpers';

const time = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString();
const baseSha = 'a'.repeat(40);
const commitSha = (version: number) => version.toString(16).padStart(40, '0');
const firstChecks = [{ text: 'v1 fixture verified', result: 'pass' }, { text: 'v1 separate manual check', result: 'unverified' }];
const secondChecks = [{ text: 'v2 fixture failed', result: 'fail' }];
const latestChecks = [{ text: 'unpublished latest checks', result: 'pass' }];

function addTask(db: Db, projectId: string, taskId: string, publicNumber: string, deliveryVersion = 0) {
  const employeeId = 'fixture-employee-' + projectId;
  db.run(`INSERT OR IGNORE INTO projects(id, name, display_http_url, base_branch, repo_path, test_commands_json, protected_paths_json)
    VALUES (?, ?, 'local://fixture', 'main', '/fixture', '[]', '[]')`, projectId, projectId);
  db.run(`INSERT OR IGNORE INTO employees(id, name, template_id, state, caps_json, created_at, updated_at)
    VALUES (?, ?, 'fullstack-engineer', 'ready', '[]', ?, ?)`, employeeId, employeeId, time(0), time(0));
  db.run(`INSERT INTO tasks(id, public_number, title, goal, employee_id, project_id, state, branch, trace_id,
    budget_json, created_at, updated_at, delivery_version, task_kind)
    VALUES (?, ?, ?, 'synthetic goal', ?, ?, 'done', ?, ?, '{}', ?, ?, ?, 'coding')`,
  taskId, publicNumber, taskId, employeeId, projectId, taskId, taskId, time(0), time(0), deliveryVersion);
}

function evidence(db: Db, taskId: string, version: number, passed: boolean, checks: unknown,
  options: { at?: string; candidate?: string } = {}) {
  return new Store(db, () => options.at ?? time(version)).insertEvidence({ taskId, deliveryVersion: version, planVersionId: 'fixture-plan',
    commitSha: options.candidate ?? commitSha(version), baseSha, tests: [], rangeCheck: 'pass', checks, replayCmd: '', passed });
}

function publish(store: Store, taskId: string, version: number, evidenceId?: string, kind = 'coding_delivery') {
  store.putArtifact({ taskId, deliveryVersion: version, kind, path: '', sha256: commitSha(version), baseSha,
    ...(evidenceId ? { evidenceId } : {}), data: {} });
}

it('serves only published, authorized delivery versions with their own frozen verification', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'p1-preview-workbench-'));
  const source = join(dir, 'source.sqlite');
  const shadowDir = join(dir, 'shadow');
  const issuer = 'https://fixture-identity.example.test';
  const publicOrigin = 'https://fixture-rd.example.test';
  const token = Buffer.alloc(32, 1).toString('base64url');
  const headers = { cookie: AUTH_SESSION_COOKIE + '=' + token };
  let server: ReturnType<typeof openP1PreviewServer> | undefined;
  try {
    const db = openDatabase(source);
    try {
      const store = new Store(db);
      addTask(db, 'project-a', 'visible-fixture', 'W-1', 6);
      addTask(db, 'project-b', 'hidden-fixture', 'W-2', 1);
      addTask(db, 'project-a', 'pending-fixture', 'W-3');
      const first = evidence(db, 'visible-fixture', 1, true, firstChecks);
      const second = evidence(db, 'visible-fixture', 2, false, secondChecks);
      const hidden = evidence(db, 'hidden-fixture', 1, true, [], { at: time(30) });
      const foreign = evidence(db, 'hidden-fixture', 5, true, [{ text: 'hidden checks', result: 'pass' }]);
      const wrongCandidate = evidence(db, 'visible-fixture', 4, true, [{ text: 'different candidate checks', result: 'pass' }],
        { candidate: commitSha(2) });
      const wrongVersion = evidence(db, 'visible-fixture', 2, true, [{ text: 'different version checks', result: 'pass' }],
        { candidate: commitSha(6) });
      const latest = evidence(db, 'visible-fixture', 9, true, latestChecks);
      publish(store, 'visible-fixture', 1, first.id);
      publish(store, 'visible-fixture', 2, second.id);
      publish(store, 'visible-fixture', 3);
      publish(store, 'visible-fixture', 4, wrongCandidate.id);
      publish(store, 'visible-fixture', 5, foreign.id);
      publish(store, 'visible-fixture', 6, wrongVersion.id);
      publish(store, 'visible-fixture', 9, latest.id, 'coding_diff');
      publish(store, 'hidden-fixture', 1, hidden.id);
      publish(store, 'pending-fixture', 0);
      store.insertReview({ taskId: 'visible-fixture', deliveryVersion: 1, evidenceId: first.id,
        decision: 'reject', comment: 'synthetic rework', scopeChange: 'none', decidedAt: time(10) });
      store.insertReview({ taskId: 'visible-fixture', deliveryVersion: 2, evidenceId: second.id,
        decision: 'partial', comment: '', scopeChange: 'none', decidedAt: time(11) });
      db.raw.exec('PRAGMA journal_mode=DELETE');
    } finally { db.raw.close(); }

    mkdirSync(shadowDir);
    await prepareP1PreviewSnapshot({ sourcePath: source, shadowDir, viewers: [{ projectId: 'project-a', issuer, sub: 'viewer' }] });
    server = openP1PreviewServer({ shadowDir, redirectUri: new URL('/rd-api/api/auth/callback', publicOrigin), auth(repository) {
      repository.issueSession({ issuer, sub: 'viewer', displayName: 'Synthetic Viewer' }, 'fixture-viewer', {
        tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: time(60),
      }, undefined, time(0));
      return createAuthService({ repository, publicOrigin, now: () => Date.parse(time(0)),
        challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 2) } },
        csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 3) } },
        oidc: {
          async authorize() { throw new Error('preissued fixture session'); },
          async exchange() { throw new Error('preissued fixture session'); },
        },
      });
    } });

    const overview = await server.app.inject({ url: '/rd-api/api/overview', headers });
    expect(overview.statusCode).toBe(200);
    expect(overview.headers['cache-control']).toBe('private, no-store');
    const { recentResults } = PreviewWorkbenchInfo.parse(overview.json().preview);
    expect(recentResults?.map(({ publicNumber, projectId, version, status, submittedAt }) =>
      [publicNumber, projectId, version, status, submittedAt])).toEqual([
      ['W-1', 'project-a', 2, 'partial', time(2)],
      ['W-1', 'project-a', 1, 'rejected', time(1)],
      ['W-1', 'project-a', 6, 'submitted', null],
      ['W-1', 'project-a', 5, 'submitted', null],
      ['W-1', 'project-a', 4, 'submitted', null],
      ['W-1', 'project-a', 3, 'submitted', null],
    ]);
    expect(overview.body).not.toContain('hidden-fixture');
    expect((await server.app.inject({ url: '/rd-api/api/sessions/W-2', headers })).statusCode).toBe(404);

    const detail = await server.app.inject({ url: '/rd-api/api/sessions/W-1', headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toContain('hidden checks');
    const body = detail.json<{ evidence: { checks: unknown }; deliveries: Array<{ version: number; status: string; previewVerification: unknown }> }>();
    expect(body.evidence.checks).toEqual(latestChecks);
    expect(body.deliveries.map(({ version, status, previewVerification }) =>
      [version, status, PreviewDeliveryVerification.parse(previewVerification)])).toEqual([
      [6, 'submitted', { status: 'unverified', checks: [], commitSha: commitSha(6) }],
      [5, 'submitted', { status: 'unverified', checks: [], commitSha: commitSha(5) }],
      [4, 'submitted', { status: 'unverified', checks: [], commitSha: commitSha(4) }],
      [3, 'submitted', { status: 'unverified', checks: [], commitSha: commitSha(3) }],
      [2, 'partial', { status: 'not_passed', checks: secondChecks, commitSha: commitSha(2) }],
      [1, 'rejected', { status: 'passed', checks: firstChecks, commitSha: commitSha(1) }],
    ]);
  } finally {
    try { await server?.release(); }
    finally { removeTestDir(dir); }
  }
});

it('limits the recent results list after project scoping and sorts ties by publication order', () => {
  const db = openDatabase(':memory:');
  try {
    const store = new Store(db);
    addTask(db, 'project-a', 'visible-fixture', 'W-1');
    addTask(db, 'project-b', 'hidden-fixture', 'W-2');
    for (let version = 1; version <= PREVIEW_RECENT_RESULT_LIMIT + 2; version++) {
      const visible = evidence(db, 'visible-fixture', version, true, [], { at: time(1) });
      const hidden = evidence(db, 'hidden-fixture', version, true, [], { at: time(2) });
      publish(store, 'visible-fixture', version, visible.id, 'report');
      publish(store, 'hidden-fixture', version, hidden.id, 'report');
    }
    const workbench = new P1PreviewWorkbench(db);
    const results = workbench.recentResults(['project-a']);
    expect(results).toHaveLength(PREVIEW_RECENT_RESULT_LIMIT);
    expect(results.map(({ kind, projectId, version }) => [kind, projectId, version])).toEqual(
      Array.from({ length: PREVIEW_RECENT_RESULT_LIMIT }, (_, index) => ['report', 'project-a', PREVIEW_RECENT_RESULT_LIMIT + 2 - index]),
    );
    expect(workbench.recentResults([])).toEqual([]);
  } finally { db.raw.close(); }
});
