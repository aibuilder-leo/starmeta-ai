import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ancillaryIndex, ContentHash, ErrorCodes, RdError, requestHash, webMapReadiness, WebMap, WebMapBody, WebRun, WebSurvey,
  type WebCheckCommand, type WebCheckView } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import { employeeProjectPermission } from '../p1/employee-project-permissions';
import type { PodSandboxProvider } from '../providers/pod-sandbox';
import { mapApiPaths } from './api';
import { exercise } from './loop';
import { allowedPath, dshAsk, mapPaths } from './model';
import { outlineProduct, productIndex } from './product';
import { MissingRuntime, probe } from './probe';
import { hash, head, now, requireWeb, WebBlocked, WebSource } from './source';

export type Owner = { projectId: string; user: string; issuer: string; requireOwner(employeeId?: string): void };
type Position = { source: 'github' | 'checkout'; sha: string; repoPath: string; prepare?: (signal: AbortSignal) => Promise<void> };
type Job = { position: Position; owner: Owner; run: WebRun; key: string; controller: AbortController; pending?: Promise<void> };
type Follow = { owner: Owner; key: string; run: WebRun; seen: Set<string>; until: number; timer?: NodeJS.Timeout };
type Lease = { sandboxId?: string; taskId: string; key: string };
type Index = { ids: string[]; map?: string };
const denied = () => new RdError(ErrorCodes.unauthorized_action, '项目、员工或云端执行权限不可用');
const busy = () => new RdError(ErrorCodes.conflict, '已有走查进行中或环境回收尚未确认');
const leaseKey = (projectId: string) => 'web-check:lease:' + projectId;
const runKey = (key: string, id: string) => key + ':run:' + id;
const mapKey = (key: string, revision: string) => key + ':map:' + revision;
const operator = (o: Owner) => requestHash([o.user, o.issuer]);

export class WebChecks {
  private readonly jobs = new Map<string, Job>();
  private readonly follows = new Map<string, Follow>();
  private closing = false;
  private readonly recovery: Promise<void>[] = [];
  private readonly store;
  constructor(private readonly cp: ControlPlane, private readonly home: string, private readonly provider: PodSandboxProvider,
    private readonly image: string, private readonly enterprise: boolean) {
    this.store = cp.store;
    for (const project of this.store.listProjects()) {
      const lease = this.store.getSetting(leaseKey(project.id)) as Lease | null;
      if (lease) this.recovery.push(this.recover(project.id, lease));
    }
  }

  private async recover(projectId: string, lease: Lease) {
    const key = runKey(lease.key, lease.taskId);
    const run = WebRun.safeParse(this.store.getSetting(key));
    if (run.success && run.data.status === 'running') {
      run.data.status = 'blocked';
      run.data.endedAt = now();
      run.data.message = '服务重启中断了检查。之前的记录还在，请重新发起检查。';
      for (const candidate of run.data.candidates) if (candidate.status === 'checking') candidate.status = 'blocked';
      this.store.setSetting(key, run.data);
    }
    if (lease.sandboxId) {
      const result = await this.provider.release(lease.sandboxId, lease.taskId).catch(() => ({ confirmed: false }));
      if (!result.confirmed) return;
    }
    this.store.setSetting(leaseKey(projectId), null);
  }

  async close() {
    this.closing = true;
    for (const follow of this.follows.values()) this.unfollow(follow);
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.all([...this.recovery, ...Array.from(this.jobs.values(), job => job.pending)]);
  }

  private key(owner: Owner) {
    owner.requireOwner();
    const { projectId, user } = owner;
    const member = this.enterprise ? this.store.database.get<{ stamp: string }>(
      "SELECT version || ':' || COALESCE((SELECT MAX(rowid) FROM audit_log WHERE project_id=? AND target_type='member' " +
      "AND target_id=? AND action='member.revoke'),0) AS stamp FROM p1_project_members WHERE project_id=? AND user_id=? AND role='owner'",
      projectId, user, projectId, user)?.stamp : 'local';
    if (!member) throw denied();
    return 'web-check:owner:' + requestHash([operator(owner), projectId, member]);
  }

  private employees(owner: Owner) {
    const { projectId } = owner;
    return this.store.listEmployees([projectId]).flatMap(e => {
      try { owner.requireOwner(e.id); } catch { return []; }
      if (e.state !== 'ready' || !e.active_revision_id || !this.store.readyEmployeeProjects(e.id).includes(projectId)) return [];
      const skills: string[] = JSON.parse(e.skills_json);
      const access = this.enterprise ? employeeProjectPermission(this.store.database, e.id, projectId) :
        { read: true, test: true, write: skills.includes('code') };
      if (!access.read || !access.test || !skills.some(s => ['observe', 'review', 'code'].includes(s))) return [];
      return [{ id: e.id, name: e.name, repair: access.write && skills.includes('code') }];
    });
  }

