import { reviewLineIndex } from './review-lines';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import { extractReviewMarker } from './publish-description';
import { githubAppFromEnv, type GithubAppInstallation } from './github-app';

/**
 * 受控代码托管出口（技术方案 5.4）。评审工作项只通过它读 MR / Issue / 近期变更，
 * 并以员工账号发评论；接口本身不提供 approve、merge、reopen 或改源分支的方法，
 * 平台因此无法（也不应）实现“通过评审”。
 */
export interface CodeHostMergeRequest {
  iid: number;
  title: string;
  description: string | null;
  sourceBranch: string;
  targetBranch: string;
  /** 冻结的 MR 头提交；评审报告与评论位置都绑定它。 */
  headSha: string;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  author: string;
}

export interface CodeHostDiffFile {
  path: string;
  additions: number | null;
  deletions: number | null;
  patch: string;
  truncated: boolean;
}

export interface CodeHostRecentChange {
  /** 变更所在引用（一般是目标分支）。 */
  ref: string;
  title: string;
  mergedAt: string;
  sha: string;
}

export interface CodeHostIssue {
  iid: number;
  title: string;
  description: string;
  assignees: string[];
}

export interface CodeHostReviewNote {
  /** finding 的内容 key；同一 key 重复执行不产生重复评论。 */
  key: string;
  path: string;
  line: number;
  /** 正文末尾必须带 `<!-- starmate:W-…:v…:<key> -->` 去重标记。 */
  body: string;
}

export interface CodeHostPostedNote {
  key: string;
  noteId: string;
}

export interface CodeHostOwnNote {
  noteId: string;
  /** 从评论正文回读到的去重标记；平台评论之外的笔记不返回。 */
  marker: string;
}

export interface CodeHost {
  readonly mode: 'fake' | 'gitlab' | 'github';
  mergeRequest(projectRef: string, iid: number): Promise<CodeHostMergeRequest>;
  mergeRequestDiff(projectRef: string, iid: number): Promise<{ files: CodeHostDiffFile[] }>;
  recentChanges(projectRef: string, sinceIso: string): Promise<CodeHostRecentChange[]>;
  issue(projectRef: string, iid: number): Promise<CodeHostIssue>;
  /** 幂等：同一 key 已有远端评论时不再发，返回已有 noteId。 */
  postReview(projectRef: string, iid: number, headSha: string, notes: readonly CodeHostReviewNote[], account: string): Promise<CodeHostPostedNote[]>;
  /** 结果不明时回读自己的评论，按去重标记只补发缺失的。 */
  listOwnNotes(projectRef: string, iid: number, account: string): Promise<CodeHostOwnNote[]>;
  /**
   * 只读：提交是否在目标分支上可达（发布前核对，技术方案 7.4 第 1 条）。
   * 返回 `false` 表示确认不可达；“查询不了”必须抛结果不明，不能当作不可达。
   */
  commitReachable(projectRef: string, ref: string, sha: string): Promise<boolean>;
}

/** 结果不明：写操作可能已到达远端，必须先只读核对，不能盲目重试。 */
export function codeHostUnknownOutcome(operation: string): RdError {
  return new RdError(ErrorCodes.conflict, '代码托管结果尚未确认，需要先核对远端状态', { outcome: 'unknown', operation });
}

function mrKey(projectRef: string, iid: number): string {
  return `${projectRef}:${iid}`;
}

function notFound(iid: number): RdError {
  return new RdError(ErrorCodes.not_found, '代码托管对象不存在', { iid });
}

export type FakeCodeHostFailure = 'unknown_before_post' | 'unknown_after_post';

export interface FakeCodeHostCall {
  method: 'mergeRequest' | 'mergeRequestDiff' | 'recentChanges' | 'issue' | 'postReview' | 'listOwnNotes' | 'commitReachable';
  projectRef: string;
  iid?: number;
  account?: string;
  keys?: string[];
}

