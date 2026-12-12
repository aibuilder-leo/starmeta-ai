import { execFileSync } from 'node:child_process';
import { closeSync, openSync, writeSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDatabase } from '../src/db';
import { deliveryBranch, realLoopPreflight } from '../scripts/real-closed-loop-preflight';
import { buildLoopReport } from '../scripts/real-closed-loop-report';
import { removeTestDir } from './helpers';

it('reports missing configuration and authorization without echoing values', async () => {
  const result = await realLoopPreflight({ GITHUB_TOKEN: 'ghp_secretvalue123456' }, (async () => { throw new Error('no network'); }) as never);
  expect(result.code).toBe(2);
  expect(JSON.stringify(result)).not.toContain('ghp_secretvalue123456');
  expect(result.checks.find((check) => check.id === 'operator_authorization')?.passed).toBe(false);
});

it('passes only when every check passes with read-only requests', async () => {
  const sha = 'a'.repeat(40);
  const requests: string[] = [];
  const fetchImpl = (async (url: URL | string, init: RequestInit) => {
    requests.push(`${init.method} ${String(url)}`);
    const path = new URL(String(url)).pathname;
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (path.endsWith('/models')) return json({ data: [] });
    if (path === '/api/v3/repos/acme/svc') return json({ default_branch: 'main', permissions: { pull: true } });
    if (path === '/api/v3/repos/acme/svc/branches/release') return json({ protected: true, commit: { sha } });
    return json([]);
  }) as never;
  const env = { STARMATE_DATA_DIR: mkdtempSync(join(tmpdir(), 'rd-loop-empty-')), STARMATE_REAL_LOOP_AUTHORIZED: '1', STARMATE_RUNTIME: 'dsh', STARMATE_MODEL_BASE_URL: 'https://model.example.test/v1', STARMATE_MODEL_NAME: 'm',
    STARMATE_PUBLISHER: 'github', STARMATE_COLLABORATION: '1', GITHUB_REPO: 'acme/svc', GITHUB_TOKEN: 't'.repeat(20), GITHUB_HTTP_REMOTE: 'https://github.com/acme/svc.git',
    STARMATE_K8S_API_URL: 'https://k8s.example.test', STARMATE_K8S_SANDBOX_NAMESPACE: 'ns', STARMATE_K8S_SANDBOX_IMAGE: 'img@sha256:' + 'b'.repeat(64),
    STARMATE_K8S_SANDBOX_SERVICE_ACCOUNT: 'sa', STARMATE_K8S_TOKEN: 'k', STARMATE_K8S_SANDBOX_REQUIRED: '1', STARMATE_K8S_SANDBOX_NODE_SELECTOR: 'pool=sandbox',
    STARMATE_PROJECT_BASE_BRANCH: 'release', GITHUB_BASE_URL: 'https://ghe.example.test/api/v3',
    STARMATE_P1_PUBLIC_ORIGIN: 'https://rd.example.test', STARMATE_P1_OIDC_ISSUER: 'https://id.example.test', STARMATE_P1_OIDC_CLIENT_ID: 'c',
    STARMATE_P1_OIDC_CLIENT_SECRET: 's', STARMATE_P1_CHALLENGE_KEY: Buffer.alloc(32, 1).toString('base64url'), STARMATE_P1_CSRF_KEY: Buffer.alloc(32, 2).toString('base64url') };
  const result = await realLoopPreflight(env, fetchImpl);
  expect(result.checks.filter((check) => !check.passed)).toEqual([]);
  expect(result.code).toBe(0);
  expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
  expect(requests.some((request) => request.includes('ghe.example.test/api/v3/repos/acme/svc/branches/release'))).toBe(true);
  const invalid = await realLoopPreflight({ ...env, STARMATE_COLLABORATION: '0', STARMATE_P1_CSRF_KEY: 'short', STARMATE_K8S_SANDBOX_NODE_SELECTOR: '' }, fetchImpl);
  expect(invalid.code).toBe(2);
  expect(invalid.checks.filter((check) => !check.passed).map((check) => check.id).sort()).toEqual(['enterprise_login_valid', 'pod_sandbox_node_selector', 'read_only_team_review']);
});