  private permission(owner: Owner, id: string, repair: boolean) {
    const key = this.key(owner);
    const project = this.store.mustProject(owner.projectId);
    const settings = JSON.parse(project.settings_json);
    const employee = this.employees(owner).find(e => e.id === id);
    if (!employee || (repair && !employee.repair) || settings.cloudAllowed !== true ||
      this.store.getSetting('kill_switch') === true || !this.store.employeeModels || !this.provider.health().available) throw denied();
    const e = this.store.mustEmployee(id);
    const model = this.store.employeeModels.route(id);
    const environment = requestHash({ key, image: this.image, protocol: 1, project: project.version, repo: project.repo_path,
      branch: project.base_branch, employee: [id, e.active_revision_id, e.version], model: [model.model, model.reasoningEffort, model.maxTokens, model.maxModelCalls],
      guards: [this.store.getSetting('environment_local'), project.protected_paths_json] });
    return { key, project, model, environment, revision: e.active_revision_id! };
  }

  private index(key: string): Index {
    return (this.store.getSetting(key) as Index | null) ?? { ids: [] };
  }
  private map(key: string, revision?: string) {
    if (!revision) return;
    const map = WebMap.parse(this.store.getSetting(mapKey(key, revision)));
    if (map.revision !== revision || requestHash(WebMapBody.parse(stripRevision(map))) !== revision) throw denied();
    return map;
  }

  private async position(owner: Owner, employeeId: string): Promise<Position> {
    const { project, environment } = this.permission(owner, employeeId, false);
    const latest = this.enterprise && await this.cp.webCheckHead(owner.projectId, employeeId).catch(() => {
      throw new WebBlocked('无法核对仓库访问权限或默认分支。请重试，或检查项目绑定。未使用旧提交');
    });
    if (this.closing || this.permission(owner, employeeId, false).environment !== environment) throw denied();
    if (latest) return { ...latest, source: 'github' };
    return { source: 'checkout', repoPath: project.repo_path, sha: head(project.repo_path, project.base_branch, this.home) };
  }

  async view(owner: Owner, runId?: string): Promise<WebCheckView> {
    const key = this.key(owner);
    const project = this.store.mustProject(owner.projectId);
    const { ids, map } = this.index(key);
    const history = ids.slice(0, 8).map(id => WebRun.parse(this.store.getSetting(runKey(key, id))));
    if (runId && !ids.includes(runId)) throw new RdError(ErrorCodes.not_found, '未找到该走查记录');
    const current = runId ? WebRun.parse(this.store.getSetting(runKey(key, runId))) : history[0];
    const employees = this.employees(owner);
    const view: WebCheckView = { enabled: false, employees, current, map: this.map(key, runId ? current?.mapRevision : map),
      history: history.filter(h => h.id !== current?.id) };
    const follow = this.follows.get(project.id);
    if (follow?.key === key) view.follow = { runId: follow.run.id, remaining: 4 - follow.seen.size, until: new Date(follow.until).toISOString() };
    if (this.store.getSetting('kill_switch') === true) view.reason = '平台已暂停执行';
    else if (JSON.parse(project.settings_json).cloudAllowed !== true) view.reason = '项目尚未允许云端检出';
    else if (!this.provider.health().available) view.reason = '没有可用的隔离浏览器';
    else if (!employees.length) view.reason = '需要已就绪且有读取、测试权限的项目员工';
    else if (!this.jobs.has(project.id) && this.store.getSetting(leaseKey(project.id))) view.reason = '等待核对上一轮沙箱回收';
    else {
      try {
        const job = this.jobs.get(project.id);
        const position = job?.key === key ? job.position : await this.position(owner, employees[0]!.id);
        view.source = position.source;
        view.sha = position.sha;
        view.enabled = !job;
      } catch (error) {
        view.reason = error instanceof WebBlocked ? error.message : '无法确认员工授权、模型或本地检出，请核对项目运行设置';
      }
    }
    if (this.key(owner) !== key) throw denied();
    return view;
  }

  private artifact(key: string, data: Buffer | string) {
    const dir = join(this.home, 'web-check', 'evidence', hash(key).slice(7));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const address = hash(data);
    const path = join(dir, address.slice(7));
    try { writeFileSync(path, data, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || hash(readFileSync(path)) !== address) throw error;
    }
    return address;
  }

