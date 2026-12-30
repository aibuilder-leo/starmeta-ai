import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ContentHash, DesktopCase, DesktopCodingCall, DesktopMap, DesktopMapContent, DesktopProof, DesktopRun, ErrorCodes, RdError,
  type DesktopCommand, type DesktopMapView, type DesktopTaskView } from '@starmeta-ai/contracts/rd';
import type { Store, TaskRow } from '../store';
import { gitOk } from '../git';
import { calibrationValid, validateProof, verdict, verificationInputs } from './decision';
import { DesktopBlocked, digest, now, requireDesktop, routes } from './recipes';
import type { DesktopReviewer } from './reviewer';
import type { DesktopDriver, Trial } from './studio';

const all = DesktopCase.options;
type RunInput = {
  task: TaskRow; goal: string; signal: AbortSignal; active(): boolean;
  candidate?: { sha: string; exhausted: boolean };
};
const failure = (cause: unknown) => cause instanceof DesktopBlocked ? cause.message : '桌面或独立模型不可用，请核对环境后重试';
const denied = () => new RdError(ErrorCodes.unauthorized_action, '该项目未授权桌面验收');

export function desktopRevision(store: Store, taskId: string) {
  return store.database.get<{ sha256: string }>(
    "SELECT sha256 FROM artifacts WHERE task_id=? AND kind='desktop_map' LIMIT 1", taskId)?.sha256;
}
export const hasDesktopMap = (store: Store, taskId: string) => desktopRevision(store, taskId) !== undefined;

function readMap(raw: unknown) {
  const map = DesktopMap.parse(raw);
  const { revision, ...content } = map;
  if (digest(JSON.stringify(content)) !== revision)
    throw new RdError(ErrorCodes.not_ready, '地图内容与修订摘要不符，请重新走查');
  return map;
}

export function boundMap(store: Store, taskId: string) {
  const item = store.database.get<{ data_json: string; sha256: string }>(
    "SELECT data_json,sha256 FROM artifacts WHERE task_id=? AND kind='desktop_map' LIMIT 1", taskId);
  if (!item) return;
  const map = readMap(JSON.parse(item.data_json));
  if (map.revision !== item.sha256) throw denied();
  return map;
}

function records(store: Store, taskId: string, kind: 'desktop_run' | 'desktop_call'): unknown[] {
  return store.database.all<{ data_json: string; sha256: string }>(
    'SELECT data_json,sha256 FROM artifacts WHERE task_id=? AND kind=? ORDER BY rowid', taskId, kind)
    .map(row => {
      if (digest(row.data_json) !== row.sha256) throw new RdError(ErrorCodes.not_ready, '桌面记录与证据摘要不符');
      return JSON.parse(row.data_json);
    });
}
export function desktopHistory(store: Store, taskId: string): DesktopRun[] {
  return records(store, taskId, 'desktop_run').map(item => DesktopRun.parse(item));
}

/** One explicitly enrolled local project and one exclusive desktop. */
export class DesktopPilot {
  readonly projectId: string;
  private readonly setting: string;
  private readonly frames: string;
  private active?: AbortController;
  private readonly closed = new AbortController();

