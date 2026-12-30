import { describe, expect, it } from 'vitest';
import { CreateEmployeeV3Body, ReviewReport as ReviewReportSchema, type ReviewReport } from '@starmeta-ai/contracts/rd';
import type { CompiledEmployeeConfiguration } from '../src/agent-config';
import { FakeCodeHost } from '../src/codehost';
import { gitOk } from '../src/git';
import type { AgentRuntime, AttemptContext, RuntimeResult } from '../src/runtime';
import { runtimeTools } from '../src/runtime-proxy';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

const MR_IID = 7;
const PLACEHOLDER_SHA = 'a'.repeat(40);
type Opened = ReturnType<typeof tempServer>;

interface FindingInput {
  id: string;
  level: 'blocking' | 'suggestion';
  title: string;
  description: string;
}

/** 固定基线的只读评审报告；`evidenceEndLine` 可越过文件末尾制造“不存在的行号”。 */
function reviewReport(baseSha: string, findings: FindingInput[], evidenceEndLine = 1): ReviewReport {
  return ReviewReportSchema.parse({
    schemaVersion: 1,
    taskKind: 'review',
    baseSha,
    summary: '合成只读评审：仓库说明入口可读，其余结论仍需人工验收。',
    sections: [{ id: 'repository-basics', title: '仓库说明入口', status: 'covered', summary: '已核对仓库说明入口', evidenceIds: ['readme'] }],
    evidence: [{ id: 'readme', source: 'scope', path: 'README.md', startLine: 1, endLine: evidenceEndLine, claim: '仓库说明入口存在', quote: '# 本地演示仓库' }],
    findings: findings.map((finding) => ({ ...finding, severity: finding.level === 'blocking' ? 'P1' : 'P3', evidenceIds: ['readme'] })),
    limitations: ['合成运行时结果', '未评估真实业务功能'],
  });
}

const TWO_FINDINGS: FindingInput[] = [
  { id: 'f1', level: 'blocking', title: '导出缺少空值保护', description: '空列表会抛异常' },
  { id: 'f2', level: 'suggestion', title: '补充边界用例', description: '建议补一个空列表用例' },
];

/** 评审运行时：理解阶段给出只读计划，执行阶段按 `build(baseSha, attempt)` 提交报告。 */
class ReviewRuntime implements AgentRuntime {
  readonly id = 'fake' as const;
  attempts = 0;
  constructor(private readonly build: (baseSha: string, attempt: number) => ReviewReport) {}

  async run(ctx: AttemptContext): Promise<RuntimeResult> {
    if (ctx.nodeType === 'understand') {
      return { type: 'plan', plan: {
        goal: ctx.snapshot.goal, context: { requiredSectionIds: ['repository-basics'] },
        stages: [{ name: '只读评审', detail: '核对仓库说明入口与固定基线' }],
        acceptance: ['引用固定基线的文件行'], allowedPaths: [], forbidden: ['修改代码', '运行命令', '合并'],
        delivery: 'report',
      } };
    }
    const report = this.build(ctx.snapshot.baseSha ?? '', this.attempts);
    this.attempts += 1;
    return { type: 'submit_report', report };
  }
}

interface ReviewFixture {
  opened: Opened;
  codeHost: FakeCodeHost;
  runtime: ReviewRuntime;
  employeeId: string;
  baseSha: string;
  createReview: (key: string, goal?: string) => Promise<{ taskId: string }>;
}

/** 打开带 FakeCodeHost 与自定义评审运行时的服务；MR 头提交在种子仓库就绪后回填。 */
async function openReview(build: (baseSha: string, attempt: number) => ReviewReport, projectRef = 'prj_demo'): Promise<ReviewFixture> {
  const runtime = new ReviewRuntime(build);
  const codeHost = new FakeCodeHost({ mergeRequests: { [`${projectRef}:${MR_IID}`]: {
    iid: MR_IID, title: '合成分支：修复导出', description: '合成 MR', sourceBranch: 'feature/export',
    targetBranch: 'main', headSha: PLACEHOLDER_SHA, state: 'opened', author: 'starmate-demo',
  } } });
  const opened = tempServer({ runtime, codeHost });
  acknowledgeCloud(opened);
  const project = opened.cp.store.mustProject('prj_demo');
  const home = `${project.repo_path}-home`;
  const baseSha = gitOk(project.repo_path, ['rev-parse', 'HEAD'], home);
  codeHost.setHeadSha(projectRef, MR_IID, baseSha);
  const employee = await opened.cp.createEmployee(CreateEmployeeV3Body.parse({
    requestId: 'req-review-employee', name: '小审', responsibility: '只读代码评审',
    skills: ['review'], projectIds: ['prj_demo'],
  }), 'review-employee');
  const employeeId = (employee.body.employee as unknown as { id: string }).id;
  return {
    opened, codeHost, runtime, employeeId, baseSha,
    createReview: async (key, goal = '评审这个 MR') => {
      const created = await opened.cp.createSession({
        requestId: key, goal, projectId: 'prj_demo', workKind: 'review',
        target: { type: 'merge_request', iid: MR_IID, headSha: baseSha }, runnerPref: 'auto',
      }, key);
      return { taskId: created.body.task.id };
    },
  };
}