  evidence(owner: Owner, address: string) {
    const dir = join(this.home, 'web-check', 'evidence', hash(this.key(owner)).slice(7));
    try {
      const bytes = readFileSync(join(dir, ContentHash.parse(address).slice(7)));
      if (hash(bytes) === address) return bytes;
    } catch { /* same response for missing or damaged objects */ }
    throw new RdError(ErrorCodes.not_found, '证据不存在或摘要不符');
  }

  private unfollow(follow: Follow) {
    clearTimeout(follow.timer);
    if (this.follows.get(follow.owner.projectId) === follow) this.follows.delete(follow.owner.projectId);
  }

  // The grant never outlives the session or process. A new plan needs a new confirmation.
  private watch(follow: Follow) {
    const { owner, run, seen } = follow;
    const project = owner.projectId;
    const active = () => this.follows.get(project) === follow && Date.now() < follow.until && seen.size < 4;
    const poll = async () => {
      if (!active()) return this.unfollow(follow);
      try {
        if (!this.jobs.has(project)) {
          const { sha } = await this.position(owner, run.employeeId);
          if (!active()) return this.unfollow(follow);
          if (!seen.has(sha)) {
            await this.command(owner, { action: 'run', requestId: randomUUID(), confirmed: true, employeeId: run.employeeId,
              scope: run.scope, revision: run.mapRevision!, repair: false, sha }, follow);
            seen.add(sha);
          }
        }
      } catch { return this.unfollow(follow); }
      if (active()) this.watch(follow);
      else this.unfollow(follow);
    };
    follow.timer = setTimeout(() => { void poll(); }, Math.min(300000, Math.max(0, follow.until - Date.now())));
    follow.timer.unref();
  }

  async command(owner: Owner, body: WebCheckCommand, trigger?: Follow): Promise<WebCheckView> {
    const key = this.key(owner);
    const projectId = owner.projectId;
    const existing = this.jobs.get(projectId);
    const follow = this.follows.get(projectId);
    if (body.action === 'stop' || body.action === 'unfollow') {
      if (body.action === 'stop' && existing?.key === key && existing.run.id === body.runId) {
        existing.controller.abort();
        if (follow?.key === key) this.unfollow(follow);
      }
      if (body.action === 'unfollow' && follow?.key === key && follow.run.id === body.runId) {
        this.unfollow(follow);
        if (existing?.run.triggeredBy === body.runId) existing.controller.abort();
      }
      return this.view(owner);
    }
    const idem = key + ':command:' + body.requestId;
    const stored = () => this.store.getSetting(idem) as { digest: string; id: string } | null;
    const old = stored();
    if (old) {
      if (old.digest !== requestHash(body)) throw new RdError(ErrorCodes.conflict, '请求标识已用于其他操作');
      return this.view(owner, old.id);
    }
    if (existing || this.store.getSetting(leaseKey(projectId)) || !this.cp.webCheckCapacity(projectId)) throw busy();
    const { employeeId, sha } = body;
    const repair = body.action === 'run' && body.repair;
    const position = await this.position(owner, employeeId).catch(() => {
      throw new RdError(ErrorCodes.not_ready, '无法确认当前基线、员工或仓库权限');
    });
    if (stored()) return this.command(owner, body, trigger);
    if (this.closing || this.jobs.has(projectId) || this.store.getSetting(leaseKey(projectId)) || !this.cp.webCheckCapacity(projectId)) throw busy();
    if (trigger && (this.follows.get(projectId) !== trigger || trigger.until <= Date.now())) throw denied();
    const granted = this.permission(owner, employeeId, repair);
    const index = this.index(key);
    const map = body.action === 'run' ? this.map(key, index.map) : undefined;
    if (granted.key !== key || position.sha !== sha ||
      body.action === 'run' && (!map || body.revision !== map.revision || (map.site && ancillaryIndex(map.site.entry)) || map.environment !== granted.environment ||
        !body.scope.every(id => map.routes.some(r => r.id === id && (!repair || allowedPath(r, map.controls)))))) {
      throw new RdError(ErrorCodes.version_conflict, '提交、授权或地图已变化，请刷新或重新建图');
    }
    if (body.action === 'run' && map) {
      const { blocked } = webMapReadiness(map.samples);
      if (body.scope.some(id => blocked.has(id)))
        throw new RdError(ErrorCodes.not_ready, '所选路径在建图时受阻。请改选其他路径，或在预览可用后重新建图。');
    }
    const run = WebRun.parse({ source: position.source, triggeredBy: trigger?.run.id, worker: this.image.split('@')[1],
      actor: operator(owner), projectId, employeeId, employeeRevision: granted.revision,
      environment: granted.environment, mapRevision: map?.revision, scope: body.action === 'run' ? body.scope : [], sha,
      id: randomUUID(), requestId: body.requestId, repair, startedAt: now(), status: 'running', message: '正在检查授权和运行环境。',
      calls: [], passes: [], candidates: [] });
    const job: Job = { position, owner, key, controller: new AbortController(), run };
    this.store.atomic(() => {
      this.store.setSetting(idem, { id: run.id, digest: requestHash(body) });
      this.store.setSetting(key, { ...index, ids: [run.id, ...index.ids.slice(0, 30)] });
      this.store.setSetting(runKey(key, run.id), run);
      this.store.setSetting(leaseKey(projectId), { taskId: run.id, key });
    });
    if (!trigger) {
      const prior = this.follows.get(projectId);
      if (prior) this.unfollow(prior);
      if (body.action === 'run' && body.follow) {
        const grant = { owner, run, key, seen: new Set([sha]), until: Date.now() + 3600000 };
        this.follows.set(projectId, grant);
        this.watch(grant);
      }
    }
    this.jobs.set(projectId, job);
    job.pending = this.execute(job, map);
    return this.view(owner);
  }

