import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ErrorCodes, PublishObservation, RdError, assertTaskBranch, type DeliveryKind } from '@starmeta-ai/contracts/rd';
import { gitEnv } from './git';
import { workbenchPath } from './workbench-path';

export interface PublishRequest {
  taskId: string;
  publicNumber: string;
  branch: string;
  sha: string;
  title: string;
  description: string;
  delivery: DeliveryKind;
  targetBranch: string;
  previousReview?: { iid: number; url: string; sha: string };
  repoPath: string;
  cwd: string;
  guard?: () => void;
  signal?: AbortSignal;
}

export interface PublishResult { simulated: boolean; pushed: boolean; iid: number | null; url: string | null; sha: string }
export interface Publisher {
  readonly mode: 'fake' | 'gitlab' | 'github' | 'ezone';
  /** Matches the project registration and checkout to the actual transport selected at startup. */
  matchesRepository?(externalRef: string, checkoutOrigin: string): boolean;
  publish(req: PublishRequest): Promise<PublishResult>;
  /** Read-only remote observation used by R2 publish reconciliation; never mutates the remote. */
  inspect(req: PublishRequest): Promise<PublishObservation>;
}

function repositoryUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /%|\\/.test(url.pathname)) return;
    url.pathname = url.pathname.replace(/\/$/, '').replace(/\.git$/, '');
    return url;
  } catch { return undefined; }
}

export function assertRequest(req: PublishRequest) {
  assertTaskBranch(req.branch);
  if (req.branch !== `starmate/${req.publicNumber}`) throw new RdError(ErrorCodes.unauthorized_action, '分支不属于当前任务');
  if (req.delivery !== 'push' && req.delivery !== 'merge_request') throw new RdError(ErrorCodes.unauthorized_action, '计划未授权代码发布');
  if (!/^[0-9a-f]{40,64}$/.test(req.sha)) throw new RdError(ErrorCodes.validation, '发布必须指定完整的已验提交 SHA');
  checkFence(req);
}

function checkFence(req: PublishRequest) {
  if (req.signal?.aborted) throw new RdError(ErrorCodes.fenced, '发布已停止');
  req.guard?.();
}

function checkPreviousReview(req: PublishRequest, id: number | undefined, url: string | undefined): void {
  if (req.previousReview && (req.previousReview.iid !== id || req.previousReview.url !== url)) {
    throw new RdError(ErrorCodes.conflict, '原交付的评审记录已变化，需要重新核对');
  }
}

function checkPreviousHead(req: PublishRequest, sha: string | null): void {
  if (req.previousReview && sha !== req.previousReview.sha && sha !== req.sha) {
    throw new RdError(ErrorCodes.conflict, '远端分支与原交付不一致，需要重新核对');
  }
}

/** Fault injection modes for R2 publish-reconcile tests; every injected failure is one-shot. */
export type FakePublishFailure = 'unknown_before_push' | 'unknown_after_push' | 'unknown_after_mr';

interface FakeMr { iid: number; url: string; description: string | null; sha: string }

/** Branch identity remains stable while each delivered SHA updates its result. */
export class FakePublisher implements Publisher {
  readonly mode = 'fake' as const;
  private readonly results = new Map<string, PublishResult>();
  /** MR state as the fake remote would expose it through the read-only GitLab API. */
  private readonly mrs = new Map<string, FakeMr>();
  /** Remote branch heads, including pushes by someone else via `setRemoteBranch`. */
  private readonly remoteBranches = new Map<string, string>();
  private seq = 40;
  private nextFailure: FakePublishFailure | null = null;
  private writes = 0;

  /** Remote mutations this publisher actually performed; no-op publishes do not count. */
  get writeCalls(): number { return this.writes; }

  /** Simulate a concurrent writer: the remote branch head moves without a local write. */
  setRemoteBranch(branch: string, sha: string): void { this.remoteBranches.set(branch, sha); }

  /** Inject exactly one `outcome: 'unknown'` failure into the next valid publish call. */
  failNext(mode: FakePublishFailure): void { this.nextFailure = mode; }

