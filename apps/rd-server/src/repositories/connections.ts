import { githubCallback, GithubUserAuth, githubWebLogin, type GithubUserConfig } from '../connectors/github';
import { ConnectorVault, connectedActor, denied } from '../connectors/vault';
import { checkoutGithub, githubRead, githubTransferMs } from './github-transport';
import type { CheckoutProgress, ConnectorCommand, CallerContext } from '@starmeta-ai/contracts/rd';
import { anonymousCheckout, createPersonalProject, inspectPublic, type AnonymousCheckout } from './personal-project';
import type { ProjectRow } from '../store';
import type { PersonalProjectInput } from '@starmeta-ai/contracts/rd';
import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { CreateProjectBody, ErrorCodes, RdError, personalRepositoryAddress, RepositoryTokenConnection, requestHash, type FirstProjectOwner, type GithubAppConnection,
  type PersonalRepositoryPolicy, type RepositoryConnectionOptions } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { git, gitEnv, gitOk } from '../git';
import { workbenchPath } from '../workbench-path';
import { githubAppFromEnv, type GithubAppInstallation } from '../github-app';
import { GithubPublisher, type Publisher } from '../publisher';
import { brokeredGithubPublisher, readGithubDeliveryBinding, type GithubDeliveryBinding } from './github-delivery';
import { GithubCodeHost } from '../codehost';
import { githubCheckoutTimeoutMs, githubConnectorActor, githubConnectorFromEnv, githubItems, githubRepository, type GithubConnector } from './github-connector';
import { setGithubSource } from './github-source';

const githubApi = 'https://api.github.com';
const githubWeb = 'https://github.com';
const exec = promisify(execFile);
export const ezoneEnrollmentActor = 'ezone-enrollment';
export const personalActorPrefix = 'personal:';
export const personalCheckout = (row: { actor: string }) => row.actor.startsWith(personalActorPrefix);

type ConnectionInput = GithubAppConnection | RepositoryTokenConnection;
type Source = ConnectionInput['source'];
export type RegisterRepository = (body: CreateProjectBody & { firstOwner?: FirstProjectOwner },
  save: (projectId: string) => void) => { id: string; name: string };

interface GithubAuthorization {
  app: GithubAppInstallation;
  slug: string;
  clientId: string;
  clientSecret: string;
}

interface EzoneEnrollment {
  repository: string;
  username: string;
  tokenFile: string;
}

interface ConnectionContext {
  actor: string;
  key: string;
  remoteOrigin: string;
  register: RegisterRepository;
  guard?: () => void;
  origin?: string;
  installation?: number;
  personalEmail?: string;
  connectedId?: string;
  progress?: (phase: CheckoutProgress['phase']) => void;
  signal?: AbortSignal;
}

export interface RepositoryOptions {
  origin: string;
  basePath?: string;
  local: boolean;
  personalEnrollment?: boolean;
  key?: Buffer;
  ezoneOrigin?: string;
  galaxyOrigin?: string;
  credentialInbox?: string;
  sealedBinding?: boolean;
  ezoneEnrollment?: EzoneEnrollment;
  authorization?: GithubAuthorization;
  githubUser?: GithubUserConfig;
  connector?: GithubConnector;
  delivery?: GithubDeliveryBinding;
  fetchImpl?: typeof fetch;
  checkout?: typeof checkoutRepository;
  anonymousCheckout?: AnonymousCheckout;
}

interface ConnectionRow {
  project_id: string;
  actor: string;
  request_digest: string;
  source: Source;
  repository: string;
  remote: string;
  provider_repo_id: string | null;
  installation_id: number | null;
  sealed_token: string | null;
}

type Subscription = ConnectionRow & { enabled_since: string; cursor_at: string };
function checkedOrigin(raw: string): string {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('STARMATE_EZONE_ORIGIN must be an HTTPS origin');
  }
  return url.origin;
}