/** 以 `${projectRef}:${iid}` 为键的预置远端数据。 */
export interface FakeCodeHostOptions {
  mergeRequests?: Record<string, CodeHostMergeRequest>;
  diffs?: Record<string, CodeHostDiffFile[]>;
  issues?: Record<string, CodeHostIssue>;
  recentChanges?: CodeHostRecentChange[];
  /** `${projectRef}:${ref}` → 分支头提交；发布前核对用。 */
  branchHeads?: Record<string, string>;
}

interface FakeNote extends CodeHostReviewNote {
  noteId: string;
  projectRef: string;
  iid: number;
  account: string;
}

/**
 * 模拟代码托管：不启动真实进程、不发网络请求；记录调用日志（不含令牌与响应正文），
 * 可注入“结果不明”，并按去重标记实现评论幂等。
 */
export class FakeCodeHost implements CodeHost {
  readonly mode = 'fake' as const;
  readonly calls: FakeCodeHostCall[] = [];
  private readonly mergeRequests = new Map<string, CodeHostMergeRequest>();
  private readonly diffs = new Map<string, CodeHostDiffFile[]>();
  private readonly issues = new Map<string, CodeHostIssue>();
  private recent: CodeHostRecentChange[];
  private readonly branchHeads = new Map<string, string>();
  private readonly notes: FakeNote[] = [];
  private failure: FakeCodeHostFailure | null = null;
  private seq = 1000;

  constructor(options: FakeCodeHostOptions = {}) {
    for (const [key, mergeRequest] of Object.entries(options.mergeRequests ?? {})) this.mergeRequests.set(key, { ...mergeRequest });
    for (const [key, files] of Object.entries(options.diffs ?? {})) this.diffs.set(key, files.map((file) => ({ ...file })));
    for (const [key, issue] of Object.entries(options.issues ?? {})) this.issues.set(key, { ...issue, assignees: [...issue.assignees] });
    this.recent = [...(options.recentChanges ?? [])];
    for (const [key, sha] of Object.entries(options.branchHeads ?? {})) this.branchHeads.set(key, sha);
  }

  /** 实际写入的评论数；重复 key 不增加。 */
  get writeCalls(): number { return this.notes.length; }

  /** 注入一次“结果不明”的评论发布；两种模式都只生效一次。 */
  failNextPostReview(failure: FakeCodeHostFailure): void { this.failure = failure; }

  /** 模拟 MR 有了新提交（旧评审的头提交因此失效）。 */
  setHeadSha(projectRef: string, iid: number, sha: string): void {
    const mergeRequest = this.mustMergeRequest(projectRef, iid);
    mergeRequest.headSha = sha;
  }

  mergeRequestState(projectRef: string, iid: number): CodeHostMergeRequest['state'] {
    return this.mustMergeRequest(projectRef, iid).state;
  }

  notesFor(projectRef: string, iid: number): CodeHostReviewNote[] {
    return this.notes.filter((note) => note.projectRef === projectRef && note.iid === iid)
      .map(({ key, path, line, body }) => ({ key, path, line, body }));
  }

  private mustMergeRequest(projectRef: string, iid: number): CodeHostMergeRequest {
    const mergeRequest = this.mergeRequests.get(mrKey(projectRef, iid));
    if (!mergeRequest) throw notFound(iid);
    return mergeRequest;
  }

  async mergeRequest(projectRef: string, iid: number): Promise<CodeHostMergeRequest> {
    this.calls.push({ method: 'mergeRequest', projectRef, iid });
    return { ...this.mustMergeRequest(projectRef, iid) };
  }

  async mergeRequestDiff(projectRef: string, iid: number): Promise<{ files: CodeHostDiffFile[] }> {
    this.calls.push({ method: 'mergeRequestDiff', projectRef, iid });
    this.mustMergeRequest(projectRef, iid);
    return { files: (this.diffs.get(mrKey(projectRef, iid)) ?? []).map((file) => ({ ...file })) };
  }

  async recentChanges(projectRef: string, sinceIso: string): Promise<CodeHostRecentChange[]> {
    this.calls.push({ method: 'recentChanges', projectRef });
    return this.recent
      .filter((change) => change.mergedAt >= sinceIso)
      .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
      .map((change) => ({ ...change }));
  }