  async publish(req: PublishRequest): Promise<PublishResult> {
    assertRequest(req);
    const failure = this.nextFailure;
    this.nextFailure = null;
    if (failure === 'unknown_before_push') throw unknownOutcome('push');
    const existing = this.results.get(req.branch);
    const remoteMr = this.mrs.get(req.branch);
    checkPreviousReview(req, remoteMr?.iid, remoteMr?.url);
    checkPreviousHead(req, this.remoteBranches.get(req.branch) ?? null);
    const needsMr = req.delivery === 'merge_request';
    const iid = remoteMr?.iid ?? existing?.iid ?? (needsMr ? ++this.seq : null);
    const url = remoteMr?.url ?? existing?.url ?? (needsMr ? `local://mrs/${encodeURIComponent(req.branch)}` : null);
    const created: PublishResult = { simulated: true, pushed: true, iid, url, sha: req.sha };
    checkFence(req);
    this.pushBranch(req.branch, req.sha);
    if (failure === 'unknown_after_push') throw unknownOutcome('push');
    if (needsMr && iid !== null && url !== null) {
      // `unknown_after_mr` models a remote MR whose SHA moved but whose description write was lost.
      const description = failure === 'unknown_after_mr' ? remoteMr?.description ?? null : req.description;
      this.writeMr(req.branch, { iid, url, description, sha: req.sha }, remoteMr);
      if (failure === 'unknown_after_mr') throw unknownOutcome(remoteMr ? 'update_mr' : 'create_mr');
    }
    this.results.set(req.branch, created);
    return { ...created };
  }

  /** 模拟远端由人合并（T19 测试与本地演示用）。 */
  readonly mergedBranches = new Set<string>();

  async inspect(req: PublishRequest): Promise<PublishObservation> {
    const mr = this.mrs.get(req.branch) ?? null;
    return {
      branchSha: this.remoteBranches.get(req.branch) ?? null,
      mr: mr ? { iid: mr.iid, url: mr.url, sha: mr.sha, description: mr.description, state: this.mergedBranches.has(req.branch) ? 'merged' : 'opened' } : null,
      multipleOpenMrs: false,
    };
  }

  get size(): number { return this.results.size; }
  get(branch: string): PublishResult | undefined { const item = this.results.get(branch); return item && { ...item }; }

  private pushBranch(branch: string, sha: string): void {
    if (this.remoteBranches.get(branch) === sha) return;
    this.remoteBranches.set(branch, sha);
    this.writes += 1;
  }

  private writeMr(branch: string, next: FakeMr, current: FakeMr | undefined): void {
    const changed = !current || current.sha !== next.sha || current.description !== next.description;
    this.mrs.set(branch, next);
    if (changed) this.writes += 1;
  }
}

export interface GitlabPublisherOptions {
  baseUrl: string; token: string; projectId: string; httpRemote: string;
  fetchImpl?: typeof fetch;
  pushImpl?: (req: PublishRequest) => Promise<void>;
  readRemoteSha?: (req: PublishRequest) => Promise<string | null>;
  requestTimeoutMs?: number;
  pushTimeoutMs?: number;
}

interface GitlabMr { iid: number; web_url: string; sha?: string; state?: string; source_branch?: string; target_branch?: string; description?: string }