  constructor(private readonly store: Store, private readonly driver: DesktopDriver, private readonly reviewer: DesktopReviewer,
    private readonly home: string) {
    this.projectId = driver.config.projectId;
    this.setting = 'desktop:' + this.projectId;
    this.frames = join(home, 'desktop', digest(this.projectId).slice(7));
  }
  close() { this.closed.abort(); this.active?.abort(); }
  approved(revision: string) {
    const state = this.store.getSetting(this.setting) as DesktopMapView | null;
    return !this.closed.signal.aborted && state?.approved?.revision === revision;
  }
  private settings(): DesktopMapView {
    const raw = this.store.getSetting(this.setting) as DesktopMapView | null;
    return { ...(raw?.approved ? { approved: readMap(raw.approved) } : {}),
      ...(raw?.draft ? { draft: readMap(raw.draft) } : {}), ...(raw?.error ? { error: raw.error } : {}) };
  }
  private assertProject(projectId: string) {
    if (this.projectId !== projectId) throw denied();
    return this.store.mustProject(projectId);
  }
  private async current(map: DesktopMap) {
    const project = this.assertProject(map.projectId);
    return this.driver.config.baseSha === map.calibration.sha &&
      gitOk(project.repo_path, ['rev-parse', '--verify', '--end-of-options', project.base_branch + '^{commit}'], this.home) === map.calibration.sha
      && await this.driver.environment() === map.environment;
  }
  async view(id: string): Promise<DesktopMapView> {
    this.assertProject(id);
    const state = this.settings();
    const map = state.draft ?? state.approved;
    return { ...state, busy: !!this.active, stale: Boolean(map && !await this.current(map).catch(() => false)) };
  }
  private async exclusive<T>(outer: AbortSignal, allowed: () => boolean, work: (s: AbortSignal) => Promise<T>) {
    if (this.active) throw new RdError(ErrorCodes.conflict, '验收机正在执行另一轮任务');
    const controller = new AbortController();
    this.active = controller;
    const signal = AbortSignal.any([controller.signal, this.closed.signal, outer]);
    const check = () => {
      try { if (this.store.getSetting('kill_switch') === true || !allowed()) controller.abort(); }
      catch { controller.abort(); }
    };
    const timer = setInterval(check, 800);
    try {
      check();
      signal.throwIfAborted();
      const value = await work(signal);
      check();
      signal.throwIfAborted();
      return value;
    } finally { clearInterval(timer); this.active = undefined; }
  }
  private save = async (frame: Buffer) => {
    const hash = digest(frame);
    await mkdir(this.frames, { recursive: true, mode: 0o700 });
    await writeFile(join(this.frames, hash.slice(7) + '.png'), frame, { mode: 0o600 });
    return hash;
  };
  async image(id: string, hash: string) {
    this.assertProject(id);
    if (!ContentHash.safeParse(hash).success) throw denied();
    const data = await readFile(join(this.frames, hash.slice(7) + '.png')).catch(() => undefined);
    if (!data || digest(data) !== hash) throw new RdError(ErrorCodes.not_found, '截图缺失或摘要不一致');
    return data;
  }
  private async assertFrames(proofs: DesktopProof[]) {
    for (const proof of proofs) for (const check of proof.checks) for (const step of check.steps)
      await this.image(this.projectId, step.image);
  }

  async command(id: string, body: DesktopCommand) {
    const project = this.assertProject(id);
    const state = this.settings();
    if (body.action === 'revoke') {
      if (state.approved?.revision !== body.revision) throw denied();
      this.store.setSetting(this.setting, { ...state, approved: undefined });
      this.active?.abort();
      this.store.audit('desktop.revoke', '已停用桌面地图 ' + body.revision, {});
      return this.view(id);
    }
    if (this.store.getSetting('kill_switch') === true) throw denied();
    if (body.action === 'approve') {
      const map = state.draft;
      if (!map || map.revision !== body.revision || !await this.current(map)) throw denied();
      await this.assertFrames([map.calibration]);
      if (this.active || this.settings().draft?.revision !== body.revision || this.store.getSetting('kill_switch') === true) throw denied();
      this.store.setSetting(this.setting, { approved: map });
      this.store.audit('desktop.approve', '已确认桌面地图 ' + map.revision, {});
      return this.view(id);
    }
    const sha = this.driver.config.baseSha;
    if (gitOk(project.repo_path, ['rev-parse', '--verify', '--end-of-options', project.base_branch + '^{commit}'], this.home) !== sha)
      throw new RdError(ErrorCodes.conflict, '项目基线已变化，请重新指定试点提交');
    try {
      const map = await this.exclusive(AbortSignal.timeout(480_000), () => true, async signal => {
        const environment = await this.driver.environment();
        const { value, round } = await this.reviewer.discover(project.repo_path, sha, signal);
        const calibration = DesktopProof.parse(await this.driver.run({ phase: 'map', repo: project.repo_path, sha, signal, save: this.save,
          plan: { ids: all, edit: '仅在工作日发送巡检简报', query: '巡检' } }));
        requireDesktop(calibration.sha === sha && calibrationValid(calibration),
          calibration.checks.find(c => c.outcome === 'blocked')?.actual ?? '走查没有覆盖全部受控操作');
        const data = DesktopMapContent.parse({ projectId: id, environment, discovery: round, calibration,
          routes: value.routes.map(({ id: key, title }) => ({ ...routes[key], title })) });
        const draft = DesktopMap.parse({ ...data, revision: digest(JSON.stringify(data)) });
        requireDesktop(await this.current(draft), '走查中版本已变化');
        return draft;
      });
      this.store.setSetting(this.setting, { approved: this.settings().approved, draft: map });
      this.store.audit('desktop.discover', '已走查 Studio ' + map.revision, {});
    } catch (error) {
      if (error instanceof RdError) throw error;
      const message = failure(error);
      this.store.setSetting(this.setting, { ...this.settings(), error: message });
      throw new RdError(ErrorCodes.not_ready, message);
    }
    return this.view(id);
  }

