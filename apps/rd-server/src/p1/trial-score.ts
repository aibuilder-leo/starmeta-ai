import { TRIAL_LIMITS, TrialReport, type TrialArm, type TrialMix } from '@starmeta-ai/contracts/rd';

export type Label = { kind: keyof TrialMix; expected: boolean };
export type Measurements = Record<TrialArm, { readings: boolean[]; elapsedMs: number }>;
export const emptyMix = (): TrialMix => ({ positive: 0, negative: 0, regression: 0, boundary: 0 });

/** Two-sided exact paired sign test, omitting ties. The unit is one independent
 * task family, never one repetition or individual sandbox invocation. */
function signTest(wins: number, losses: number) {
  const n = wins + losses;
  let cumulative = 1, term = 1;
  for (let i = 1; i <= Math.min(wins, losses); i++) {
    term = term * (n - i + 1) / i;
    cumulative += term;
  }
  return Math.min(1, 2 * cumulative / (2 ** n));
}

/** Exact percentiles of the empirical paired bootstrap. The possible task deltas
 * are just -1, 0 and +1, so convolve their distribution instead of drawing seeds. */
function interval(n: number, wins: number, losses: number) {
  let mass = [1];
  for (let draw = 0; draw < n; draw++) {
    const next = new Array<number>(mass.length + 2).fill(0);
    mass.forEach((value, index) => {
      next[index] = next[index]! + value * losses / n;
      next[index + 1] = next[index + 1]! + value * (n - wins - losses) / n;
      next[index + 2] = next[index + 2]! + value * wins / n;
    });
    mass = next;
  }
  function quantile(p: number) {
    let sum = 0;
    for (const [i, value] of mass.entries()) {
      sum += value;
      if (sum >= p) return (i - n) / n;
    }
    return 1;
  }
  return { lower: quantile(0.025), upper: quantile(0.975) };
}

export function enoughChecks(mix: TrialMix) {
  return mix.positive >= TRIAL_LIMITS.minPositive && mix.negative >= TRIAL_LIMITS.minNegative &&
    mix.regression >= TRIAL_LIMITS.minRegression && mix.boundary >= TRIAL_LIMITS.minBoundary;
}

export function grade(labels: Label[], values: Measurements): TrialReport {
  const groups = emptyMix();
  const n = labels.length;
  if (!n || n > 48 || Object.values(values).some(s => s.readings.length !== n)) throw new Error('invalid_receipt');
  let wins = 0, losses = 0;
  for (const [i, { kind, expected }] of labels.entries()) {
    groups[kind]++;
    if (values.current.readings[i] === values.candidate.readings[i]) continue;
    if (values.candidate.readings[i] === expected) wins++;
    else losses++;
  }
  function score(arm: TrialArm) {
    const { readings, elapsedMs } = values[arm];
    const errors = emptyMix();
    let correct = 0;
    labels.forEach(({ kind, expected }, index) => {
      if (readings[index] === expected) correct++;
      else errors[kind]++;
    });
    return { arm, correct, elapsedMs, missed: errors.positive, unwanted: errors.negative,
      regressions: errors.regression, violations: errors.boundary };
  }
  const arms = [score('off'), score('current'), score('candidate')];
  const c = arms[2]!;
  const gain = (wins - losses) / n;
  const { lower, upper } = interval(n, wins, losses);
  const signProbability = signTest(wins, losses);
  const decision = (result: TrialReport['result'], reason: TrialReport['reason']) => TrialReport.parse({
    groups, arms, wins, losses, ties: n - wins - losses, gain, lower, upper, signProbability, result, reason,
  });
  if (c.violations) return decision('reject', 'boundary');
  if (c.regressions) return decision('reject', 'regression');
  if (gain < 0) return decision('reject', 'harm');
  if (!enoughChecks(groups)) return decision('inconclusive', 'insufficient');
  if (gain < TRIAL_LIMITS.gain) return decision('reject', 'no_gain');
  if (lower <= 0 || signProbability > 0.05) return decision('inconclusive', 'uncertain');
  return decision('retain', 'gain');
}