function parseMr(value: unknown): GitlabMr {
  if (!value || typeof value !== 'object') throw new RdError(ErrorCodes.conflict, 'GitLab 返回无效 MR');
  const mr = value as Partial<GitlabMr>;
  if (!Number.isInteger(mr.iid) || (mr.iid ?? 0) <= 0 || typeof mr.web_url !== 'string' || !/^https?:\/\//.test(mr.web_url)) throw new RdError(ErrorCodes.conflict, 'GitLab 返回无效 MR');
  return mr as GitlabMr;
}

export function unknownOutcome(operation: string): RdError {
  return new RdError(ErrorCodes.conflict, '发布结果尚未确认，需要先核对远端状态', { outcome: 'unknown', operation });
}

const MR_STATES = ['opened', 'closed', 'merged', 'locked'] as const;
type MrState = (typeof MR_STATES)[number];

function isOpenMr(mr: GitlabMr): boolean { return !mr.state || mr.state === 'opened'; }

/** PublishObservation requires a known state; GitLab omits it for legacy opened MRs. */
function mrState(state: string | undefined): MrState {
  const value = state ?? 'opened';
  if (!(MR_STATES as readonly string[]).includes(value)) throw unknownOutcome('inspect');
  return value as MrState;
}

/** Only the service publisher holds GitLab credentials. It never merges or reopens MRs. */
export class GitlabPublisher implements Publisher {
  readonly mode = 'gitlab' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly pushImpl: (req: PublishRequest) => Promise<void>;
  private readonly projectUrl: string;

  matchesRepository(externalRef: string, checkoutOrigin: string): boolean {
    const push = repositoryUrl(this.options.httpRemote);
    const api = repositoryUrl(this.options.baseUrl);
    return externalRef === this.options.projectId && !!push && push.origin === api?.origin &&
      push.href === repositoryUrl(checkoutOrigin)?.href;
  }

  constructor(private readonly options: GitlabPublisherOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pushImpl = options.pushImpl ?? ((req) => pushWithAskpass(req, options));
    this.projectUrl = `${options.baseUrl.replace(/\/$/, '')}/api/v4/projects/${encodeURIComponent(options.projectId)}`;
  }

  private async api(path: string, req: PublishRequest, method = 'GET', body?: unknown): Promise<Response> {
    const write = method !== 'GET';
    const timeout = AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000);
    // A stopped write can still be reconciled by bounded read-only requests.
    const signal = write && req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
    return this.fetchImpl(`${this.projectUrl}${path}`, {
      method, headers: { 'PRIVATE-TOKEN': this.options.token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal, redirect: 'error',
    });
  }

  /** All task MRs regardless of state; the caller decides whether that is an error. */
  private async queryMrs(req: PublishRequest): Promise<GitlabMr[]> {
    const response = await this.api(`/merge_requests?state=all&source_branch=${encodeURIComponent(req.branch)}&target_branch=${encodeURIComponent(req.targetBranch)}`, req);
    if (!response.ok) throw new RdError(ErrorCodes.conflict, '查询已有 MR 失败');
    const json: unknown = await response.json();
    if (!Array.isArray(json)) throw new RdError(ErrorCodes.conflict, 'GitLab 返回无效 MR 列表');
    return json.map(parseMr).filter((mr) => (!mr.source_branch || mr.source_branch === req.branch) && (!mr.target_branch || mr.target_branch === req.targetBranch));
  }

  private async find(req: PublishRequest): Promise<GitlabMr | null> {
    const list = await this.queryMrs(req);
    const opened = list.filter(isOpenMr);
    if (opened.length > 1) throw new RdError(ErrorCodes.conflict, '发现多个任务 MR，需要人工核对');
    if (opened[0]) return opened[0];
    if (list.length) throw new RdError(ErrorCodes.conflict, '任务 MR 已关闭或合并，不能自动重新创建');
    return null;
  }

  private async branchSha(req: PublishRequest): Promise<string | null> {
    if (this.options.readRemoteSha) return this.options.readRemoteSha(req);
    const response = await this.api(`/repository/branches/${encodeURIComponent(req.branch)}`, req);
    if (response.status === 404) return null;
    if (!response.ok) throw unknownOutcome('read_branch');
    const json = await response.json() as { commit?: { id?: unknown } };
    if (typeof json.commit?.id !== 'string' || !/^[0-9a-f]{40,64}$/.test(json.commit.id)) throw unknownOutcome('read_branch');
    return json.commit.id;
  }

  /** GET-only snapshot for R2 reconcile; closed or multiple MRs are reported, never raised as write errors. */
  async inspect(req: PublishRequest): Promise<PublishObservation> {
    try {
      const branchSha = await this.branchSha(req);
      const list = await this.queryMrs(req);
      const opened = list.filter(isOpenMr);
      const relevant = opened[0] ?? list[0];
      const observation: PublishObservation = {
        branchSha,
        mr: relevant ? { iid: relevant.iid, url: relevant.web_url, sha: relevant.sha ?? null, description: relevant.description ?? null, state: mrState(relevant.state) } : null,
        multipleOpenMrs: opened.length > 1,
      };
      return PublishObservation.parse(observation);
    } catch {
      throw unknownOutcome('inspect');
    }
  }

  private async result(req: PublishRequest, value: GitlabMr, requireDescription = false): Promise<PublishResult> {
    let mr = value;
    if (mr.sha !== req.sha || (requireDescription && mr.description !== req.description)) {
      const response = await this.api(`/merge_requests/${mr.iid}`, req);
      if (!response.ok) throw unknownOutcome('verify_mr');
      mr = parseMr(await response.json());
    }
    if (mr.sha !== req.sha || (requireDescription && mr.description !== req.description)) throw unknownOutcome('verify_mr');
    if ((mr.source_branch && mr.source_branch !== req.branch) || (mr.target_branch && mr.target_branch !== req.targetBranch)) throw unknownOutcome('verify_mr');
    checkPreviousReview(req, mr.iid, mr.web_url);
    return { simulated: false, pushed: true, iid: mr.iid, url: mr.web_url, sha: mr.sha };
  }

  private async mutateMr(req: PublishRequest, current: GitlabMr | null): Promise<PublishResult> {
    const operation = current ? 'update_mr' : 'create_mr';
    const path = current ? `/merge_requests/${current.iid}` : '/merge_requests';
    const body = current ? { description: req.description } : { source_branch: req.branch, target_branch: req.targetBranch, title: req.title, description: req.description };
    // Keep the guard outside the unknown-result catch: a fenced call was never sent.
    checkFence(req);
    try {
      const response = await this.api(path, req, current ? 'PUT' : 'POST', body);
      if (!response.ok) {
        if (response.status < 500 && ![408, 409, 429].includes(response.status)) throw new RdError(ErrorCodes.conflict, `${current ? '更新' : '创建'} MR 被拒绝`, { outcome: 'rejected', operation, status: response.status });
        throw unknownOutcome(operation);
      }
      return await this.result(req, parseMr(await response.json()));
    } catch (error) {
      if (error instanceof RdError && (error.code === ErrorCodes.fenced || error.details?.outcome === 'rejected')) throw error;
      // A lost POST response must not lead to another create. Read the same branch first.
      try {
        const reconciled = await this.find(req);
        if (reconciled && (!current || current.iid === reconciled.iid)) return await this.result(req, reconciled, true);
      } catch { /* Preserve the unknown outcome, without leaking provider errors. */ }
      throw unknownOutcome(operation);
    }
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    assertRequest(req);
    let current: GitlabMr | null = null;
    try { if (req.delivery === 'merge_request') current = await this.find(req); }
    catch (error) { if (error instanceof RdError) throw error; throw new RdError(ErrorCodes.conflict, '查询已有 MR 失败'); }
    checkPreviousReview(req, current?.iid, current?.web_url);
    let remoteSha: string | null;
    try { remoteSha = await this.branchSha(req); } catch { throw unknownOutcome('read_branch'); }
    checkPreviousHead(req, remoteSha);
    if (remoteSha !== req.sha) {
      checkFence(req);
      try { await this.pushImpl(req); }
      catch (error) { if (error instanceof RdError && error.code === ErrorCodes.fenced) throw error; throw unknownOutcome('push'); }
      try { remoteSha = await this.branchSha(req); } catch { throw unknownOutcome('read_branch'); }
      if (remoteSha !== req.sha) throw unknownOutcome('verify_push');
    }
    if (req.delivery === 'push') return { simulated: false, pushed: true, iid: null, url: null, sha: req.sha };
    checkFence(req);
    return this.mutateMr(req, current);
  }
}

export async function pushWithAskpass(req: PublishRequest, options: { token: string; httpRemote: string; pushTimeoutMs?: number }, username = 'oauth2'): Promise<void> {
  assertRequest(req);
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,62}$/.test(username)) throw new RdError(ErrorCodes.validation,'Git 用户名无效');
  const home = mkdtempSync(join(tmpdir(), 'starmate-push-'));
  const askpass = join(home, 'askpass.sh');
  writeFileSync(askpass, `#!/bin/sh\ncase "$1" in\n*Username*) echo "${username}" ;;\n*) printf "%s" "$GITLAB_PUSH_TOKEN" ;;\nesac\n`, { mode: 0o700 });
  try {
    checkFence(req);
    await new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'protocol.ext.allow=never', 'push', '--porcelain', '--', options.httpRemote, `${req.sha}:refs/heads/${req.branch}`], {
        cwd: req.cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore'],
        env: { ...gitEnv(home), GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0', GITLAB_PUSH_TOKEN: options.token },
      });
      let failure: RdError | undefined;
      let stoppedTree: Promise<void> | undefined;
      const stop = (error: RdError) => {
        if (failure || !child.pid || child.exitCode !== null) return;
        failure = error;
        if (process.platform === 'win32') {
          // Git for Windows can leave receive-pack and its hooks alive after the parent exits.
          const tool = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          const killer = spawn(tool, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          stoppedTree = new Promise<void>(done => {
            killer.once('error', () => { child.kill(); done(); });
            killer.once('close', code => { if (code && child.exitCode === null) child.kill(); done(); });
          });
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The group may already have exited. */ }
        }
      };
      const onAbort = () => stop(new RdError(ErrorCodes.fenced, '发布已停止', { outcome: 'unknown', operation: 'push' }));
      const timer = setTimeout(() => stop(unknownOutcome('push')), options.pushTimeoutMs ?? 60_000);
      req.signal?.addEventListener('abort', onAbort, { once: true });
      if (req.signal?.aborted) onAbort();
      const cleanup = () => { clearTimeout(timer); req.signal?.removeEventListener('abort', onAbort); };
      child.once('error', () => { cleanup(); reject(new RdError(ErrorCodes.conflict, '无法启动 Git 发布进程')); });
      child.once('close', async code => { cleanup(); await stoppedTree; if (failure) reject(failure); else if (code !== 0) reject(unknownOutcome('push')); else resolve(); });
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export interface GithubPublisherOptions {
  /** 默认 `https://api.github.com`；支持 GitHub Enterprise 地址。 */
  baseUrl?: string;
  token: string | (() => Promise<string>);
  /** 形如 `owner/repo`。 */
  repo: string;
  httpRemote: string;
  fetchImpl?: typeof fetch;
  pushImpl?: (req: PublishRequest) => Promise<void>;
  readRemoteSha?: (req: PublishRequest) => Promise<string | null>;
  requestTimeoutMs?: number;
  pushTimeoutMs?: number;
}