  async issue(projectRef: string, iid: number): Promise<CodeHostIssue> {
    this.calls.push({ method: 'issue', projectRef, iid });
    const issue = this.issues.get(mrKey(projectRef, iid));
    if (!issue) throw notFound(iid);
    return { ...issue, assignees: [...issue.assignees] };
  }

  async postReview(
    projectRef: string, iid: number, headSha: string, notes: readonly CodeHostReviewNote[], account: string,
  ): Promise<CodeHostPostedNote[]> {
    this.calls.push({ method: 'postReview', projectRef, iid, account, keys: notes.map((note) => note.key) });
    const mergeRequest = this.mustMergeRequest(projectRef, iid);
    if (mergeRequest.headSha !== headSha) {
      throw new RdError(ErrorCodes.conflict, 'MR 头提交已变化，评审评论位置已失效', { iid });
    }
    if (this.failure === 'unknown_before_post') {
      this.failure = null;
      throw codeHostUnknownOutcome('post_review');
    }
    const posted: CodeHostPostedNote[] = [];
    for (const note of notes) {
      if (!extractReviewMarker(note.body)) throw new RdError(ErrorCodes.validation, '评审评论缺少去重标记', { key: note.key });
      const existing = this.notes.find((item) => item.projectRef === projectRef && item.iid === iid && item.key === note.key);
      if (existing) {
        posted.push({ key: note.key, noteId: existing.noteId });
        continue;
      }
      const noteId = `note_${++this.seq}`;
      this.notes.push({ ...note, noteId, projectRef, iid, account });
      posted.push({ key: note.key, noteId });
    }
    if (this.failure === 'unknown_after_post') {
      this.failure = null;
      throw codeHostUnknownOutcome('post_review');
    }
    return posted;
  }

  async listOwnNotes(projectRef: string, iid: number, account: string): Promise<CodeHostOwnNote[]> {
    this.calls.push({ method: 'listOwnNotes', projectRef, iid, account });
    this.mustMergeRequest(projectRef, iid);
    return this.notes
      .filter((note) => note.projectRef === projectRef && note.iid === iid && note.account === account)
      .map((note) => ({ noteId: note.noteId, marker: extractReviewMarker(note.body) ?? '' }))
      .filter((note) => note.marker !== '');
  }

  /** 模拟分支头：发布前核对“提交在目标分支上可达”。 */
  setBranchHead(projectRef: string, ref: string, sha: string): void {
    this.branchHeads.set(`${projectRef}:${ref}`, sha);
  }

  async commitReachable(projectRef: string, ref: string, sha: string): Promise<boolean> {
    this.calls.push({ method: 'commitReachable', projectRef });
    // 分支头就是该提交，或者该提交已作为变更合入该分支，都算可达。
    if (this.branchHeads.get(`${projectRef}:${ref}`) === sha) return true;
    return this.recent.some((change) => change.ref === ref && change.sha === sha);
  }
}

export interface GitlabCodeHostOptions {
  /** 形如 `https://gitlab.example.com`；凭证只来自服务端环境变量。 */
  baseUrl: string;
  /** 读接口（MR / diff / Issue / 近期变更）使用的服务账号标识。 */
  serviceAccount?: string;
  /** 账号标识 → 令牌；默认从 `STARMATE_CODEHOST_TOKEN__<账号标识>` 读取。 */
  tokens?: Record<string, string>;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据', { field });
  }
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const MERGE_REQUEST_STATES = ['opened', 'closed', 'merged', 'locked'] as const;