it('summarizes a run and counts token leaks without printing them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-loop-report-'));
  try {
    const db = openDatabase(join(dir, 'starmate.sqlite'));
    const at = '2026-12-01T00:00:00.000Z';
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,delivery_version)
      VALUES ('t1','W-1','t','t','e','p','done','starmate/W-1','t','{}',?,?,2)`, at, at);
    db.run(`INSERT INTO external_ops(op_id,task_id,kind,request_hash,idempotency_key,state,result_json,created_at,updated_at)
      VALUES ('o','t1','create_mr','h','create_mr:starmate/W-1','done','{"iid":7}',?,?)`, at, at);
    db.run("INSERT INTO reviews (id,task_id,delivery_version,decision,scope_change,decided_by,decided_at) VALUES ('r1','t1',1,'reject','none','human',?)", at);
    db.raw.close();
    writeFileSync(join(dir, 'leak.log'), 'oops ghp_leakedtoken1234567 and projected-k8s-token-value');
    mkdirSync(join(dir, 'workspaces'));
    symlinkSync(join(dir, 'missing-target'), join(dir, 'workspaces', 'dangling'));
    writeFileSync(join(dir, 'k8s-token'), 'projected-k8s-token-value');
    const report = buildLoopReport(dir, { GITHUB_TOKEN: 'ghp_leakedtoken1234567', STARMATE_K8S_TOKEN_FILE: join(dir, 'k8s-token') });
    expect(report.workItems).toEqual([{ publicNumber: 'W-1', state: 'done', deliveryVersion: 2, candidates: [], pullRequest: 7, verificationPassed: [], decisions: ['v1:reject'] }]);
    expect(report.tokenScan).toMatchObject({ secretsChecked: 2, complete: true });
    expect(report.tokenScan.hits).toBeGreaterThanOrEqual(2);
    expect(buildLoopReport(dir, { STARMATE_K8S_TOKEN_FILE: join(dir, 'absent') }).tokenScan.complete).toBe(false);
    expect(JSON.stringify(report)).not.toContain('ghp_leaked');
  } finally { removeTestDir(dir); }
});

it('checks the base branch the service will use for an existing data directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-loop-branch-'));
  try {
    expect(deliveryBranch({ STARMATE_DATA_DIR: dir, STARMATE_PROJECT_BASE_BRANCH: 'release' })).toEqual({ branch: 'release' });
    const db = openDatabase(join(dir, 'starmate.sqlite'));
    const insert = (id: string, branch: string, repo?: string) => db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,settings_json)
      VALUES (?,?,?,?,?,?,?,?)`, id, id, 'local://x', branch, '/x', '[]', '[]', JSON.stringify(repo ? { codeHostKind: 'github', remoteProjectRef: repo } : {}));
    const env = { STARMATE_DATA_DIR: dir, GITHUB_REPO: 'Acme/Service', STARMATE_PROJECT_BASE_BRANCH: 'main' };
    insert('demo', 'main');
    expect(deliveryBranch(env)).toEqual({ branch: 'main' });
    insert('svc', 'release', 'acme/service');
    expect(deliveryBranch(env)).toEqual({ branch: 'release' });
    db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,settings_json)
      VALUES ('gl','gl','local://x','hotfix','/x','[]','[]',?)`, JSON.stringify({ codeHostKind: 'gitlab', remoteProjectRef: 'acme/service' }));
    expect(deliveryBranch(env)).toEqual({ branch: 'release' });
    insert('svc2', 'develop', 'acme/service');
    expect(deliveryBranch(env)).toEqual({ ambiguous: true });
    db.run("DELETE FROM projects WHERE id IN ('svc','svc2')");
    // 启动时挂载、没有显式仓库标识的项目：按 origin 与发布远端匹配，读取已保存的基线。
    const mounted = join(dir, 'mounted');
    mkdirSync(mounted);
    execFileSync('git', ['init', '-q', mounted]);
    execFileSync('git', ['-C', mounted, 'remote', 'add', 'origin', 'https://github.com/Acme/Service.git']);
    db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
      VALUES ('boot','boot','local://x','release',?,'[]','[]')`, mounted);
    expect(deliveryBranch({ ...env, GITHUB_HTTP_REMOTE: 'https://github.com/acme/service' })).toEqual({ branch: 'release' });
    // 企业模式只认显式登记：同一克隆登记成正式项目后，挂载的演示项目不再参与判断。
    insert('formal', 'stable', 'acme/service');
    expect(deliveryBranch({ ...env, GITHUB_HTTP_REMOTE: 'https://github.com/acme/service', STARMATE_P1_MODE: 'writable' })).toEqual({ branch: 'stable' });
    db.run("DELETE FROM projects WHERE id='formal'");
    expect(deliveryBranch({ ...env, GITHUB_HTTP_REMOTE: 'https://github.com/acme/service', STARMATE_P1_MODE: 'writable' })).toEqual({ branch: 'main' });
    db.raw.close();
  } finally { removeTestDir(dir); }
});

it('scans large logs and detects a credential split across adjacent chunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-loop-large-'));
  try {
    openDatabase(join(dir, 'starmate.sqlite')).raw.close();
    const marker = 'fixture-only-token-跨块';
    const fd = openSync(join(dir, 'output.log'), 'w');
    try { writeSync(fd, marker, 51 * 1024 * 1024 - 5, 'utf8'); } finally { closeSync(fd); }
    const report = buildLoopReport(dir, { STARMATE_MODEL_API_KEY: marker });
    expect(report.tokenScan).toMatchObject({ hits: 1, complete: true });
    expect(JSON.stringify(report)).not.toContain(marker);
    expect(buildLoopReport(dir, {}).tokenScan.complete).toBe(false);
  } finally { removeTestDir(dir); }
});