  forTask(task: TaskRow): DesktopTaskView | undefined {
    if (task.project_id !== this.projectId || task.task_kind !== 'coding' || task.work_kind !== 'code' || task.parent_task_id) return;
    const map = boundMap(this.store, task.id);
    if (map) return { map, bound: true, runs: desktopHistory(this.store, task.id),
      calls: records(this.store, task.id, 'desktop_call').map(item => DesktopCodingCall.parse(item)) };
  }
  bind(task: TaskRow, revision: string) {
    const map = this.settings().approved;
    if (!map || this.active || task.project_id !== this.projectId || task.task_kind !== 'coding' || task.work_kind !== 'code'
      || task.parent_task_id || task.source_kind !== 'web' || task.runner_pref !== 'local' || task.base_sha !== map.calibration.sha
      || map.revision !== revision || hasDesktopMap(this.store, task.id)) throw denied();
    this.store.putArtifact({ taskId: task.id, kind: 'desktop_map', path: '', data: map,
      sha256: revision, baseSha: map.calibration.sha, deliveryVersion: 1 });
  }

  async execute(input: RunInput, map: DesktopMap): Promise<DesktopRun> {
    const { task, candidate, goal } = input;
    const runs = desktopHistory(this.store, task.id);
    const sha = candidate?.sha ?? map.calibration.sha;
    const ordinal = candidate ? runs.filter(r => r.ordinal && r.status !== 'blocked').length + 1 : 0;
    const record: DesktopRun = { id: randomUUID(), sha, ordinal, revision: map.revision, at: now(), rounds: [], proofs: [],
      status: 'blocked', reason: '未完成桌面检查' };
    const repo = candidate ? task.workspace_path : this.assertProject(task.project_id).repo_path;
    const allowed = () => input.active() && this.approved(map.revision);
    const run = async (signal: AbortSignal, phase: Trial['phase'], plan: Trial['plan']) => {
      const proof = DesktopProof.parse(await this.driver.run({ sha, phase, repo: repo!, save: this.save, plan, signal }));
      record.proofs.push(proof);
      validateProof(map, proof, sha, phase, plan.ids);
      requireDesktop(!runs.some(r => r.proofs.some(p => p.profile === proof.profile || p.id === proof.id
        || (p.turn && proof.turn && (p.turn.marker === proof.turn.marker || p.turn.requestId === proof.turn.requestId
          || p.turn.session === proof.turn.session || p.turn.request === proof.turn.request)))),
      '发现已使用的会话或回执');
      return proof;
    };
    try {
      await this.exclusive(input.signal, allowed, async signal => {
        requireDesktop(repo && task.base_sha === map.calibration.sha && task.project_id === map.projectId
          && await this.current(map), '窗口或项目版本已变化，请重新校准地图');
        await this.assertFrames([map.calibration, ...runs.flatMap(r => r.proofs)]);
        if (!candidate) {
          const match = await this.reviewer.match(goal, map, signal);
          record.rounds.push(match.round);
          const path = match.value.path;
          if (path === 'none') {
            record.status = 'not_reproduced';
            record.reason = '没有匹配到已授权的操作路径，尚未操作客户端';
            return;
          }
          const proof = await run(signal, 'reproduce', { ids: [path], query: '巡检', edit: '保留巡检草稿的改动' });
          const original = proof.checks[0]!;
          record.status = original.outcome === 'fail' ? 'reproduced' : 'not_reproduced';
          record.reason = original.id + '　' + original.actual;
        } else {
          requireDesktop(runs.some(r => r.status === 'reproduced' && r.sha === map.calibration.sha), '缺少本次任务的自主复现记录');
          requireDesktop(!runs.some(r => r.sha === sha && ['rework', 'exhausted'].includes(r.status)), '拒绝重复派发相同的失败提交');
          const { value: inputs, round } = await this.reviewer.probe(goal, map, signal);
          record.rounds.push(round);
          record.inputs = verificationInputs(runs, inputs);
          const plan = { ids: all, ...record.inputs };
          const proof = await run(signal, 'verify', plan);
          const judge = await this.reviewer.judge(goal, proof.checks, signal);
          record.rounds.push(judge.round);
          const failed = proof.checks.filter(c => c.outcome === 'fail').map(c => c.id);
          const replay = failed.length && judge.value.verdict === 'fail' ? await run(signal, 'confirm', { ...plan, ids: failed }) : undefined;
          const decision = verdict(proof, judge.value, replay);
          record.status = decision.passed ? 'pass' : candidate.exhausted ? 'exhausted' : 'rework';
          record.reason = decision.reason;
        }
        await this.assertFrames(record.proofs);
        requireDesktop(await this.current(map), '走查后版本已变化');
      });
    } catch (error) {
      record.status = 'blocked';
      record.reason = failure(error);
    }
    return DesktopRun.parse(record);
  }
}