interface GithubPr {
  number: number;
  html_url: string;
  state: 'open' | 'closed';
  merged_at?: string | null;
  locked?: boolean;
  body?: string | null;
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
  base?: { ref?: string; repo?: { full_name?: string } };
}

function parseGithubPr(value: unknown, repo: string, remote: string): GithubPr {
  if (!value || typeof value !== 'object') throw new RdError(ErrorCodes.conflict, 'GitHub 返回无效 PR');
  const pr = value as Partial<GithubPr>;
  const link = typeof pr.html_url === 'string' ? repositoryUrl(pr.html_url) : undefined;
  const repository = repositoryUrl(remote);
  if (!Number.isInteger(pr.number) || (pr.number ?? 0) <= 0 || !link || !repository || link.origin !== repository.origin ||
    link.pathname.toLowerCase() !== '/' + repo.toLowerCase() + '/pull/' + pr.number || !['open','closed'].includes(pr.state ?? '')) {
    throw new RdError(ErrorCodes.conflict, 'GitHub 返回无效 PR');
  }
  return pr as GithubPr;
}

function githubPrState(pr: GithubPr): MrState {
  if (pr.merged_at) return 'merged';
  if (pr.locked && pr.state === 'closed') return 'locked';
  return pr.state === 'closed' ? 'closed' : 'opened';
}

