import { DesktopInputs, type DesktopCase, type DesktopMap, type DesktopProof, type DesktopRun } from '@starmeta-ai/contracts/rd';
import { complete, requireDesktop, routes, sameCandidate } from './recipes';

export function calibrationValid(proof: DesktopProof) {
  return complete(proof, Object.keys(routes) as DesktopCase[]) && proof.checks.some(c => c.id === 'M01' && c.outcome === 'pass')
    && Boolean(proof.turn);
}

export function validateProof(map: DesktopMap, proof: DesktopProof, sha: string, phase: DesktopProof['phase'], ids: DesktopCase[]) {
  const base = map.calibration;
  const blocked = proof.checks.find(c => c.outcome === 'blocked');
  requireDesktop(!blocked, blocked?.actual ?? '桌面步骤未完成');
  requireDesktop(proof.sha === sha && proof.phase === phase && proof.client === proof.loaded && complete(proof, ids)
    && proof.host === base.host && proof.plugin === base.plugin && proof.dsh === base.dsh && proof.arch === base.arch
    && proof.electron === base.electron && proof.id !== base.id && proof.profile !== base.profile
    && (sha !== base.sha || proof.client === base.client)
    && (!ids.includes('M01') || (proof.turn && proof.turn.model === base.turn?.model
      && proof.turn.marker !== base.turn?.marker && proof.turn.session !== base.turn?.session
      && proof.turn.requestId !== base.turn?.requestId && proof.turn.request !== base.turn?.request)),
  '版本、步骤、独立环境或模型回执不匹配，暂停送审');
}

// Preserve the exact input for every confirmed counterexample. The reviewer
// may vary other checks. Earlier pilot records only stored the observed steps.
export function verificationInputs(runs: DesktopRun[], proposal: DesktopInputs): DesktopInputs {
  let { query, edit } = proposal;
  for (const run of runs) {
    if (run.status !== 'rework') continue;
    const confirmed = run.proofs.find(p => p.phase === 'confirm');
    requireDesktop(confirmed?.checks.length, '缺少反例复查记录');
    for (const check of confirmed.checks) {
      if (check.id === 'D02') query = run.inputs?.query ?? DesktopInputs.shape.query.parse(
        /^「仅本地」，搜索「([^」]+)」，命中巡检助手$/.exec(check.steps[1]?.observed ?? '')?.[1]);
      if (check.id === 'D03') edit = run.inputs?.edit ?? DesktopInputs.shape.edit.parse(
        /^修改描述为「([^」]+)」，未保存$/.exec(check.steps[2]?.observed ?? '')?.[1]);
    }
  }
  return { query, edit };
}

export function verdict(proof: DesktopProof, review: { verdict: string; failed: DesktopCase[] }, replay?: DesktopProof) {
  const failed = proof.checks.filter(c => c.outcome === 'fail');
  const ids = failed.map(c => c.id);
  requireDesktop(!proof.checks.some(c => c.outcome === 'blocked') && review.verdict === (ids.length ? 'fail' : 'pass')
    && ids.length === review.failed.length && ids.every(id => review.failed.includes(id)), '模型判定与窗口观察不一致，转人工核对');
  if (!failed.length) return { passed: true, reason: '原问题、相邻路径与模型回合全部通过' };
  requireDesktop(!ids.includes('M01') && replay && sameCandidate(proof, replay) && complete(replay, ids)
    && failed.every(c => replay.checks.some(r => r.id === c.id && r.outcome === 'fail' && r.actual === c.actual)),
  '反例无法在同一候选的干净环境稳定复现，不自动返工');
  // Only the counterexample and product requirements are returned. No review
  // session, raw model messages or mutable worktree is shared with the developer.
  const reason = failed.map(c => [c.id, routes[c.id].actions.join(' → '),
    ...c.steps.filter(s => /修改描述|筛选|搜索/.test(s.action)).map(s => s.observed),
    '预期' + routes[c.id].expected, '实际' + c.actual].join('　')).join('\n');
  return { passed: false, reason: reason.slice(0, 640) };
}