  private async execute(job: Job, map?: WebMap) {
    const { owner, key, run, controller } = job;
    const { projectId, employeeId } = run;
    const timeout = AbortSignal.timeout(30 * 60_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const persist = () => this.store.setSetting(runKey(key, run.id), WebRun.parse(run));
    const announce = (message: string) => { run.message = message; persist(); };
    const save = (bytes: Buffer | string) => this.artifact(key, bytes);
    const lease: Lease = { key, taskId: run.id };
    const guard = () => {
      signal.throwIfAborted();
      const current = this.permission(owner, employeeId, run.repair);
      requireWeb(current.environment === run.environment && current.key === key, '员工、岗位或项目授权发生变化');
      return current;
    };
    const check = async (final = false) => {
      const { project } = guard();
      const paths = await this.cp.explorationScope(projectId, employeeId, this.enterprise, 'global',
        run.repair ? ['run_tests', 'edit_code'] : ['run_tests']);
      guard();
      if (job.position.source === 'checkout' || final) {
        const latest = job.position.source === 'checkout' ? head(project.repo_path, project.base_branch, this.home) :
          (await this.position(owner, employeeId)).sha;
        guard();
        requireWeb(latest === run.sha, '基线已变化，旧证据不能用于新版本');
      }
      return paths;
    };
    const monitor = setInterval(() => {
      try { guard(); } catch { controller.abort(); }
    }, 1500);
    try {
      const protectedPaths = await check();
      if (job.position.prepare) {
        announce('正在同步已确认的 GitHub 提交，首次检出可能需要几分钟');
        try { await job.position.prepare(signal); }
        catch { throw new WebBlocked('未能同步确认的 GitHub 提交。请检查仓库连接并重试，未使用旧版本'); }
      }
      const { model } = guard();
      const repo = new WebSource(job.position.repoPath, this.home, run.id, run.sha, protectedPaths);
      const ask = dshAsk(this.home, model, signal, call => { run.calls.push(call); persist(); }, check);
      requireWeb(!map || (repo.runtime ?? null) === (map.preview === 'dsh' || map.preview === 'asgi' ? map.preview : null),
        '产品运行入口已变化，请重新建图。');
      const outlineOnly = async (product: NonNullable<ReturnType<typeof productIndex>>, reason = '') => {
        requireWeb(!map, '产品入口已变化。已停止沿用旧网页，请重新建图。');
        const label = product.kind === 'desktop' ? '桌面客户端' : '后端服务';
        announce(`已找到 ${product.facts.length} 处${label}源码入口，正在结合相关测试整理路径。`);
        const outline = await outlineProduct(product, ask);
        await check(true);
        // Revoke any previously selected Web plan without deleting its historical evidence.
        this.store.setSetting(key, { ids: this.index(key).ids });
        run.outline = outline;
        run.status = 'outline';
        run.message = `${reason}${label} · ${outline.paths.length} 条源码路径，尚未执行。`;
      };
      const product = repo.runtime ? undefined : productIndex(repo);
      if (product) return await outlineOnly(product);
      const preview = map ?? repo.discover();
      const execute = async (phase: WebRun['passes'][number]['phase'], sha: string,
        paths: (WebMap['routes'][number] & { variant: boolean })[]) => {
        await check();
        const result = await probe(this.provider, { id: run.id, employeeId, signal, phase, repo, sha, paths,
          preview: preview.preview, site: preview.site, entryPath: preview.entryPath, controls: map?.controls ?? run.survey?.controls ?? [], save,
          persist: sandboxId => {
            lease.sandboxId = sandboxId;
            this.store.setSetting(leaseKey(projectId), lease);
          } });
        run.passes.push(result.pass);
        persist();
        await check();
        if (result.blocked) throw new WebBlocked(result.blocked);
        return result;
      };
      if (map) {
        await exercise(run, map, repo, ask, async (phase, sha, paths) => (await execute(phase, sha, paths)).pass,
          message => { if (run.status === 'running') announce(message); else run.message = message; }, save);
        await check(true);
      } else {
        const api = preview.preview === 'asgi';
        announce(api ? '正在启动当前提交的服务，读取接口声明，查找可在临时数据库验证的操作。' :
          preview.preview === 'dsh' ? '正在从当前提交构建 Web 客户端，用独立配置启动 DSH 并实拍页面。' :
            '正在独立环境打开预览，查找可用的按钮、输入框和子页面。');
        const discovered = await execute('discover', run.sha, []).catch(async error => {
          if (error instanceof MissingRuntime) {
            const index = productIndex(repo);
            if (index) { await outlineOnly(index, error.message); return; }
          }
          throw error;
        });
        if (!discovered) return;
        const { controls, scenes, labels, pass } = discovered;
        run.survey = WebSurvey.parse({ entry: pass.entry, http: pass.http, controls, scenes, hints: preview.hints,
          preview: preview.preview, site: preview.site, entryPath: preview.entryPath, sources: preview.sources });
        requireWeb(controls.some(c => !c.blocked && !c.readOnly), '没有可安全操作的入口，请核对测试身份或预览');
        announce(api ? `已读取 ${pass.http?.operations} 个接口路径，正在从 ${controls.length} 项可测操作整理业务路径。` : `已实拍入口和 ${scenes.length} 个页面状态，正在结合已有测试整理常用操作。`);
        const titles = 'titles' in preview ? preview.titles : '';
        const routes = api ? await mapApiPaths(ask, controls, titles) : await mapPaths(ask, controls, labels, titles, scenes, announce);
        // Preview only inside the disposable sandbox. A sample can never
        // serve as the baseline or the independent verdict of a confirmed run.
        const samples = [];
        for (let i = 0; i < routes.length; i += 5) {
          const batch = routes.slice(i, i + 5).map(route => ({ ...route, variant: false }));
          announce(`已归纳 ${routes.length} 条候选，正在逐步${api ? '实测' : '实拍'}第 ${i + 1} 至 ${i + batch.length} 条`);
          const result = await execute('preview', run.sha, batch);
          samples.push(...result.pass.walks);
        }
        await check(true);
        const content = WebMapBody.parse({ ...run.survey, projectId, sha: run.sha, environment: run.environment, at: now(),
          samples, routes, discovery: run.calls.at(-1) });
        run.mapRevision = requestHash(content);
        const draft = WebMap.parse({ ...content, revision: run.mapRevision });
        this.store.setSetting(mapKey(key, draft.revision), draft);
        this.store.setSetting(key, { ...this.index(key), map: draft.revision });
        delete run.survey;
        const readiness = webMapReadiness(samples, api);
        run.status = readiness.status;
        run.message = readiness.message;
      }
    } catch (error) {
      run.status = controller.signal.aborted ? 'stopped' : 'blocked';
      run.message = controller.signal.aborted ? '操作已停止，或授权已撤回。' : timeout.aborted ? '这次检查超时了。请查看已完成的操作，缩小范围后再试。' :
        error instanceof WebBlocked ? error.message : '没能完成检查。请核对运行环境、权限和执行记录。';
      for (const candidate of run.candidates) if (candidate.status !== 'rejected') candidate.status = 'blocked';
    } finally {
      const follow = this.follows.get(projectId);
      if (follow?.key === key && ['blocked', 'failed', 'stopped'].includes(run.status)) this.unfollow(follow);
      clearInterval(monitor);
      run.endedAt = now();
      persist();
      this.jobs.delete(projectId);
      if (!lease.sandboxId) this.store.setSetting(leaseKey(projectId), null);
      this.store.audit('web-check.' + run.status, '产品走查 ' + run.id + ' · ' + run.sha, { employeeId });
    }
  }
}

function stripRevision(map: WebMap) {
  const { revision: _revision, ...body } = map;
  return body;
}
