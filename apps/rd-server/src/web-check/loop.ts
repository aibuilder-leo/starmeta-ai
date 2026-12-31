import { randomUUID } from 'node:crypto';
import type { WebControl, WebMap, WebPass, WebRoute, WebRun, WebWalk } from '@starmeta-ai/contracts/rd';
import { develop, judge, type Ask, type RepairAttempt } from './model';
import { now, requireWeb, type WebSource } from './source';

type Path = WebRoute & { variant: boolean };
type Runner = (phase: WebPass['phase'], sha: string, paths: Path[]) => Promise<WebPass>;
export function variation(route: WebRoute, salt: string, controls: WebControl[] = []): Path | undefined {
  if (route.expect.some(([, rule, test]) => rule === 'http' && test.includes('分页'))) return { ...route, variant: true };
  const swaps = new Map<string, string>();
  for (const [key, op, original] of route.actions) {
    if (op !== 'fill' || !original || original.length > 215) continue;
    if (!route.expect.some(([k, rule, v]) => k === key && rule === 'value' && v === original)) continue;
    const limit = controls.find(c => c.key === key)?.maxLength;
    const numeric = /^\d{1,8}$/.test(original);
    // Use the bound measured on the healthy map, never a candidate's new limit.
    const text = numeric ? String(Number(original) + 1) : original + ' ' + salt;
    const changed = limit && !numeric && original.length < limit ? (original + salt).padEnd(limit, '验').slice(0, limit) : text;
    if (!limit || changed.length <= limit) swaps.set(key, changed);
  }
  // Only vary inputs with a known oracle. Derived values (e.g. a calculation)
  // cannot be reused with arbitrary new inputs.
  if (!swaps.size || route.expect.some(([, rule]) => ['text', 'absent', 'content', 'results'].includes(rule))) return;
  return { ...route, variant: true,
    actions: route.actions.map(([key, op, v]) => [key, op, op === 'fill' ? swaps.get(key) ?? v : v]),
    expect: route.expect.map(([key, rule, v]) => [key, rule, rule === 'value' ? swaps.get(key) ?? v : v]) };
}

export function counterexample(walk: WebWalk) {
  return JSON.stringify([walk.route, walk.frames.at(-1)?.observations.filter(o => !o.ok)]);
}
const blocked = (pass: WebPass) => pass.walks.find(w => w.outcome === 'blocked');
const failures = (pass: WebPass) => pass.walks.filter(w => w.outcome === 'fail');
export function reviewDecision(pass: WebPass, verdict: 'pass' | 'fail' | 'unclear') {
  if (!pass.walks.length || blocked(pass) || verdict === 'unclear') return 'blocked';
  if (failures(pass).length) return 'rejected';
  return verdict === 'pass' ? 'accepted' : 'blocked';
}

export async function exercise(run: WebRun, map: WebMap, repo: WebSource, ask: Ask, probe: Runner,
  announce: (message: string) => void, save: (diff: string) => string) {
  const sandboxes = new Set<string>();
  const verifyFresh: Runner = async (phase, sha, routes) => {
    const pass = await probe(phase, sha, routes);
    requireWeb(!sandboxes.has(pass.sandbox) && pass.sha === sha && pass.phase === phase &&
      pass.walks.length === routes.length && routes.every((r, i) => pass.walks[i]?.route === r.id && pass.walks[i]?.variant === r.variant),
    '请核对隔离环境、提交版本和选中的操作，确认一致后再试。');
    sandboxes.add(pass.sandbox);
    return pass;
  };
  const paths = run.scope.map(id => ({ ...map.routes.find(p => p.id === id)!, variant: false }));
  const finish = (status: WebRun['status'], message: string) => { run.status = status; announce(message); };
  announce('正在用选定的版本逐项操作。');
  const baseline = await verifyFresh('walk', run.sha, paths);
  requireWeb(!blocked(baseline), blocked(baseline)?.note || '没能完成操作，还不能判断产品是否有问题。');
  if (!failures(baseline).length) {
    announce('正在独立核对实测结果。');
    const result = await judge(ask, paths, baseline.walks);
    requireWeb(reviewDecision(baseline, result.verdict) === 'accepted', '验收结论和实测结果不一致，请核对操作记录。');
    return finish('passed', '选中的操作都符合预期，没有改代码。');
  }
  announce('有操作没达到预期，正在换一个干净的环境再试一次。');
  const replay = await verifyFresh('replay', run.sha, paths);
  requireWeb(!blocked(replay) &&
    JSON.stringify(failures(baseline).map(counterexample)) === JSON.stringify(failures(replay).map(counterexample)),
  '两次操作的结果不一样。已保留记录，没有改代码。');
  const evidence = await judge(ask, paths, replay.walks);
  requireWeb(evidence.verdict === 'fail', '还不能确定是产品问题，请核对两次操作的记录。');
  if (!run.repair) return finish('reproduced', '两个环境均与预期不符。请核对预期与产品约定。本次仅走查，未改代码。');
  let pending = failures(replay);
  const previous: RepairAttempt[] = [];
  const salt = randomUUID().slice(0, 6);
  const variants = paths.map(p => variation(p, salt, map.controls)).filter((p): p is Path => !!p);
  const checks = [...paths, ...variants];
  let from = run.sha;
  for (let attempt = 1; attempt <= 3; attempt++) {
    announce(attempt === 1 ? '正在查找并修复第一个没通过的问题。' : '上次修改没通过验收，正在第 ' + (attempt - 1) + ' 次返工。');
    const issue = pending[0]!;
    const route = checks.find(r => r.id === issue.route && r.variant === issue.variant)!;
    const patch = await develop(ask, repo, from, map.sha, map.controls, route, issue, previous);
    const candidate: WebRun['candidates'][number] = { sha: patch.sha, from, files: patch.files, patch: save(patch.diff),
      at: now(), attempt, status: 'checking' };
    run.candidates.push(candidate);
    announce('第 ' + attempt + ' 版已改好。正在用新沙箱重试原来的操作，顺带检查相关功能。');
    const verify = await verifyFresh('verify', patch.sha, checks);
    if (blocked(verify)) {
      candidate.status = 'blocked';
      return finish('blocked', blocked(verify)?.note || '没能在新环境中完成操作，还不能判断是否修好。');
    }
    announce('正在单独验收。只看实测记录和确认的预期，不参考开发过程。');
    const result = await judge(ask, checks, verify.walks);
    candidate.status = reviewDecision(verify, result.verdict);
    if (candidate.status === 'accepted') return finish('review', '本版已通过独立验收，请负责人审查改动。代码尚未发布。');
    if (candidate.status === 'blocked') return finish('blocked', '验收结论和实测结果不一致，请核对操作记录。');
    // A different wrong value is not progress. Compare the same assertion on the same input.
    const remaining = failures(verify);
    const retained = pending.some(before => {
      const after = remaining.find(w => w.route === before.route && w.variant === before.variant);
      return !after || before.frames.at(-1)!.observations.some((o, i) => !o.ok && after.frames.at(-1)!.observations[i]!.ok);
    });
    previous.push({ files: patch.files, retained });
    if (retained) {
      pending = remaining;
      from = patch.sha;
    }
  }
  finish('failed', '三版修改都没通过验收。已停止返工，请查看失败的操作记录。');
}