export function repositoryOptionsFromEnv(env: NodeJS.ProcessEnv, dataDir: string, origin: string, local: boolean): RepositoryOptions {
  const keyText = env.STARMATE_REPOSITORY_CREDENTIAL_KEY?.trim();
  let key = keyText ? Buffer.from(keyText, 'base64url') : undefined;
  if (keyText && (key?.length !== 32 || key.toString('base64url') !== keyText)) {
    throw new Error('STARMATE_REPOSITORY_CREDENTIAL_KEY must be 32 bytes in base64url');
  }
  if (!key && local) {
    const keyPath = join(dataDir, 'repository-credential.key');
    try { writeFileSync(keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    key = readFileSync(keyPath);
    if (key.length !== 32) throw new Error('Local repository credential key is invalid');
  }
  const configuredEzoneOrigin = env.STARMATE_EZONE_ORIGIN?.trim();
  const ezoneOrigin = configuredEzoneOrigin ? checkedOrigin(configuredEzoneOrigin) : undefined;
  const ezoneEnrollment = ezoneEnrollmentFromEnv(env, ezoneOrigin);
  const slug = env.GITHUB_APP_SLUG?.trim();
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  let authorization: GithubAuthorization | undefined;
  if (slug || clientId || clientSecret) {
    const app = githubAppFromEnv({ ...env, GITHUB_TOKEN: undefined });
    if (!app || !slug || !/^[a-z0-9-]+$/.test(slug) || !clientId || !clientSecret ||
      (env.GITHUB_BASE_URL && env.GITHUB_BASE_URL.replace(/\/$/, '') !== githubApi)) {
      throw new Error('GitHub App web authorization configuration is incomplete');
    }
    authorization = { app, slug, clientId, clientSecret };
  }
  const userClient = env.STARMATE_GITHUB_USER_CLIENT_ID?.trim();
  const userSecret = env.STARMATE_GITHUB_USER_CLIENT_SECRET?.trim();
  const device = env.STARMATE_GITHUB_USER_DEVICE_FLOW === '1';
  let githubUser: GithubUserConfig | undefined;
  if (device || userClient || userSecret) {
    if (device && userClient) githubUser = { clientId: userClient, device: true };
    else if (userClient && userSecret) githubUser = { clientId: userClient, clientSecret: userSecret };
    else throw new Error('Incomplete GitHub user authorization configuration');
  }
  const connector = githubConnectorFromEnv(env);
  const delivery = !local && env.STARMATE_GITHUB_DELIVERY_FILE?.trim();
  return { origin, local, basePath: local ? '' : workbenchPath(env.STARMATE_P1_BASE_PATH),
    ...(!local && env.STARMATE_P1_SELF_ENROLLMENT === '1' ? { personalEnrollment: true } : {}),
    ...(env.STARMATE_GALAXY_ORIGIN ? { galaxyOrigin:checkedOrigin(env.STARMATE_GALAXY_ORIGIN) } : {}),
    ...(env.STARMATE_CONNECTOR_WEB_ENCRYPTION === '1' && !local ? { sealedBinding: true } : {}),
    ...(env.STARMATE_CONNECTOR_INBOX && isAbsolute(env.STARMATE_CONNECTOR_INBOX) ? { credentialInbox:env.STARMATE_CONNECTOR_INBOX } : {}),
    ...(delivery ? { delivery: readGithubDeliveryBinding(delivery) } : {}),
    ...(key ? { key } : {}), ...(ezoneOrigin ? { ezoneOrigin } : {}), ...(ezoneEnrollment ? { ezoneEnrollment } : {}),
    ...(githubUser ? { githubUser } : {}), ...(authorization ? { authorization } : {}), ...(connector ? { connector } : {}) };
}

function ezoneEnrollmentFromEnv(env: NodeJS.ProcessEnv, origin: string | undefined): EzoneEnrollment | undefined {
  const repository = env.STARMATE_EZONE_ENROLLMENT_REPOSITORY?.trim();
  const username = env.STARMATE_EZONE_ENROLLMENT_USERNAME?.trim();
  const tokenFile = env.STARMATE_EZONE_ENROLLMENT_TOKEN_FILE?.trim();
  if (!repository && !username && !tokenFile) return;
  if (!origin || !repository || !username || !tokenFile || !isAbsolute(tokenFile)) {
    throw new Error('Ezone 后台接入需要配置托管平台、仓库、用户名和凭证文件绝对路径');
  }
  return { repository: repositoryName(repository, origin, 3), username, tokenFile };
}

export function repositoryName(input: string, origin: string, minimumParts: number, maximumParts = 16): string {
  const url = input.includes('://') ? URL.parse(input) : undefined;
  if (input.includes('://') && (!url || url.origin !== origin || url.username || url.password || url.search || url.hash)) {
    throw new RdError(ErrorCodes.validation, '请选择所配置平台上的 HTTPS 仓库');
  }
  const parts = (url ? url.pathname.slice(1) : input).replace(/\/$/, '').replace(/\.git$/, '').split('/');
  if (parts.length < minimumParts || parts.length > maximumParts ||
    parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
    throw new RdError(ErrorCodes.validation, '仓库地址或标识不正确');
  }
  return parts.join('/');
}

function routeRepo(repo: string): string {
  return repo.split('/').map(encodeURIComponent).join('/');
}

export function repositoryWebUrl(source: Source, remote: string): string {
  const address = remote.slice(0, -4);
  if (source !== 'ezone-token') return address;
  const { origin, pathname } = new URL(address);
  const codePath = pathname.split('/').slice(2).join('/');
  return origin + '/code/' + codePath + '/-/tree';
}

async function checkoutRepository(input: { home: string; destination: string; remote: string; branch?: string; username: string; token: string; signal?: AbortSignal }) {
  const authorization = 'Authorization: Basic ' + Buffer.from(input.username + ':' + input.token).toString('base64');
  await cloneRepository(input, authorization, { signal: input.signal,
    ...(input.remote.startsWith(githubWeb + '/') ? { timeout: githubTransferMs } : {}) });
}

async function cloneRepository(input: { home: string; destination: string; remote: string; branch?: string }, authorization: string,
  options: { timeout?: number; signal?: AbortSignal } = {}) {
  const env = { ...gitEnv(input.home), GIT_CONFIG_COUNT: '5',
    GIT_CONFIG_KEY_3: 'http.extraHeader', GIT_CONFIG_VALUE_3: authorization,
    GIT_CONFIG_KEY_4: 'http.followRedirects', GIT_CONFIG_VALUE_4: 'false',
  };
  try {
    await exec('git', ['-c', 'protocol.version=0', 'clone', '--quiet', '--bare', '--single-branch', ...(input.branch ? ['--branch=' + input.branch] : []),
      '--', input.remote, input.destination], { env, timeout: options.timeout ?? 60_000, signal: options.signal, maxBuffer: 128_000 });
  } catch {
    throw new RdError(ErrorCodes.not_ready, '仓库检出失败，请核对连接权限和基线分支');
  }
}

interface OAuthState {
  actor: string;
  key: string;
  input: GithubAppConnection;
  origin: string;
  expiresAt: number;
  verifier?: string;
  sessionBinding?: string;
}

export class RepositoryConnections {
  private readonly intakePublishers = new Map<string, Publisher>();
  private readonly fetchImpl: typeof fetch;
  private readonly pending = new Map<string, OAuthState>();
  private readonly connecting = new Set<string>();

  constructor(private readonly db: Db, private readonly documents: string, private readonly options: RepositoryOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  vault?: ConnectorVault;
  enablePersonalConnectors() {
    const { key, galaxyOrigin, ezoneOrigin, credentialInbox } = this.options;
    if (this.local || !this.options.personalEnrollment || !key) return;
    const config = this.options.githubUser ?? this.options.authorization;
    const secure = this.capabilities().secureOrigin;
    const github = config && (secure || this.options.githubUser?.device)
      ? new GithubUserAuth(config, this.fetchImpl, this.origin + this.basePath + '/rd-api' + githubCallback) : undefined;
    this.vault = new ConnectorVault(this.db,key,secure,
      {github:githubApi,ezone:ezoneOrigin,galaxy:galaxyOrigin},this.fetchImpl,credentialInbox,github);
    return this.vault;
  }

  get sealedBinding() { return this.options.sealedBinding === true && !this.local && this.origin.startsWith('http://'); }
  get origin() { return this.options.origin; }
  get basePath() { return this.options.basePath ?? ''; }
  get local() { return this.options.local; }

  capabilities(origin = this.origin): RepositoryConnectionOptions {
    const secureOrigin = this.local
      ? /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(origin)
      : origin === this.origin && origin.startsWith('https://');
    return {
      secureOrigin,
      githubToken: secureOrigin && Boolean(this.options.key),
      githubApp: secureOrigin && this.options.authorization ? { repository: this.options.authorization.app.repo } : null,
      ezoneOrigin: secureOrigin ? this.options.ezoneOrigin ?? null : null,
    };
  }

  get personalPolicy(): PersonalRepositoryPolicy | undefined {
    if (this.local || !this.options.personalEnrollment) return;
    return { ...(this.vault ? {connectors:true}:{}),secureOrigin: this.capabilities().secureOrigin, ezoneOrigin: this.options.ezoneOrigin ?? null };
  }

  async createConnected(c: CallerContext, cmd: Extract<ConnectorCommand,{action:'create'}>, key:string,
    guard:()=>void, register:RegisterRepository, progress?: ConnectionContext['progress']) {
    const vault=this.vault??denied();
    const {provider,version,baseBranch,name}=cmd;
    const secret=await vault.usable(c.subjectId,provider,version);
    guard();
    if(secret.provider==='galaxy') return denied();
    const remoteOrigin=provider==='github'?githubWeb:this.options.ezoneOrigin??denied();
    const repository=repositoryName(cmd.repository,remoteOrigin,provider==='github'?2:3,provider==='github'?2:16);
    const result=await vault.probe(secret,repository);
    const check=()=>{ guard(); vault.check(c.subjectId,provider,version); };
    const actor=connectedActor+requestHash([c.issuer,c.subjectId]);
    const source=secret.provider==='ezone'?{source:'ezone-token' as const,username:secret.username}:{source:'github-token' as const};
    const input=RepositoryTokenConnection.parse({...source,repository,name,baseBranch,token:secret.token});
    const created=await this.connectRepository(input,{actor,key,remoteOrigin,guard:check,progress,connectedId:result.repoId,
      register:(body,save)=>register(body,id=>{save(id);vault.audit(c,provider,'checkout',id);})});
    check();
    if(!this.db.get("SELECT 1 FROM p1_project_members WHERE user_id=? AND project_id=? AND role='owner'",c.subjectId,created.id)) return denied();
    return created;
  }

  connected(id:string) {
    const row=this.connection(id);
    return row?.actor.startsWith(connectedActor)?row:undefined;
  }

  requireRead(id:string,publish=false,taskId?:string) {
    const row=this.connected(id);
    if(!row) return;
    const provider=row.source==='ezone-token'?'ezone':'github';
    const vault=this.vault??denied();
    const grant=vault.require(id,provider,row.remote,publish);
    if(taskId) vault.assertTask(taskId,grant);
    return grant;
  }

  unbindIntakePublisher(id:string) { this.intakePublishers.delete(id); }

  async createPersonal(input: PersonalProjectInput, actor: string, key: string, guard: () => void, register: RegisterRepository) {
    if (!this.personalPolicy || !personalCheckout({ actor })) throw new RdError(ErrorCodes.forbidden, '未开启个人接入');
    if (this.connecting.has(actor)) throw new RdError(ErrorCodes.conflict, '正在创建项目，请稍后再试');
    this.connecting.add(actor);
    try {
      return await createPersonalProject(this.documents, input, key, guard, register, this.fetchImpl, this.options.connector, this.options.anonymousCheckout);
    } finally { this.connecting.delete(actor); }
  }

  canAuthorizePersonal(url: string) {
    const app = this.options.authorization?.app;
    return Boolean(this.personalPolicy?.secureOrigin && app && url.toLowerCase() === githubWeb + '/' + app.repo.toLowerCase());
  }

  connection(id: string): ConnectionRow | undefined {
    return this.db.get<ConnectionRow>('SELECT * FROM repository_connections WHERE project_id=?', id);
  }

  private async mountedHead(project: ProjectRow, origin: string, defer: boolean) {
    const address = personalRepositoryAddress(origin, null);
    const settings = JSON.parse(project.settings_json) as { codeHostKind?: string; remoteProjectRef?: string };
    if (!isAbsolute(project.repo_path) || address?.provider !== 'github' || (settings.codeHostKind && !['fake', 'github'].includes(settings.codeHostKind)) ||
        [project.gitlab_id, settings.remoteProjectRef].some(value => value && value !== address.repository))
      throw new RdError(ErrorCodes.not_ready, '挂载仓库与项目登记的 GitHub 地址不匹配');
    const inspect = () => inspectPublic(address.repository, this.fetchImpl, this.options.connector);
    const head = await inspect();
    if (head.branch !== project.base_branch) throw new RdError(ErrorCodes.conflict, '默认分支与项目不匹配');

    // A mounted checkout may be stale or read-only. Pin immutable refs outside it, including
    // when its objects already exist, so exports and later retries never write to the mount.
    const key = createHash('sha256').update(JSON.stringify([project.id, head.repository, head.providerId])).digest('hex');
    const repoPath = join(this.documents, 'analysis-repos', key + '.git');
    const ref = 'refs/starmate/analysis/' + head.sha;
    const pinned = () => git(repoPath, ['rev-parse', '--verify', ref + '^{commit}'], this.documents).stdout.trim() === head.sha;
    // Only an authorized job needs Git objects. Listing a web map must never wait for a clone.
    const prepare = async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      if (!pinned()) {
        const home = mkdtempSync(join(this.documents, 'verify-'));
        try {
          let source = project.repo_path;
          if (gitOk(source, ['rev-parse', '--is-shallow-repository'], home) !== 'false' ||
              git(source, ['cat-file', '-e', head.sha + '^{commit}'], home).status !== 0) {
            source = join(home, 'source.git');
            const checkout = this.options.anonymousCheckout ?? anonymousCheckout;
            await checkout(home, source, head, this.options.connector, this.documents, signal);
            signal?.throwIfAborted();
            const sha = gitOk(source, ['rev-parse', '--verify', 'refs/heads/' + head.branch + '^{commit}'], home);
            const live = await inspect();
            if (sha !== head.sha || live.providerId !== head.providerId || live.branch !== head.branch || live.sha !== head.sha)
              throw new RdError(ErrorCodes.conflict, '公开仓库或默认分支已变化');
          }
          gitOk(home, ['init', '--quiet', '--bare', repoPath], home);
          await exec('git', ['-c', 'core.hooksPath=/dev/null', 'fetch', '--no-tags', '--no-recurse-submodules',
            '--no-write-fetch-head', '--no-auto-maintenance', '--', source, head.sha + ':' + ref],
            { cwd: repoPath, env: gitEnv(home), signal, timeout: 30_000, maxBuffer: 128_000 });
          if (!pinned()) throw new RdError(ErrorCodes.not_ready, '提交不可用');
        } finally { rmSync(home, { recursive: true, force: true }); }
      }
      if (this.connection(project.id) || gitOk(project.repo_path, ['remote', 'get-url', 'origin'], this.documents) !== origin)
        throw new RdError(ErrorCodes.conflict, '项目绑定已变化');
    };
    if (defer) return { sha: head.sha, repoPath, prepare };
    await prepare();
    return { sha: head.sha, repoPath };
  }

  /** Only for confirmed read-only work. Keep the checkout and every running task on their original refs. */
  async analysisHead(project: ProjectRow, { deferPublicCheckout = false } = {}): Promise<{
    sha: string; repoPath: string; prepare?: (signal: AbortSignal) => Promise<void>;
  }> {
    const row = this.connection(project.id);
    const remote = git(project.repo_path, ['remote','get-url','origin'], this.documents);
    const origin = remote.stdout.trim();
    const unavailable = () => new RdError(ErrorCodes.not_ready, '无法核实 GitHub 最新主分支，请核对项目绑定和分支后重试。未使用旧版本。');
    if (remote.status !== 0 || !origin) throw unavailable();
    const has = (sha:string) => git(project.repo_path, ['cat-file','-e',sha+'^{commit}'], this.documents).status===0;
    if (!row) {
      try { return await this.mountedHead(project, origin, deferPublicCheckout); }
      catch { throw unavailable(); }
    }
    if (!row || row.source==='ezone-token' || personalCheckout(row) || !row.provider_repo_id ||
        row.remote!==origin || origin!==githubWeb+'/'+routeRepo(row.repository)+'.git' || project.gitlab_id!==row.repository)
      throw unavailable();
    const connector = row.actor === githubConnectorActor ? this.options.connector : undefined;
    if (row.actor === githubConnectorActor && !connector) throw unavailable();
    const token = connector ? '' : await this.githubToken(row);
    const headers = { authorization:'Bearer '+token, accept:'application/vnd.github+json' };
    const repoUrl = githubApi + '/repos/' + routeRepo(row.repository);
    const repo = connector ? await connector.repositoryInfo() : githubRepository.parse(await this.request(repoUrl,{headers}));
    if (repo.full_name!==row.repository || String(repo.id)!==row.provider_repo_id || repo.default_branch!==project.base_branch ||
        ('installation_id' in repo && repo.installation_id!==row.installation_id)) throw unavailable();
    const branch = repo.default_branch;
    const ref = 'refs/heads/'+branch;
    if (git(project.repo_path,['check-ref-format',ref],this.documents).status!==0) throw unavailable();
    let expected: string | undefined;
    if (!connector) {
      const version = await this.request<{commit?:{sha?:string}}>(repoUrl+'/branches/'+encodeURIComponent(branch),{headers});
      expected = version?.commit?.sha;
      if (!expected || !/^[a-f0-9]{40}$/.test(expected)) throw unavailable();
      if (has(expected)) return { sha: expected, repoPath: project.repo_path };
    }
    // Credentials are available only inside a fresh, platform-owned clone, never in the project's Git config.
    const home = mkdtempSync(join(this.documents,'verify-'));
    const destination = join(home,'source.git');
    try {
      if (connector) await cloneRepository({home,destination,remote:connector.gitRemote,branch},
        'Authorization: '+connector.authorization,{timeout:githubCheckoutTimeoutMs});
      else await (this.options.checkout ?? checkoutRepository)({home,destination,branch,remote:origin,username:'x-access-token',token});
      const sha = git(destination,['rev-parse','--verify','--end-of-options',ref+'^{commit}'],home).stdout.trim();
      if (!/^[a-f0-9]{40}$/.test(sha) || (expected && expected!==sha)) throw unavailable();
      if (!has(sha)) await exec('git',['-c','core.hooksPath=/dev/null','fetch','--no-tags','--no-recurse-submodules',
        '--no-write-fetch-head','--no-auto-maintenance','--',destination,ref],
        {cwd:project.repo_path,env:gitEnv(home),timeout:30_000,maxBuffer:128_000});
      if (!has(sha)) throw unavailable();
      return { sha, repoPath: project.repo_path };
    } catch { throw unavailable(); }
    finally { rmSync(home,{force:true,recursive:true}); }
  }

  ezoneWebUrls(projectIds: readonly string[]): ReadonlyMap<string, string> {
    const rows = this.db.all<Pick<ConnectionRow, 'project_id' | 'remote'>>(
      "SELECT project_id,remote FROM repository_connections WHERE source='ezone-token' AND project_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(projectIds),
    );
    return new Map(rows.map(row => [row.project_id, repositoryWebUrl('ezone-token', row.remote)]));
  }

  async githubDirectoryUser(projectId: string, login: string) {
    const connection = this.connection(projectId);
    if (!connection || connection.actor === githubConnectorActor || connection.source === 'ezone-token' || !/^[a-z0-9-]{1,39}$/i.test(login))
      throw new RdError(ErrorCodes.not_found, 'GitHub 连接不可用');
    const response = await this.fetchImpl('https://api.github.com/users/' + encodeURIComponent(login), {
      redirect: 'error', headers: { authorization: 'Bearer ' + await this.githubToken(connection), accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new RdError(ErrorCodes.validation, 'GitHub 身份未核验');
    const user = await response.json() as { email?: string; login?: string; id?: number; type?: string };
    if (user.type !== 'User' || user.login?.toLowerCase() !== login.toLowerCase() || !Number.isSafeInteger(user.id) || !user.email)
      throw new RdError(ErrorCodes.validation, '需要 GitHub 公开邮箱与登录邮箱一致');
    return { account: String(user.id), email: user.email.toLowerCase() };
  }

  bindIntakePublisher(id: string, publisher: Publisher) {
    const row = this.connection(id);
    const project = this.db.get<{ gitlab_id: string }>('SELECT gitlab_id FROM projects WHERE id=?',id);
    if (publisher.mode !== 'ezone' || row?.source !== 'ezone-token' || !project ||
        !publisher.matchesRepository?.(project.gitlab_id,row.remote) || this.intakePublishers.has(id))
      throw new RdError(ErrorCodes.unauthorized_action, 'EzOne 评审与接入仓库不匹配');
    this.intakePublishers.set(id,publisher);
  }

  intakePublisher(id: string) { return this.intakePublishers.get(id); }

  githubPublisher(id: string): GithubPublisher | undefined {
    const row = this.connection(id);
    if (!row) {
      const config = this.options.delivery;
      return config?.projectId === id && !this.local ? brokeredGithubPublisher(config) : undefined;
    }
    if (personalCheckout(row)) throw new RdError(ErrorCodes.not_ready, '个人检出未授权代理访问或发布');
    if (row.actor === githubConnectorActor) throw new RdError(ErrorCodes.not_ready, '该 GitHub 连接器只接收事件');
    if (row.source === 'ezone-token') throw new RdError(ErrorCodes.not_ready, 'Ezone 仓库已检出，尚未接通评审发布');
    return new GithubPublisher({ repo: row.repository, httpRemote: row.remote, token: () => this.githubToken(row,false,true), fetchImpl: this.fetchImpl });
  }

  githubCodeHost(id: string): GithubCodeHost | undefined {
    const row = this.connection(id);
    if (!row || row.source === 'ezone-token') return;
    if (personalCheckout(row)) throw new RdError(ErrorCodes.not_ready, '个人检出未授权代理访问或发布');
    if (row.actor === githubConnectorActor) throw new RdError(ErrorCodes.not_ready, '该 GitHub 连接器只接收事件');
    if(row.actor.startsWith(connectedActor)) return new GithubCodeHost({
      installation:{repo:row.repository,token:()=>this.githubToken(row)},fetchImpl:this.fetchImpl,
      delegatedToken:write=>this.githubToken(row,false,write),
    });
    return new GithubCodeHost({ installation: { repo: row.repository, token: () => this.githubToken(row) }, fetchImpl: this.fetchImpl });
  }

  async provisionEzone(register: RegisterRepository, signal: AbortSignal) {
    const { ezoneOrigin, ezoneEnrollment } = this.options;
    if (!ezoneOrigin || !ezoneEnrollment) throw new Error('Ezone 后台接入尚未配置');
    const { repository, username, tokenFile } = ezoneEnrollment;
    const key = requestHash({ origin: ezoneOrigin, repository });
    if (this.db.get('SELECT 1 FROM repository_connections WHERE actor=? AND operation_key=?', ezoneEnrollmentActor, key)) return;
    signal.throwIfAborted();
    let token: string;
    try { token = readFileSync(tokenFile, 'utf8').trim(); }
    catch { throw new RdError(ErrorCodes.not_ready, 'Ezone 接入凭证文件不可读'); }
    const parsed = RepositoryTokenConnection.safeParse({
      source: 'ezone-token', repository, username, token, name: repository.split('/').at(-1)!.slice(0, 72) + ' · Ezone',
    });
    if (!parsed.success) throw new RdError(ErrorCodes.validation, 'Ezone 接入凭证或仓库格式无效');
    await this.connectRepository(parsed.data, { actor: ezoneEnrollmentActor, key, remoteOrigin: ezoneOrigin, register, signal });
  }

  async provisionGithubConnector(register: RegisterRepository, signal: AbortSignal) {
    const connector = this.options.connector;
    if (!connector) throw new Error('GitHub 连接器尚未配置');
    const key = connector.repository.toLowerCase();
    const existing = this.db.get<{ project_id: string }>(
      'SELECT project_id FROM repository_connections WHERE actor=? AND operation_key=?', githubConnectorActor, key);
    if (existing) return;

    const repo = await connector.repositoryInfo(signal);
    signal.throwIfAborted();
    const remote = githubWeb + '/' + routeRepo(repo.full_name) + '.git';
    const parent = join(this.documents, 'repositories');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const directory = mkdtempSync(join(parent, 'repo-'));
    const destination = join(directory, 'checkout.git');
    try {
      await cloneRepository({ home: directory, destination, remote: connector.gitRemote, branch: repo.default_branch },
        'Authorization: ' + connector.authorization, { timeout: githubCheckoutTimeoutMs, signal });
      signal.throwIfAborted();
      if (git(destination, ['remote', 'set-url', 'origin', remote], directory).status !== 0 ||
          git(destination, ['show-ref', '--verify', 'refs/heads/' + repo.default_branch], directory).status !== 0) {
        throw new RdError(ErrorCodes.not_ready, 'GitHub 连接器未检出有效的基线分支');
      }
      const input = CreateProjectBody.parse({ requestId: githubConnectorActor + ':' + key,
        name: repo.full_name.split('/').at(-1)!.slice(0, 80), repoPath: destination, displayHttpUrl: remote.slice(0, -4),
        baseBranch: repo.default_branch, remoteProjectRef: repo.full_name, codeHostKind: 'github' });
      register(input, projectId => {
        this.db.run(`INSERT INTO repository_connections
          (project_id,actor,operation_key,request_digest,source,repository,remote,provider_repo_id,installation_id)
          VALUES (?,?,?,?,'github-app',?,?,?,?)`, projectId, githubConnectorActor, key, requestHash(input),
          repo.full_name, remote, String(repo.id), repo.installation_id);
        setGithubSource(this.db, projectId, true);
      });
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private async githubToken(row: ConnectionRow, intake = false, publish = false): Promise<string> {
    if(row.actor.startsWith(connectedActor)) {
      const grant=this.requireRead(row.project_id,publish)??denied();
      if(row.source!=='github-token'||row.remote!==grant.resource) return denied();
      const secret = await (this.vault??denied()).usable(grant.user_id,'github',grant.credential);
      if (this.requireRead(row.project_id,publish)?.version !== grant.version) return denied();
      return secret.token;
    }
    if (personalCheckout(row)) throw new RdError(ErrorCodes.not_ready, '个人检出不保存令牌');
    if (row.source === 'github-token') return this.unseal(row);
    const app = this.options.authorization?.app;
    if (!app || app.repo.toLowerCase() !== row.repository.toLowerCase() || await app.installationId() !== row.installation_id) {
      throw new RdError(ErrorCodes.unauthorized_action, '仓库的 GitHub App 授权已变化');
    }
    return intake ? app.intakeToken() : app.token();
  }

  async pollGithubSources(signal: AbortSignal) {
    const subscriptions = this.db.all<Subscription>('SELECT c.*,s.enabled_since,s.cursor_at FROM repository_connections c ' +
      'JOIN github_source_subscriptions s ON s.project_id=c.project_id AND s.enabled=1 ' +
      "WHERE c.source<>'ezone-token' ORDER BY s.checked_at, c.project_id LIMIT 10");
    for (const source of subscriptions) {
      if (signal.aborted) return;
      const started = new Date().toISOString();
      try { await this.pollGithub(source, started, signal); }
      catch {
        if (!signal.aborted) this.db.run('UPDATE github_source_subscriptions SET checked_at=?,last_check_failed=1 ' +
          'WHERE project_id=? AND enabled=1 AND enabled_since=?', started, source.project_id, source.enabled_since);
      }
    }
  }

  private async issuePages(source: Subscription, signal: AbortSignal) {
    if (source.actor === githubConnectorActor) {
      const connector = this.options.connector;
      if (!connector || connector.repository.toLowerCase() !== source.repository.toLowerCase()) {
        throw new RdError(ErrorCodes.not_ready, 'GitHub 连接器未配置该仓库');
      }
      const repo = await connector.repositoryInfo(signal);
      if (String(repo.id) !== source.provider_repo_id || repo.installation_id !== source.installation_id) {
        throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 连接器的仓库或安装已变化');
      }
      return (since: string, page: number) => connector.issues(repo.installation_id, since, page, signal);
    }
    const headers = { authorization: 'Bearer ' + await this.githubToken(source, true), accept: 'application/vnd.github+json' };
    const api = githubApi + '/repos/' + routeRepo(source.repository);
    const repo = await this.request<{ id?: number }>(api, { headers, signal });
    if (String(repo?.id) !== source.provider_repo_id) throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 仓库标识已变化');
    return async (since: string, page: number) => {
      const query = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'asc', per_page: '100', since, page: String(page) });
      return githubItems.parse(await this.request(api + '/issues?' + query, { headers, signal }));
    };
  }

  private async pollGithub(source: Subscription, started: string, signal: AbortSignal) {
    const pageOf = await this.issuePages(source, signal);
    const since = new Date(Date.parse(source.cursor_at) - 5000).toISOString();
    let cursorAt = started;
    for (let page = 1; page <= 5; page += 1) {
      const items = await pageOf(since, page);
      this.requireRead(source.project_id);
      signal.throwIfAborted();
      this.db.tx(() => {
        for (const item of items) {
          if (Date.parse(item.created_at) < Date.parse(source.enabled_since) || item.user?.type !== 'User') continue;
          this.db.run('INSERT INTO github_source_events(project_id,kind,number,title,actor,received_at) ' +
            'SELECT project_id,?,?,?,?,? FROM github_source_subscriptions WHERE project_id=? AND enabled=1 AND enabled_since=? ' +
            'ON CONFLICT(project_id,kind,number) DO NOTHING', item.pull_request ? 'pull_request' : 'issue',
          item.number, item.title.slice(0, 240), item.user.login, started, source.project_id, source.enabled_since);
        }
      });
      if (items.length < 100) break;
      if (page === 5) {
        const newest = items.at(-1)!.updated_at;
        cursorAt = Date.parse(newest) < Date.parse(started) ? newest : started;
        if (Date.parse(cursorAt) <= Date.parse(source.cursor_at)) throw new RdError(ErrorCodes.not_ready, 'GitHub 事件暂未同步完毕');
      }
    }
    this.db.run('UPDATE github_source_subscriptions SET cursor_at=?,checked_at=?,last_check_failed=0 ' +
      'WHERE project_id=? AND enabled=1 AND enabled_since=?', cursorAt, started, source.project_id, source.enabled_since);
  }

  async startGithub(actor: string, key: string, input: GithubAppConnection, origin: string, sessionBinding?: string): Promise<{ url: string }> {
    if (personalCheckout({ actor }) !== !!sessionBinding || (sessionBinding && !this.canAuthorizePersonal(input.repository))) {
      throw new RdError(ErrorCodes.unauthorized_action, '当前入口无法发起个人授权');
    }
    const app = this.requireApp(input, origin);
    const now = Date.now();
    for (const [state, pending] of this.pending) {
      if (pending.expiresAt <= now || pending.actor === actor) this.pending.delete(state);
    }
    if (this.pending.size >= 500) throw new RdError(ErrorCodes.not_ready, '授权请求较多，请稍后再试');
    const state = randomBytes(32).toString('base64url');
    const pending: OAuthState = { actor, key, input, origin, expiresAt: now + 10 * 60_000, ...(sessionBinding ? { sessionBinding } : {}) };
    this.pending.set(state, pending);
    let url: URL;
    try {
      if (!sessionBinding) await app.app.installationId();
      const login = githubWebLogin(app.clientId, this.callback(origin));
      url = login.url;
      pending.verifier = login.verifier;
    } catch (error) {
      if (sessionBinding || !(error instanceof RdError && error.code === ErrorCodes.unauthorized_action)) {
        this.pending.delete(state);
        throw error;
      }
      url = new URL('/apps/' + app.slug + '/installations/new', githubWeb);
    }
    url.searchParams.set('state', state);
    return { url: url.href };
  }

  personalCallback(state: string) {
    const pending = this.pending.get(state);
    return pending?.sessionBinding ? pending.key : undefined;
  }

  async finishGithub(actor: string, state: string, code: string, register: RegisterRepository, guard: () => void,
    personal?: { sessionBinding: string; email: string; url: string }) {
    const pending = this.pending.get(state);
    if (!pending || pending.expiresAt <= Date.now() || pending.actor !== actor || pending.sessionBinding !== personal?.sessionBinding ||
      (personal && (!personal.email || personal.url !== pending.input.repository || !this.canAuthorizePersonal(personal.url)))) {
      throw new RdError(ErrorCodes.unauthorized_action, '授权请求已失效，请重新发起');
    }
    this.pending.delete(state);
    if (!code) throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 未返回授权码');
    const app = this.requireApp(pending.input, pending.origin);
    guard();
    const installation = personal ? undefined : await app.app.installationId();
    const user = await this.request<{ access_token?: string }>(githubWeb + '/login/oauth/access_token', {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: this.callback(pending.origin),
        ...(pending.verifier ? { code_verifier: pending.verifier } : {}) }),
    });
    if (typeof user?.access_token !== 'string' || !user.access_token) {
      throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 用户授权失败');
    }
    if (personal) {
      // User-bound access only. Never request the App installation token or persist the OAuth grant.
      const input = RepositoryTokenConnection.parse({ source: 'github-token', token: user.access_token, repository: personal.url });
      return this.connectRepository(input, { actor, key: pending.key, remoteOrigin: githubWeb, register, guard, personalEmail: personal.email });
    }
    for (let page = 1; ; page += 1) {
      const grant = await this.request<{ repositories?: Array<{ full_name?: string; permissions?: { admin?: boolean; push?: boolean } }> }>(
        githubApi + '/user/installations/' + installation + '/repositories?per_page=100&page=' + page, {
          headers: { authorization: 'Bearer ' + user.access_token, accept: 'application/vnd.github+json' },
        });
      if (grant.repositories?.some(repo => repo.full_name?.toLowerCase() === app.app.repo.toLowerCase() &&
        (repo.permissions?.admin === true || repo.permissions?.push === true))) {
        return this.connect(actor, pending.key, pending.input, pending.origin, register, guard, installation);
      }
      if (grant.repositories?.length !== 100) break;
    }
    throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 当前账号没有该安装下的仓库写权限');
  }

  async connect(actor: string, key: string, input: ConnectionInput, origin: string, register: RegisterRepository,
    guard: () => void, installation?: number) {
    const capabilities = this.capabilities(origin);
    if (!capabilities.secureOrigin || (input.source === 'github-token' && !capabilities.githubToken) ||
      (input.source === 'ezone-token' && !capabilities.ezoneOrigin) || (input.source === 'github-app' && installation === undefined)) {
      throw new RdError(ErrorCodes.not_ready, '此访问地址或部署暂未启用所选授权方式');
    }
    const remoteOrigin = input.source === 'ezone-token' ? capabilities.ezoneOrigin! : githubWeb;
    return this.connectRepository(input, { actor, key, origin, remoteOrigin, register, guard, installation });
  }

  private async connectRepository(input: ConnectionInput, context: ConnectionContext) {
    if(context.actor.startsWith(connectedActor)!==!!context.connectedId) return denied();
    const { actor, key, origin = this.origin, remoteOrigin, register, guard, installation, signal } = context;
    const ezone = input.source === 'ezone-token';
    if (personalCheckout({ actor }) !== !!context.personalEmail || (context.personalEmail && input.source !== 'github-token')) {
      throw new RdError(ErrorCodes.unauthorized_action, '个人接入必须由本人核验');
    }
    let repository = repositoryName(input.repository, remoteOrigin, ezone ? 3 : 2, ezone ? 16 : 2);
    const digest = requestHash({ source: input.source, repository, name: input.name, branch: input.baseBranch, firstOwner: input.firstOwner });
    const previous = this.db.get<{ id: string; name: string; request_digest: string }>(`SELECT p.id,p.name,c.request_digest
      FROM repository_connections c JOIN projects p ON p.id=c.project_id WHERE c.actor=? AND c.operation_key=?`, actor, key);
    if (previous) {
      if (previous.request_digest !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '接入请求已用于其他仓库');
      return { id: previous.id, name: previous.name };
    }
    const operation = JSON.stringify([actor, key]);
    if (this.connecting.has(operation)) throw new RdError(ErrorCodes.conflict, '仓库正在接入');
    this.connecting.add(operation);
    let directory: string | undefined;
    let saved = false;
    try {
      guard?.();
      const token = input.source === 'github-app' ? await this.requireApp(input, origin).app.token() : input.token;
      let providerRepoId: string | null = context.connectedId??null;
      let defaultBranch: string | undefined;
      let checkedHead: string | undefined;
      let verifyHead: (() => Promise<string>) | undefined;
      if (!ezone) {
        const headers = { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' };
        if (input.source === 'github-token') {
          const user = await this.request<{ login?: string }>(githubApi + '/user', { headers });
          if (!user?.login) throw new RdError(ErrorCodes.unauthorized_action, 'GitHub Token 无法验证账号');
        }
        if (context.personalEmail) {
          const emails = await this.request<{ verified?: boolean; email?: string }[]>(githubApi + '/user/emails?per_page=100', { headers });
          if (!Array.isArray(emails) || !emails.some(e => e?.verified === true && typeof e.email === 'string' &&
            e.email.toLowerCase() === context.personalEmail!.toLowerCase())) {
            throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 已验证邮箱与当前登录账号不符');
          }
        }
        const repo = await this.request<{ id?: number; full_name?: string; default_branch?: string; permissions?: { pull?: boolean } }>(
          githubApi + '/repos/' + routeRepo(repository), { headers });
        if (!repo?.full_name || !Number.isSafeInteger(repo.id) || repo.full_name.toLowerCase() !== repository.toLowerCase()) {
          throw new RdError(ErrorCodes.unauthorized_action, 'GitHub 返回的仓库与申请不符');
        }
        repository = repo.full_name;
        if(context.connectedId && (context.connectedId!==String(repo.id)||!repo.permissions?.pull)) return denied();
        providerRepoId = String(repo.id);
        defaultBranch = repo.default_branch;
        if (context.connectedId && !this.options.checkout) {
          const ref = input.baseBranch ?? defaultBranch;
          if (!ref || ref === '.' || ref === '..') return denied();
          const path = githubApi + '/repos/' + routeRepo(repository);
          verifyHead = async () => {
            const data = await this.request<{ commit?: { sha?: string } }>(
              path + '/branches/' + encodeURIComponent(ref), { headers });
            const sha = data.commit?.sha;
            if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new RdError(ErrorCodes.not_ready, '无法核实 GitHub 分支');
            return sha;
          };
          checkedHead = await verifyHead();
        }
        if (context.personalEmail) {
          if (repo.permissions?.pull !== true || !defaultBranch || defaultBranch === '.' || defaultBranch === '..') {
            throw new RdError(ErrorCodes.unauthorized_action, '暂时无法确认本人仓库读取权限');
          }
          const branch = await this.request<{ commit?: { sha?: string } }>(
            githubApi + '/repos/' + routeRepo(repository) + '/branches/' + encodeURIComponent(defaultBranch), { headers });
          checkedHead = branch?.commit?.sha;
          if (!checkedHead || !/^[0-9a-f]{40}$/.test(checkedHead)) throw new RdError(ErrorCodes.not_ready, '无法核实仓库基线');
          guard?.();
        }
      }
      const remote = remoteOrigin + '/' + routeRepo(repository) + '.git';
      const parent = join(this.documents, 'repositories');
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      directory = mkdtempSync(join(parent, 'repo-'));
      const destination = join(directory, 'checkout.git');
      const branch = input.baseBranch ?? defaultBranch;
      if (verifyHead && context.connectedId && branch && checkedHead) {
        await checkoutGithub({ root:join(this.documents,'github-cache'), actor, repositoryId:context.connectedId, branch,
          sha:checkedHead, remote, home:directory, destination, guard, signal, progress:context.progress,
          authorization:'Authorization: Basic '+Buffer.from('x-access-token:'+token).toString('base64') });
        context.progress?.('verifying');
        guard?.();
        if (await verifyHead() !== checkedHead) throw new RdError(ErrorCodes.conflict,'GitHub 基线已变化，请重新接入');
      } else await (this.options.checkout ?? checkoutRepository)({ home: directory, destination, remote,
        ...(branch ? { branch } : {}), username: input.source === 'ezone-token' ? input.username : 'x-access-token', token,
        ...(signal ? { signal } : {}) });
      signal?.throwIfAborted();
      const actual = branch ?? git(destination, ['symbolic-ref', '--short', 'HEAD'], directory).stdout.trim();
      if (!actual || git(destination, ['show-ref', '--verify', 'refs/heads/' + actual], directory).status !== 0) {
        throw new RdError(ErrorCodes.not_ready, '仓库检出没有可用的基线分支');
      }
      if (checkedHead && git(destination, ['rev-parse', '--verify', 'refs/heads/' + actual], directory).stdout.trim() !== checkedHead) {
        throw new RdError(ErrorCodes.conflict, '核验期间仓库基线已变化，请重新授权');
      }
      const project = CreateProjectBody.parse({ requestId: key, name: input.name ?? repository.split('/').at(-1)!.slice(0, 80),
        repoPath: destination, displayHttpUrl: repositoryWebUrl(input.source, remote), baseBranch: actual, remoteProjectRef: repository,
        ...(ezone ? {} : { codeHostKind: 'github' }) });
      guard?.();
      const result = register({ ...project, ...(input.firstOwner ? { firstOwner: input.firstOwner } : {}) }, projectId => {
        this.db.run(`INSERT INTO repository_connections
          (project_id,actor,operation_key,request_digest,source,repository,remote,provider_repo_id,installation_id,sealed_token)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, projectId, actor, key, digest, input.source, repository, remote, providerRepoId,
          installation ?? null, !context.personalEmail && !context.connectedId && input.source === 'github-token' ? this.seal(projectId, repository, token) : null);
      });
      saved = true;
      return { id: result.id, name: result.name };
    } finally {
      this.connecting.delete(operation);
      if (directory && !saved) rmSync(directory, { recursive: true, force: true });
    }
  }

  private callback(origin: string) { return origin + this.basePath + '/rd-api/api/repository-connections/github/callback'; }

  private requireApp(input: GithubAppConnection, origin: string): GithubAuthorization {
    const configuration = this.options.authorization;
    if (!configuration || !this.capabilities(origin).githubApp) throw new RdError(ErrorCodes.not_ready, 'GitHub App 尚未配置');
    if (configuration.app.repo.toLowerCase() !== repositoryName(input.repository, githubWeb, 2, 2).toLowerCase()) {
      throw new RdError(ErrorCodes.unauthorized_action, '仓库与星伴 App 配置的仓库不一致');
    }
    return configuration;
  }

  private async request<T>(url: string, init: RequestInit): Promise<T> {
    let response: Response;
    const timeout = AbortSignal.timeout(12_000);
    try { response = url.startsWith(githubApi + '/') && (!init.method || init.method === 'GET')
      ? await githubRead(this.fetchImpl, url, init)
      : await this.fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout, redirect: 'error' }); }
    catch { throw new RdError(ErrorCodes.not_ready, '代码托管平台暂不可达'); }
    if ([401, 403, 404].includes(response.status)) throw new RdError(ErrorCodes.unauthorized_action, '账号或 Token 无权访问该仓库');
    if (!response.ok) throw new RdError(ErrorCodes.not_ready, '仓库授权暂不可验证');
    try { return await response.json() as T; }
    catch { throw new RdError(ErrorCodes.not_ready, '代码托管响应无法验证'); }
  }

  private seal(id: string, repository: string, token: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.options.key!, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify([id, repository])));
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  private unseal(row: ConnectionRow): string {
    try {
      if (!this.options.key || !row.sealed_token) throw new Error();
      const sealed = Buffer.from(row.sealed_token, 'base64url');
      const cipher = createDecipheriv('aes-256-gcm', this.options.key, sealed.subarray(0, 12));
      cipher.setAAD(Buffer.from(JSON.stringify([row.project_id, row.repository])));
      cipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString('utf8');
    } catch {
      throw new RdError(ErrorCodes.not_ready, '仓库凭证无法读取，请核对服务端凭证密钥');
    }
  }
}