function parseMergeRequest(value: unknown): CodeHostMergeRequest {
  const raw = record(value);
  const iid = raw.iid;
  if (typeof iid !== 'number' || !Number.isInteger(iid) || iid <= 0) throw new RdError(ErrorCodes.conflict, '代码托管返回无效 MR');
  const state = raw.state ?? 'opened';
  if (typeof state !== 'string' || !(MERGE_REQUEST_STATES as readonly string[]).includes(state)) {
    throw new RdError(ErrorCodes.conflict, '代码托管返回无效 MR');
  }
  const headSha = requireString(raw.sha, 'sha');
  if (!/^[0-9a-f]{40,64}$/.test(headSha)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效 MR');
  const author = raw.author;
  return {
    iid,
    title: requireString(raw.title, 'title'),
    description: optionalString(raw.description),
    sourceBranch: requireString(raw.source_branch, 'source_branch'),
    targetBranch: requireString(raw.target_branch, 'target_branch'),
    headSha,
    state: state as CodeHostMergeRequest['state'],
    author: author && typeof author === 'object' && typeof (author as Record<string, unknown>).username === 'string'
      ? (author as Record<string, unknown>).username as string : '',
  };
}

function parseNote(value: unknown): { noteId: string; body: string; author: string } {
  const raw = record(value);
  const id = raw.id;
  if (typeof id !== 'number' && typeof id !== 'string') throw new RdError(ErrorCodes.conflict, '代码托管返回无效评论');
  const author = raw.author;
  return {
    noteId: String(id),
    body: requireString(raw.body, 'body'),
    author: author && typeof author === 'object' && typeof (author as Record<string, unknown>).username === 'string'
      ? (author as Record<string, unknown>).username as string : '',
  };
}

/** 从 unified diff 统计新增/删除行数（不把 `+++` / `---` 文件头算作改动）。 */
export function diffLineCounts(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}

/**
 * GitLab 代码托管适配（只实现，不发真实请求；单测用录制响应）。
 * 只暴露读取与评论接口；没有 approve / merge / reopen / 改源分支的调用路径。
 */
export class GitlabCodeHost implements CodeHost {
  readonly mode = 'gitlab' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly callLog: string[] = [];

  constructor(private readonly options: GitlabCodeHostOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** 只记录方法与 URL；不含请求头、令牌与响应正文。 */
  get calls(): readonly string[] { return [...this.callLog]; }

  private token(account: string | undefined): string {
    const identifier = account ?? this.options.serviceAccount;
    if (!identifier) throw new RdError(ErrorCodes.not_ready, '代码托管账号未绑定', { reason: 'code_host_account_unbound' });
    const token = this.options.tokens?.[identifier] ?? process.env[`STARMATE_CODEHOST_TOKEN__${identifier}`];
    if (!token) {
      throw new RdError(ErrorCodes.not_ready, '代码托管账号未绑定', { account: identifier.slice(0, 100), reason: 'code_host_account_unbound' });
    }
    return token;
  }

  private async request<T>(path: string, account: string | undefined, init: { method?: 'GET' | 'POST'; body?: unknown } = {}): Promise<T> {
    const token = this.token(account);
    const method = init.method ?? 'GET';
    const url = `${this.options.baseUrl.replace(/\/$/, '')}/api/v4${path}`;
    this.callLog.push(`${method} ${url}`);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000),
      });
    } catch {
      throw codeHostUnknownOutcome('request');
    }
    if (response.status === 404) throw new RdError(ErrorCodes.not_found, '代码托管对象不存在');
    if (response.status === 401 || response.status === 403) throw new RdError(ErrorCodes.unauthorized_action, '代码托管账号无权执行该操作');
    if (!response.ok) {
      if (response.status >= 500 || [408, 409, 429].includes(response.status)) throw codeHostUnknownOutcome('request');
      throw new RdError(ErrorCodes.conflict, '代码托管请求被拒绝', { outcome: 'rejected', status: response.status });
    }
    try {
      return await response.json() as T;
    } catch {
      throw codeHostUnknownOutcome('response');
    }
  }

  private projectPath(projectRef: string): string {
    return `/projects/${encodeURIComponent(projectRef)}`;
  }

  async mergeRequest(projectRef: string, iid: number): Promise<CodeHostMergeRequest> {
    return parseMergeRequest(await this.request(`${this.projectPath(projectRef)}/merge_requests/${iid}`, undefined));
  }

  async mergeRequestDiff(projectRef: string, iid: number): Promise<{ files: CodeHostDiffFile[] }> {
    const raw = record(await this.request(`${this.projectPath(projectRef)}/merge_requests/${iid}/changes`, undefined));
    const changes = Array.isArray(raw.changes) ? raw.changes : [];
    return {
      files: changes.map((change) => {
        const file = record(change);
        const patch = typeof file.diff === 'string' ? file.diff : '';
        return {
          path: requireString(file.new_path ?? file.old_path, 'path'),
          ...diffLineCounts(patch),
          patch,
          truncated: typeof file.diff !== 'string',
        };
      }),
    };
  }

  async recentChanges(projectRef: string, sinceIso: string): Promise<CodeHostRecentChange[]> {
    const raw = await this.request<unknown>(`${this.projectPath(projectRef)}/merge_requests?state=merged&updated_after=${encodeURIComponent(sinceIso)}&per_page=100`, undefined);
    if (!Array.isArray(raw)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
    return raw.map((value) => {
      const mergeRequest = record(value);
      const sha = requireString(mergeRequest.merge_commit_sha ?? mergeRequest.sha, 'sha');
      if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
      return {
        ref: requireString(mergeRequest.target_branch ?? mergeRequest.source_branch, 'ref'),
        title: requireString(mergeRequest.title, 'title'),
        mergedAt: requireString(mergeRequest.merged_at, 'merged_at'),
        sha,
      };
    });
  }

  async issue(projectRef: string, iid: number): Promise<CodeHostIssue> {
    const raw = record(await this.request(`${this.projectPath(projectRef)}/issues/${iid}`, undefined));
    const assignees = Array.isArray(raw.assignees) ? raw.assignees : [];
    return {
      iid: typeof raw.iid === 'number' && Number.isInteger(raw.iid) && raw.iid > 0 ? raw.iid : iid,
      title: requireString(raw.title, 'title'),
      description: optionalString(raw.description) ?? '',
      assignees: assignees
        .map((value) => record(value).username)
        .filter((value): value is string => typeof value === 'string' && value !== ''),
    };
  }

  async listOwnNotes(projectRef: string, iid: number, account: string): Promise<CodeHostOwnNote[]> {
    const raw = await this.request<unknown>(`${this.projectPath(projectRef)}/merge_requests/${iid}/notes?per_page=100&sort=asc`, account);
    if (!Array.isArray(raw)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
    return raw.map(parseNote)
      .filter((note) => note.author === account)
      .map((note) => ({ noteId: note.noteId, marker: extractReviewMarker(note.body) ?? '' }))
      .filter((note) => note.marker !== '');
  }

  async postReview(
    projectRef: string, iid: number, headSha: string, notes: readonly CodeHostReviewNote[], account: string,
  ): Promise<CodeHostPostedNote[]> {
    const mergeRequest = await this.mergeRequest(projectRef, iid);
    if (mergeRequest.headSha !== headSha) {
      throw new RdError(ErrorCodes.conflict, 'MR 头提交已变化，评审评论位置已失效', { iid });
    }
    const existingMarkers = new Map((await this.listOwnNotes(projectRef, iid, account)).map((note) => [note.marker, note.noteId]));
    const posted: CodeHostPostedNote[] = [];
    for (const note of notes) {
      const marker = extractReviewMarker(note.body) ?? '';
      if (marker === '') throw new RdError(ErrorCodes.validation, '评审评论缺少去重标记', { key: note.key });
      const existingId = existingMarkers.get(marker);
      if (existingId !== undefined) {
        posted.push({ key: note.key, noteId: existingId });
        continue;
      }
      const created = parseNote(await this.request(`${this.projectPath(projectRef)}/merge_requests/${iid}/notes`, account, {
        method: 'POST',
        body: {
          body: note.body,
          position: {
            base_sha: headSha, start_sha: headSha, head_sha: headSha,
            position_type: 'text', new_path: note.path, new_line: note.line,
          },
        },
      }));
      posted.push({ key: note.key, noteId: created.noteId });
    }
    return posted;
  }

  /** GitLab 只读：`GET /repository/commits/:sha/refs?type=branch` 里是否包含目标分支。 */
  async commitReachable(projectRef: string, ref: string, sha: string): Promise<boolean> {
    if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new RdError(ErrorCodes.validation, '提交格式不正确');
    const raw = await this.request<unknown>(`${this.projectPath(projectRef)}/repository/commits/${encodeURIComponent(sha)}/refs?type=branch`, undefined);
    if (!Array.isArray(raw)) throw codeHostUnknownOutcome('commit_reachable');
    return raw.some((value) => {
      const item = record(value);
      return (item.type === undefined || item.type === 'branch') && item.name === ref;
    });
  }
}

export interface GithubCodeHostOptions {
  delegatedToken?: (write:boolean)=>Promise<string>;
  /** 默认 `https://api.github.com`；凭证只来自服务端环境变量。 */
  baseUrl?: string;
  serviceAccount?: string;
  tokens?: Record<string, string>;
  defaultToken?: string;
  installation?: Pick<GithubAppInstallation, 'repo' | 'token'>;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

/**
 * GitHub 代码托管受控适配：只读 PR / diff / Issue / 近期合并变更，并发幂等行级评审评论；
 * 无 approve、merge、reopen 或修改分支接口。
 */
export class GithubCodeHost implements CodeHost {
  readonly mode = 'github' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly callLog: string[] = [];

  constructor(private readonly options: GithubCodeHostOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  }

  get calls(): readonly string[] { return [...this.callLog]; }

  private token(account: string | undefined): string {
    const identifier = account ?? this.options.serviceAccount;
    const byAccount = identifier ? (this.options.tokens?.[identifier] ?? process.env[`STARMATE_CODEHOST_TOKEN__${identifier}`] ?? process.env[`STARMATE_CODEHOST_TOKEN__${identifier.toUpperCase()}`]) : undefined;
    const token = byAccount ?? (this.options.installation ? undefined : this.options.defaultToken ?? process.env.GITHUB_TOKEN?.trim());
    if (!token) {
      throw new RdError(ErrorCodes.not_ready, '代码托管账号未绑定', { account: identifier ? identifier.slice(0, 100) : null, reason: 'code_host_account_unbound' });
    }
    return token;
  }

  private repoPath(projectRef: string): string {
    const parts = projectRef.trim().split('/').filter(Boolean);
    if (parts.length !== 2) throw new RdError(ErrorCodes.validation, 'GitHub 项目引用必须为 owner/repo');
    if (this.options.installation && parts.join('/').toLowerCase() !== this.options.installation.repo.toLowerCase()) {
      throw new RdError(ErrorCodes.unauthorized_action, 'GitHub App 授权仓库不匹配');
    }
    return `/repos/${encodeURIComponent(parts[0]!)}/${encodeURIComponent(parts[1]!)}`;
  }

  private async request<T>(path: string, account: string | undefined, init: { method?: 'GET' | 'POST'; body?: unknown } = {}): Promise<T> {
    const token = this.options.delegatedToken ? await this.options.delegatedToken(init.method==='POST') : this.options.installation && account === undefined && init.method !== 'POST'
      ? await this.options.installation.token() : this.token(account);
    const method = init.method ?? 'GET';
    const url = `${this.baseUrl}${path}`;
    this.callLog.push(`${method} ${url}`);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000),
      });
    } catch {
      throw codeHostUnknownOutcome('request');
    }
    if (response.status === 404) throw new RdError(ErrorCodes.not_found, '代码托管对象不存在');
    if (response.status === 401 || response.status === 403) throw new RdError(ErrorCodes.unauthorized_action, '代码托管账号无权执行该操作');
    if (!response.ok) {
      if (response.status >= 500 || [408, 409, 429].includes(response.status)) throw codeHostUnknownOutcome('request');
      throw new RdError(ErrorCodes.conflict, '代码托管请求被拒绝', { outcome: 'rejected', status: response.status });
    }
    try {
      return await response.json() as T;
    } catch {
      throw codeHostUnknownOutcome('response');
    }
  }

  async mergeRequest(projectRef: string, iid: number): Promise<CodeHostMergeRequest> {
    const raw = record(await this.request(`${this.repoPath(projectRef)}/pulls/${iid}`, undefined));
    const head = record(raw.head);
    const base = record(raw.base);
    const user = raw.user && typeof raw.user === 'object' ? record(raw.user) : {};
    const headSha = requireString(head.sha, 'head.sha');
    if (!/^[0-9a-f]{40,64}$/.test(headSha)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效 PR');
    const state: CodeHostMergeRequest['state'] = raw.merged_at ? 'merged'
      : raw.locked && raw.state === 'closed' ? 'locked'
        : raw.state === 'closed' ? 'closed' : 'opened';
    return {
      iid: typeof raw.number === 'number' ? raw.number : iid,
      title: requireString(raw.title, 'title'),
      description: optionalString(raw.body),
      sourceBranch: requireString(head.ref, 'head.ref'),
      targetBranch: requireString(base.ref, 'base.ref'),
      headSha,
      state,
      author: typeof user.login === 'string' ? user.login : '',
    };
  }

  async mergeRequestDiff(projectRef: string, iid: number): Promise<{ files: CodeHostDiffFile[] }> {
    const raw = await this.request<unknown>(`${this.repoPath(projectRef)}/pulls/${iid}/files?per_page=100`, undefined);
    if (!Array.isArray(raw)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
    return {
      files: raw.map((entry) => {
        const file = record(entry);
        const patch = typeof file.patch === 'string' ? file.patch : '';
        return {
          path: requireString(file.filename, 'filename'),
          additions: typeof file.additions === 'number' ? file.additions : diffLineCounts(patch).additions,
          deletions: typeof file.deletions === 'number' ? file.deletions : diffLineCounts(patch).deletions,
          patch,
          truncated: typeof file.patch !== 'string',
        };
      }),
    };
  }

  async recentChanges(projectRef: string, sinceIso: string): Promise<CodeHostRecentChange[]> {
    const raw = await this.request<unknown>(`${this.repoPath(projectRef)}/pulls?state=closed&sort=updated&direction=desc&per_page=50`, undefined);
    if (!Array.isArray(raw)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
    return raw.flatMap((entry) => {
      const pr = record(entry);
      if (typeof pr.merged_at !== 'string' || pr.merged_at < sinceIso) return [];
      const sha = optionalString(pr.merge_commit_sha) ?? optionalString(record(pr.head ?? {}).sha);
      const base = record(pr.base ?? {});
      if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) return [];
      return [{
        ref: requireString(base.ref, 'base.ref'),
        title: requireString(pr.title, 'title'),
        mergedAt: pr.merged_at,
        sha,
      }];
    });
  }

  async issue(projectRef: string, iid: number): Promise<CodeHostIssue> {
    const raw = record(await this.request(`${this.repoPath(projectRef)}/issues/${iid}`, undefined));
    const assignees = Array.isArray(raw.assignees) ? raw.assignees : [];
    return {
      iid: typeof raw.number === 'number' ? raw.number : iid,
      title: requireString(raw.title, 'title'),
      description: optionalString(raw.body) ?? '',
      assignees: assignees.map((v) => record(v).login).filter((v): v is string => typeof v === 'string' && v !== ''),
    };
  }

  async listOwnNotes(projectRef: string, iid: number, account: string): Promise<CodeHostOwnNote[]> {
    const raw = await this.request<unknown>(`${this.repoPath(projectRef)}/pulls/${iid}/comments?per_page=100`, account);
    if (!Array.isArray(raw)) throw new RdError(ErrorCodes.conflict, '代码托管返回无效数据');
    return raw.flatMap((entry) => {
      const item = record(entry);
      const body = optionalString(item.body) ?? '';
      const marker = extractReviewMarker(body);
      if (!marker) return [];
      const user = item.user && typeof item.user === 'object' ? record(item.user) : {};
      if (account && typeof user.login === 'string' && user.login !== account) return [];
      return [{ noteId: String(item.id ?? ''), marker }].filter((n) => n.noteId !== '');
    });
  }

  async postReview(projectRef: string, iid: number, headSha: string, notes: readonly CodeHostReviewNote[], account: string): Promise<CodeHostPostedNote[]> {
    const pr = await this.mergeRequest(projectRef, iid);
    if (pr.headSha !== headSha) throw new RdError(ErrorCodes.conflict, 'PR 头提交已变化，评审评论位置已失效', { iid });
    const existingMarkers = new Map((await this.listOwnNotes(projectRef, iid, account)).map((note) => [note.marker, note.noteId]));
    // Check the entire batch before the first irreversible comment. Already posted markers remain idempotent.
    const pending=notes.filter(note=>{
      const marker=extractReviewMarker(note.body);
      if (!marker) throw new RdError(ErrorCodes.validation, '评审评论缺少去重标记', { key: note.key });
      return !existingMarkers.has(marker);
    });
    if (pending.length) {
      const visible=reviewLineIndex((await this.mergeRequestDiff(projectRef,iid)).files);
      if (pending.some(note=>!visible(note.path,note.line))) {
        throw new RdError(ErrorCodes.validation,'评审位置不在当前 PR 差异中，请重新核对意见', {reason:'review_line_outside_diff'});
      }
      if ((await this.mergeRequest(projectRef,iid)).headSha!==headSha) throw new RdError(ErrorCodes.conflict,'PR 头提交已变化，评审评论位置已失效', { iid });
    }
    const posted: CodeHostPostedNote[] = [];
    for (const note of notes) {
      const marker = extractReviewMarker(note.body) ?? '';
      if (!marker) throw new RdError(ErrorCodes.validation, '评审评论缺少去重标记', { key: note.key });
      const existingId = existingMarkers.get(marker);
      if (existingId !== undefined) {
        posted.push({ key: note.key, noteId: existingId });
        continue;
      }
      const created = record(await this.request(`${this.repoPath(projectRef)}/pulls/${iid}/comments`, account, {
        method: 'POST',
        body: { body: note.body, commit_id: headSha, path: note.path, line: note.line, side: 'RIGHT' },
      }));
      posted.push({ key: note.key, noteId: String(created.id ?? '') });
    }
    return posted;
  }

  async commitReachable(projectRef: string, ref: string, sha: string): Promise<boolean> {
    if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new RdError(ErrorCodes.validation, '提交格式不正确');
    try {
      const raw = record(await this.request(`${this.repoPath(projectRef)}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(ref)}`, undefined));
      return raw.status === 'ahead' || raw.status === 'identical';
    } catch (error) {
      if (error instanceof RdError && error.code === ErrorCodes.not_found) return false;
      throw error;
    }
  }
}

export function codeHostFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): CodeHost | undefined {
  const mode = env.STARMATE_CODEHOST?.trim() || (env.STARMATE_PUBLISHER === 'github' ? 'github' : env.STARMATE_PUBLISHER === 'gitlab' ? 'gitlab' : '');
  if (mode === 'github') {
    const defaultToken = env.GITHUB_TOKEN?.trim();
    const baseUrl = env.GITHUB_BASE_URL?.trim() || 'https://api.github.com';
    const installation = githubAppFromEnv(env, fetchImpl);
    if (!installation && !defaultToken && !Object.keys(env).some((k) => k.startsWith('STARMATE_CODEHOST_TOKEN__') && env[k]?.trim())) return undefined;
    return new GithubCodeHost({ baseUrl, ...(installation ? { installation } : {}), ...(defaultToken ? { defaultToken } : {}), ...(fetchImpl ? { fetchImpl } : {}) });
  }
  if (mode === 'gitlab') {
    const baseUrl = env.GITLAB_BASE_URL?.trim();
    const defaultToken = env.GITLAB_TOKEN?.trim();
    if (!baseUrl) return undefined;
    return new GitlabCodeHost({
      baseUrl,
      ...(defaultToken ? { serviceAccount: 'default', tokens: { default: defaultToken } } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  return undefined;
}