function postReview(opened: Opened, requestId: string, fields: Record<string, unknown>) {
  return opened.app.inject({ method: 'POST', url: '/api/sessions', headers: { authorization: 'Bearer dev-session', 'idempotency-key': requestId },
    payload: { requestId, projectId: 'prj_demo', goal: '评审这个改动', ...fields } });
}

describe('review dispatch repository binding', () => {
  it('dispatches /review once for a connected PR, persists its chat link and rejects other repositories', async () => {
    const { opened, baseSha } = await openReview(sha => reviewReport(sha, TWO_FINDINGS), 'Acme/Service');
    try {
      const project = opened.cp.store.mustProject('prj_demo');
      await opened.cp.updateProject(project.id, { expectedVersion: project.version, codeHostKind: 'github', remoteProjectRef: 'Acme/Service' }, 'bind');
      const headers = { authorization: 'Bearer dev-session' };
      const chat = (await opened.app.inject({ method: 'POST', url: '/api/chats', headers, payload: { projectId: project.id } })).json();
      const url = '/api/chats/' + chat.id;
      const post = (text: string) => opened.app.inject({ method: 'POST', url: url + '/review', headers, payload: { requestId: '9abc39a3-c88a-40e8-8696-e2b3f869af6a', text } });
      const command = '/REVIEW https://github.com/acme/service/pull/' + MR_IID;
      expect((await post(command)).statusCode).toBeGreaterThanOrEqual(400);
      opened.cp.store.database.run("INSERT INTO repository_connections(project_id,actor,operation_key,request_digest,source,repository,remote,provider_repo_id) VALUES(?,'member','test','test','github-token','Acme/Service','git','123')", project.id);
      expect((await post(command.replace('acme','other'))).statusCode).toBeGreaterThanOrEqual(400);
      expect((await post(command.replace('REVIEW','reviewer'))).statusCode).toBeGreaterThanOrEqual(400);
      const result = await post(command);
      expect(result.statusCode, result.body).toBe(200);
      const taskId = result.json().taskId;
      expect((await post(command)).json().taskId).toBe(taskId);
      expect(opened.cp.store.mustTask(taskId)).toMatchObject({ work_kind: 'review', base_sha: baseSha });
      expect((await opened.app.inject({ url, headers })).json().turns).toMatchObject([{ text: command, state: 'completed', reviewTaskId: taskId }]);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it.each([
    ['github', 'Acme/Service', 'acme/SERVICE'], ['gitlab', 'Group/Subgroup/Service', 'Group/Subgroup/Service'],
  ] as const)('freezes the %s target from the current registration via HTTP', async (provider, registered, repository) => {
    const { opened, codeHost, baseSha } = await openReview(sha => reviewReport(sha, TWO_FINDINGS), registered);
    try {
      const project = opened.cp.store.mustProject('prj_demo');
      await opened.cp.updateProject(project.id, { expectedVersion: project.version, codeHostKind: provider, remoteProjectRef: registered }, 'bind-repository');
      const reviewTarget = { provider, repository, iid: MR_IID };
      const created = await postReview(opened, 'qualified', { reviewTarget });
      expect(created.statusCode).toBe(201);
      const task = opened.cp.store.mustTask(created.json().task.id);
      expect(task).toMatchObject({ work_kind: 'review', base_sha: baseSha });
      expect(JSON.parse(task.target_json!)).toEqual({ type: 'merge_request', iid: MR_IID, headSha: baseSha });
      expect(JSON.parse(task.project_snapshot_json!)).toMatchObject({ gitlab_id: project.gitlab_id, reviewProjectRef: registered });
      expect(codeHost.calls[0]).toMatchObject({ method: 'mergeRequest', projectRef: registered, iid: MR_IID });
      expect(codeHost.calls.every(call => call.projectRef === registered)).toBe(true);

      const moved = await postReview(opened, 'explicit-head', { reviewTarget, mergeRequestIid: MR_IID,
        target: { type: 'merge_request', iid: MR_IID, headSha: PLACEHOLDER_SHA } });
      expect(moved.statusCode).toBe(409);
      expect(opened.cp.store.taskByRequest('explicit-head')).toBeUndefined();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects cross-repository, cross-provider and unverifiable HTTP requests before contacting the code host', async () => {
    const { opened, codeHost } = await openReview(sha => reviewReport(sha, TWO_FINDINGS));
    try {
      const project = opened.cp.store.mustProject('prj_demo');
      await opened.cp.updateProject(project.id, { expectedVersion: project.version, codeHostKind: 'gitlab', remoteProjectRef: 'Group/Service' }, 'bind-repository');
      for (const [provider, repository] of [['gitlab', 'Group/Other'], ['gitlab', 'group/Service'], ['github', 'Group/Service']]) {
        const id = 'mismatch-' + provider + '-' + repository;
        const response = await postReview(opened, id, { workKind: 'review', mergeRequestIid: MR_IID, reviewTarget: { provider, repository, iid: MR_IID } });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('review_target_repository_mismatch');
        expect(response.body).not.toContain(repository);
        expect(opened.cp.store.taskByRequest(id)).toBeUndefined();
      }
      await opened.cp.updateProject(project.id, { expectedVersion: opened.cp.store.mustProject(project.id).version, remoteProjectRef: null }, 'clear-repository');
      const response = await postReview(opened, 'unverifiable', { reviewTarget: { provider: 'gitlab', repository: 'Group/Service', iid: MR_IID } });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('review_target_unverifiable');
      expect(opened.cp.store.taskByRequest('unverifiable')).toBeUndefined();
      expect(codeHost.calls).toEqual([]);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps number-only HTTP reviews working on legacy projects without a registered repository', async () => {
    const { opened, codeHost, baseSha } = await openReview(sha => reviewReport(sha, TWO_FINDINGS));
    try {
      const response = await postReview(opened, 'number-only', { workKind: 'review', mergeRequestIid: MR_IID });
      expect(response.statusCode).toBe(201);
      expect(opened.cp.store.mustTask(response.json().task.id).base_sha).toBe(baseSha);
      expect(codeHost.calls[0]).toMatchObject({ method: 'mergeRequest', projectRef: 'prj_demo', iid: MR_IID });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});

function reviewConfiguration(): CompiledEmployeeConfiguration {
  return { template: {
    capabilityCeiling: ['read_code', 'submit_report', 'comment_mr'],
    toolCeiling: ['starmate_read_file', 'starmate_list_dir', 'starmate_search_text', 'starmate_write_file', 'starmate_exec',
      'starmate_run_command', 'starmate_finish'],
  } } as unknown as CompiledEmployeeConfiguration;
}

function reviewContext(): AttemptContext {
  return { nodeType: 'execute', epoch: 1, fence: () => undefined, cwd: null, home: null,
    snapshot: { taskKind: 'review', workKind: 'review', planConfirmed: true, allowedPaths: [], answers: [],
      delivery: 'report', publicNumber: 'W-1' } } as unknown as AttemptContext;
}

describe('V6 评审工作项（AC-V3-08）', () => {
  it('评审完成：仓库零写入、意见以员工账号发出、没有通过和合并动作', async () => {
    const { opened, codeHost, employeeId, baseSha, createReview } = await openReview((sha) => reviewReport(sha, TWO_FINDINGS));
    try {
      const { taskId } = await createReview('req-review');
      const task = opened.cp.store.mustTask(taskId);
      expect(task.state).toBe('done');
      expect(opened.cp.store.latestEvidence(taskId)).toMatchObject({ passed: 1, range_check: 'pass' });
      // 意见以该员工账号发出，且只发一次。
      expect(codeHost.writeCalls).toBe(2);
      const postCalls = codeHost.calls.filter((call) => call.method === 'postReview');
      expect(postCalls).toHaveLength(1);
      expect(postCalls[0]).toMatchObject({ iid: MR_IID, account: employeeId });
      // key 由平台按内容重算，不是模型自报的 finding id。
      expect(postCalls[0]!.keys).toHaveLength(2);
      expect(postCalls[0]!.keys!.every((key) => /^[0-9a-f]{64}$/.test(key))).toBe(true);
      expect(opened.cp.store.v3.mrComments(taskId, 1)).toHaveLength(2);
      const published = opened.cp.store.eventsAfter(taskId, 0).find(event => event.type === 'review.published');
      const receipt = JSON.parse(published!.payload_json);
      expect(receipt).toMatchObject({ comments: 2, summary: expect.stringContaining('模拟') });
      expect(receipt).not.toHaveProperty('evidenceId');
      // 没有“通过评审”“合并”“改源分支”的能力或调用。
      expect(codeHost.calls.every((call) => ['mergeRequest', 'mergeRequestDiff', 'recentChanges', 'issue', 'postReview', 'listOwnNotes'].includes(call.method))).toBe(true);
      expect(codeHost.mergeRequestState('prj_demo', MR_IID)).toBe('opened');
      // 仓库写入数为 0：目标仓库工作树干净、HEAD 未变。
      const project = opened.cp.store.mustProject('prj_demo');
      const home = `${project.repo_path}-home`;
      expect(gitOk(project.repo_path, ['status', '--porcelain'], home)).toBe('');
      expect(gitOk(project.repo_path, ['rev-parse', 'HEAD'], home)).toBe(baseSha);
      // 报告已按内容重算 key 并落盘。
      const artifact = opened.cp.store.artifacts(taskId).find((item) => item.kind === 'report')!;
      const report = JSON.parse(artifact.data_json) as ReviewReport;
      expect(report.findings.map((finding) => finding.level).sort()).toEqual(['blocking', 'suggestion']);
      expect(report.findings.every((finding) => /^[0-9a-f]{64}$/.test(finding.key ?? ''))).toBe(true);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('不存在的行号被拒并可在同一回合修正，最终只发一次意见', async () => {
    const { opened, codeHost, runtime, createReview } = await openReview((sha, attempt) =>
      attempt === 0 ? reviewReport(sha, TWO_FINDINGS, 99) : reviewReport(sha, TWO_FINDINGS));
    try {
      const { taskId } = await createReview('req-review-fix');
      expect(runtime.attempts).toBe(2);
      expect(opened.cp.store.mustTask(taskId).state).toBe('done');
      expect(codeHost.writeCalls).toBe(2);
      expect(opened.cp.store.v3.mrComments(taskId, 1)).toHaveLength(2);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('评论结果不明时进入发布待核对，只读回读后只补缺失、不重复', async () => {
    const { opened, codeHost, createReview } = await openReview((sha) => reviewReport(sha, TWO_FINDINGS));
    try {
      codeHost.failNextPostReview('unknown_after_post');
      const { taskId } = await createReview('req-review-unknown');
      const waiting = opened.cp.store.mustTask(taskId);
      expect(waiting).toMatchObject({ state: 'waiting', wait_reason: 'publish' });
      // 远端已写入两条，但平台记录尚未落库。
      expect(codeHost.writeCalls).toBe(2);
      expect(opened.cp.store.v3.mrComments(taskId, 1)).toHaveLength(0);

      const reconciled = await opened.cp.reconcilePublishSession(taskId, { expectedVersion: waiting.version }, 'review-reconcile');
      expect(reconciled.body.task.state).toBe('done');
      expect(codeHost.writeCalls).toBe(2);
      expect(opened.cp.store.v3.mrComments(taskId, 1)).toHaveLength(2);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('评审类只注册只读与提交工具：没有写入、命令执行', async () => {
    const names = runtimeTools(reviewContext(), reviewConfiguration()).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['starmate_read_file', 'starmate_list_dir', 'starmate_search_text', 'starmate_finish']));
    for (const forbidden of ['starmate_exec', 'starmate_write_file', 'starmate_run_command']) expect(names).not.toContain(forbidden);
  });

  it('令牌不出现在事件、审计和错误里', async () => {
    const { opened, codeHost, employeeId, createReview } = await openReview((sha) => reviewReport(sha, TWO_FINDINGS));
    process.env[`STARMATE_CODEHOST_TOKEN__${employeeId}`] = `glpat-${'a1B2c3D4e5'.repeat(3)}`;
    try {
      const { taskId } = await createReview('req-review-token');
      expect(codeHost.writeCalls).toBe(2);
      const transcript = JSON.stringify({
        events: opened.cp.store.eventsAfter(taskId, 0),
        audit: opened.cp.audit(taskId),
        comments: opened.cp.store.v3.mrComments(taskId, 1),
        calls: codeHost.calls,
      });
      expect(transcript).not.toContain(process.env[`STARMATE_CODEHOST_TOKEN__${employeeId}`]!);
      expect(transcript).not.toMatch(/glpat-/);
    } finally {
      delete process.env[`STARMATE_CODEHOST_TOKEN__${employeeId}`];
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});