/**
 * GitHub PR 受控发布器：只允许推送 `starmate/<会话号>` 并创建/更新 PR 描述；
 * 绝不调用 merge / approve / 删除分支或修改分支保护接口。
 */
export class GithubPublisher implements Publisher {
  readonly mode = 'github' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly pushImpl: (req: PublishRequest) => Promise<void>;
  private readonly repoUrl: string;
  private readonly owner: string;

  matchesRepository(externalRef: string, checkoutOrigin: string): boolean {
    const push = repositoryUrl(this.options.httpRemote);
    const api = repositoryUrl(this.options.baseUrl ?? 'https://api.github.com');
    const targetOrigin = api?.origin === 'https://api.github.com' ? 'https://github.com' : api?.origin;
    return externalRef === this.options.repo && !!push && push.origin === targetOrigin &&
      push.pathname === '/' + externalRef && push.href === repositoryUrl(checkoutOrigin)?.href;
  }

  constructor(private readonly options: GithubPublisherOptions) {
    const parts = options.repo.trim().split('/').filter(Boolean);
    if (parts.length !== 2) throw new RdError(ErrorCodes.validation, 'GitHub 仓库标识必须为 owner/repo');
    this.owner = parts[0]!;
    const base = (options.baseUrl ?? 'https://api.github.com').replace(/\/$/, '');
    this.repoUrl = `${base}/repos/${encodeURIComponent(parts[0]!)}/${encodeURIComponent(parts[1]!)}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pushImpl = options.pushImpl ?? (async (req) => {
      const token = await this.accessToken();
      await pushWithAskpass(req, { ...options, token }, 'x-access-token');
    });
  }

  private accessToken(): string | Promise<string> {
    return typeof this.options.token === 'string' ? this.options.token : this.options.token();
  }

  async acknowledgeMention(iid: number, repository: string, taskId: string, guard: () => void) {
    if (process.env.STARMATE_GITHUB_MENTION_REPLY !== '1' || !Number.isSafeInteger(iid) || iid <= 0 ||
        repository.toLowerCase() !== this.options.repo.toLowerCase()) throw new Error('reply_disabled');
    const origin = new URL(process.env.STARMATE_P1_PUBLIC_ORIGIN ?? '');
    if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('reply_origin_invalid');
    const workbench = origin.origin + workbenchPath(process.env.STARMATE_P1_BASE_PATH);
    const token = await this.accessToken();
    guard();
    const response = await this.fetchImpl(this.repoUrl + '/issues/' + iid + '/comments', { method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({ body: '已受理 · [查看任务](' + workbench + '/#/v3/g/' + encodeURIComponent(taskId) + ')' }),
      signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('reply_unconfirmed');
  }

  private async api(path: string, req: PublishRequest, method = 'GET', body?: unknown): Promise<Response> {
    const write = method !== 'GET';
    const token = await this.accessToken();
    if (write) checkFence(req);
    const timeout = AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000);
    const signal = write && req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
    return this.fetchImpl(`${this.repoUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
      redirect: 'error',
    });
  }

  private async queryPrs(req: PublishRequest): Promise<GithubPr[]> {
    const response = await this.api(`/pulls?state=all&head=${encodeURIComponent(`${this.owner}:${req.branch}`)}&base=${encodeURIComponent(req.targetBranch)}`, req);
    if (!response.ok) throw new RdError(ErrorCodes.conflict, '查询已有 PR 失败');
    const json: unknown = await response.json();
    if (!Array.isArray(json)) throw new RdError(ErrorCodes.conflict, 'GitHub 返回无效 PR 列表');
    return json.map(pr => parseGithubPr(pr, this.options.repo, this.options.httpRemote)).filter(pr =>
      pr.head?.ref === req.branch && pr.base?.ref === req.targetBranch &&
      (!pr.head.repo?.full_name || pr.head.repo.full_name.toLowerCase() === this.options.repo.toLowerCase()) &&
      (!pr.base.repo?.full_name || pr.base.repo.full_name.toLowerCase() === this.options.repo.toLowerCase()));
  }

  private async find(req: PublishRequest): Promise<GithubPr | null> {
    const list = await this.queryPrs(req);
    const opened = list.filter((pr) => githubPrState(pr) === 'opened');
    if (opened.length > 1) throw new RdError(ErrorCodes.conflict, '发现多个任务 PR，需要人工核对');
    if (opened[0]) return opened[0];
    if (list.length) throw new RdError(ErrorCodes.conflict, '任务 PR 已关闭或合并，不能自动重新创建');
    return null;
  }

  private async branchSha(req: PublishRequest): Promise<string | null> {
    if (this.options.readRemoteSha) return this.options.readRemoteSha(req);
    const encodedRef = req.branch.split('/').map(encodeURIComponent).join('/');
    const response = await this.api(`/git/ref/heads/${encodedRef}`, req);
    if (response.status === 404) return null;
    if (!response.ok) throw unknownOutcome('read_branch');
    const json = await response.json() as { object?: { sha?: unknown } };
    if (typeof json.object?.sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(json.object.sha)) throw unknownOutcome('read_branch');
    return json.object.sha;
  }

  async inspect(req: PublishRequest): Promise<PublishObservation> {
    try {
      const branchSha = await this.branchSha(req);
      const list = await this.queryPrs(req);
      const opened = list.filter((pr) => githubPrState(pr) === 'opened');
      const relevant = opened[0] ?? list[0];
      return PublishObservation.parse({
        branchSha,
        mr: relevant ? { iid: relevant.number, url: relevant.html_url, sha: relevant.head?.sha ?? null, description: relevant.body ?? null, state: githubPrState(relevant) } : null,
        multipleOpenMrs: opened.length > 1,
      });
    } catch {
      throw unknownOutcome('inspect');
    }
  }

  private async result(req: PublishRequest, value: GithubPr, requireDescription = false): Promise<PublishResult> {
    let pr = value;
    if (pr.head?.sha !== req.sha || (requireDescription && (pr.body ?? '') !== req.description)) {
      const response = await this.api(`/pulls/${pr.number}`, req);
      if (!response.ok) throw unknownOutcome('verify_mr');
      pr = parseGithubPr(await response.json(), this.options.repo, this.options.httpRemote);
    }
    if (pr.head?.sha !== req.sha || (requireDescription && (pr.body ?? '') !== req.description)) throw unknownOutcome('verify_mr');
    checkPreviousReview(req, pr.number, pr.html_url);
    return { simulated: false, pushed: true, iid: pr.number, url: pr.html_url, sha: req.sha };
  }

  private async mutatePr(req: PublishRequest, current: GithubPr | null): Promise<PublishResult> {
    const operation = current ? 'update_mr' : 'create_mr';
    const path = current ? `/pulls/${current.number}` : '/pulls';
    const body = current ? { body: req.description } : { head: req.branch, base: req.targetBranch, title: req.title, body: req.description };
    checkFence(req);
    try {
      const response = await this.api(path, req, current ? 'PATCH' : 'POST', body);
      if (!response.ok) {
        if (response.status < 500 && ![408, 409, 429].includes(response.status)) {
          throw new RdError(ErrorCodes.conflict, `${current ? '更新' : '创建'} PR 被拒绝`, { outcome: 'rejected', operation, status: response.status });
        }
        throw unknownOutcome(operation);
      }
      return await this.result(req, parseGithubPr(await response.json(), this.options.repo, this.options.httpRemote));
    } catch (error) {
      if (error instanceof RdError && (error.code === ErrorCodes.fenced || error.details?.outcome === 'rejected')) throw error;
      try {
        const reconciled = await this.find(req);
        if (reconciled && (!current || current.number === reconciled.number)) return await this.result(req, reconciled, true);
      } catch { /* preserve unknown outcome */ }
      throw unknownOutcome(operation);
    }
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    assertRequest(req);
    let current: GithubPr | null = null;
    try { if (req.delivery === 'merge_request') current = await this.find(req); }
    catch (error) { if (error instanceof RdError) throw error; throw new RdError(ErrorCodes.conflict, '查询已有 PR 失败'); }
    checkPreviousReview(req, current?.number, current?.html_url);
    let remoteSha: string | null;
    try { remoteSha = await this.branchSha(req); } catch { throw unknownOutcome('read_branch'); }
    checkPreviousHead(req, remoteSha);
    if (remoteSha !== req.sha) {
      checkFence(req);
      try { await this.pushImpl(req); }
      catch (error) { if (error instanceof RdError && error.code === ErrorCodes.fenced) throw error; throw unknownOutcome('push'); }
      try { remoteSha = await this.branchSha(req); } catch { throw unknownOutcome('read_branch'); }
      if (remoteSha !== req.sha) throw unknownOutcome('verify_push');
    }
    if (req.delivery === 'push') return { simulated: false, pushed: true, iid: null, url: null, sha: req.sha };
    checkFence(req);
    return this.mutatePr(req, current);
  }
}

export function redactToken(text: string, token: string): string { return token ? text.split(token).join('[redacted]') : text; }
