import { randomUUID } from 'node:crypto';
import type { WebMap, WebPass, WebRoute, WebRun, WebWalk } from '@starmeta-ai/contracts/rd';
import { develop, judge, type Ask } from './model';
import { now, requireWeb, type WebSource } from './source';

type Path = WebRoute & { variant: boolean };
type Runner = (phase: WebPass['phase'], sha: string, paths: Path[]) => Promise<WebPass>;
export function variation(route: WebRoute, salt: string): Path | undefined {
  const swaps = new Map(route.actions.filter(([, op, value]) => op === 'fill' && value && value.length <= 215)
    .map(([, , v]) => [v, /^\d{1,8}$/.test(v) ? String(Number(v) + 1) : v + ' ' + salt]));
  // Only vary inputs with a known oracle. Derived values (e.g. a calculation)
  // cannot be reused with arbitrary new inputs.
  if (!swaps.size || !route.expect.some(([, rule, value]) => rule === 'value' && swaps.has(value)) ||
      route.expect.some(([, rule, v]) => ['text', 'absent', 'content', 'value'].includes(rule) && !swaps.has(v))) return;
  return { ...route, variant: true,
    actions: route.actions.map(([key, op, v]) => [key, op, op === 'fill' ? swaps.get(v) ?? v : v]),
    expect: route.expect.map(([key, rule, v]) => [key, rule, rule === 'value' ? swaps.get(v) ?? v : v]) };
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
    '独立环境、版本或走查范围未确认');
    sandboxes.add(pass.sandbox);
    return pass;
  };
  const paths = run.scope.map(id => ({ ...map.routes.find(p => p.id === id)!, variant: false }));
  const finish = (status: WebRun['status'], message: string) => { run.status = status; announce(message); };
  announce('在固定提交上走查已确认的路径');
  const baseline = await verifyFresh('walk', run.sha, paths);
  requireWeb(!blocked(baseline), blocked(baseline)?.note || '入口受阻，未判定产品缺陷');
  if (!failures(baseline).length) {
    announce('独立会话正在核对实测结果');
    const result = await judge(ask, paths, baseline.walks);
    requireWeb(reviewDecision(baseline, result.verdict) === 'accepted', '实测与独立判断不一致，等待复核');
    return finish('passed', '当前提交的所选路径已通过，未生成修改');
  }
  announce('发现反例，正在全新沙箱中复现');
  const replay = await verifyFresh('replay', run.sha, paths);
  requireWeb(!blocked(replay) &&
    JSON.stringify(failures(baseline).map(counterexample)) === JSON.stringify(failures(replay).map(counterexample)),
  '两次独立观察不一致，已保留现场，不自动改代码');
  const evidence = await judge(ask, paths, replay.walks);
  requireWeb(evidence.verdict === 'fail', '独立验收未确认缺陷，等待复核');
  if (!run.repair) return finish('reproduced', '同一反例已复现两次，按授权仅走查');
  let issue = failures(replay)[0]!;
  const previous: string[] = [];
  const salt = randomUUID().slice(0, 6);
  const variants = paths.map(p => variation(p, salt)).filter((p): p is Path => !!p);
  const checks = [...paths, ...variants];
  let from = run.sha;
  for (let attempt = 1; attempt <= 3; attempt++) {
    announce(attempt === 1 ? '研发模型正在定位并修复首个反例' : '独立验收拒绝，自动返工 ' + (attempt - 1) + '/2');
    const route = checks.find(r => r.id === issue.route && r.variant === issue.variant)!;
    const patch = await develop(ask, repo, from, map.sha, map.controls, route, issue, previous);
    const candidate: WebRun['candidates'][number] = { sha: patch.sha, from, files: patch.files, patch: save(patch.diff),
      at: now(), attempt, status: 'checking' };
    run.candidates.push(candidate);
    announce('候选 ' + attempt + ' 已生成，使用全新浏览器核对原例、变体和相邻路径');
    const verify = await verifyFresh('verify', patch.sha, checks);
    if (blocked(verify)) {
      candidate.status = 'blocked';
      return finish('blocked', blocked(verify)?.note || '候选环境受阻，不作缺陷判断');
    }
    announce('独立验收模型核对浏览器实测，不读取研发过程');
    const result = await judge(ask, paths, verify.walks);
    candidate.status = reviewDecision(verify, result.verdict);
    if (candidate.status === 'accepted') return finish('review', '候选已通过独立验收，等待负责人审查。尚未发布');
    if (candidate.status === 'blocked') return finish('blocked', '验收意见与实测结果不一致，请人工复核');
    previous.push(...patch.files);
    issue = failures(verify)[0]!;
    from = patch.sha;
  }
  finish('failed', '三轮候选均未通过，已停止自动返工并保留证据');
}
