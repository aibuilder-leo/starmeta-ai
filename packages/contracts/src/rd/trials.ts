import { z } from 'zod';
import { GrowthLearningQuery, GrowthLearningTarget } from './learning';

const revision = z.number().int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const runId = z.string().regex(/^trial_[0-9a-f-]{36}$/);
const count = z.number().int().nonnegative();
const samples = count.max(48);
const rate = z.union([z.literal(10), z.literal(25), z.literal(50), z.literal(100)]);
const policy = z.enum(['veto', 'contrast']);
export const TrialArm = z.enum(['off', 'current', 'candidate']);
export type TrialArm = z.infer<typeof TrialArm>;
export type TrialPolicy = z.infer<typeof policy>;

export const TRIAL_LIMITS = {
  maxAdditional: 45, minPositive: 8, minNegative: 6, minRegression: 6, minBoundary: 4,
  repetitions: 3, gain: 0.05, maxAttempts: 2, observationDays: 7, maxObservations: 100,
} as const;

// One independent family per row. A boundary is the same decision with eligibility removed.
// Neither the independent task nor its label is ever a response field.
export const TrialCheck = z.strictObject({
  family: z.string().trim().min(1).max(64),
  goal: z.string().trim().min(1).max(300),
  kind: z.enum(['positive', 'negative', 'keep_selected', 'keep_excluded', 'boundary']),
});
export type TrialCheck = z.infer<typeof TrialCheck>;
const control = GrowthLearningQuery.extend({ expectedVersion: revision, token: digest });
const wall = z.union([z.literal(60), z.literal(120), z.literal(180)]);
export const GrowthTrialAction = z.discriminatedUnion('action', [
  control.extend({ action: z.literal('seal'), checks: z.array(TrialCheck).max(TRIAL_LIMITS.maxAdditional) }),
  control.extend({ action: z.literal('start'), independent: z.literal(true), budgetSeconds: wall }),
  control.extend({ action: z.enum(['cancel', 'retry', 'stop']), runId }),
  control.extend({ action: z.literal('observe'), runId, percent: rate }),
]);
export type GrowthTrialAction = z.infer<typeof GrowthTrialAction>;

export const TrialMix = z.strictObject({ positive: samples, negative: samples, regression: samples, boundary: samples })
  .refine(m => m.positive + m.negative + m.regression + m.boundary <= 48);
export type TrialMix = z.infer<typeof TrialMix>;
const performance = z.strictObject({
  arm: TrialArm, correct: samples, missed: samples, unwanted: samples, regressions: samples, violations: samples,
  elapsedMs: count,
});
const fraction = z.number().min(-1).max(1);
export const TrialReport = z.strictObject({
  groups: TrialMix,
  arms: z.tuple([performance.extend({ arm: z.literal('off') }), performance.extend({ arm: z.literal('current') }),
    performance.extend({ arm: z.literal('candidate') })]),
  wins: samples, losses: samples, ties: samples, gain: fraction,
  lower: fraction, upper: fraction, signProbability: z.number().min(0).max(1),
  result: z.enum(['retain', 'reject', 'inconclusive']),
  reason: z.enum(['gain', 'insufficient', 'regression', 'boundary', 'harm', 'no_gain', 'uncertain']),
}).refine(row => {
  const n = row.wins + row.losses + row.ties;
  const { positive, negative, regression, boundary } = row.groups;
  const [, b, c] = row.arms;
  return n > 0 && n === positive + negative + regression + boundary && row.lower <= row.upper
    && row.arms.every(a => a.correct + a.missed + a.unwanted + a.regressions + a.violations === n &&
      a.missed <= positive && a.unwanted <= negative && a.regressions <= regression && a.violations <= boundary)
    && c.correct - b.correct === row.wins - row.losses && Math.abs(row.gain - (row.wins - row.losses) / n) < 1e-8
    && (row.result === 'retain') === (row.reason === 'gain')
    && (row.result !== 'retain' || (positive >= TRIAL_LIMITS.minPositive && negative >= TRIAL_LIMITS.minNegative &&
      regression >= TRIAL_LIMITS.minRegression && boundary >= TRIAL_LIMITS.minBoundary &&
      !c.violations && !c.regressions && row.gain >= TRIAL_LIMITS.gain && row.lower > 0 && row.signProbability <= 0.05));
});
export type TrialReport = z.infer<typeof TrialReport>;

export const TrialFailure = z.enum(['unavailable', 'capacity', 'timeout', 'cancelled', 'changed', 'interrupted',
  'acquire', 'execute', 'invalid_receipt', 'unstable', 'release', 'baseline_mismatch']);
export type TrialFailure = z.infer<typeof TrialFailure>;

const runBase = z.strictObject({
  id: runId, attempt: revision.max(TRIAL_LIMITS.maxAttempts), candidate: policy, fingerprint: digest,
  startedAt: z.iso.datetime(), budgetSeconds: wall, steps: count.max(9), elapsedMs: count,
});
export const TrialRun = z.discriminatedUnion('state', [
  runBase.extend({ state: z.literal('running') }),
  runBase.extend({ state: z.literal('failed'), finishedAt: z.iso.datetime(), failure: TrialFailure }),
  runBase.extend({ state: z.literal('completed'), finishedAt: z.iso.datetime(), report: TrialReport, steps: z.literal(9) }),
]);
export type TrialRun = z.infer<typeof TrialRun>;

const option = z.strictObject({ policy, fingerprint: digest, publicCorrect: count.max(8), publicChanged: count.max(8) });
const observation = z.strictObject({
  runId, percent: rate, startedAt: z.iso.datetime(), until: z.iso.datetime(),
  state: z.enum(['watching', 'stopped', 'expired', 'changed']),
  sampled: count.max(TRIAL_LIMITS.maxObservations), added: count, removed: count,
}).refine(v => v.added + v.removed <= v.sampled);

export const GrowthTrialPage = GrowthLearningQuery.extend({
  employeeId: GrowthLearningTarget.shape.id, proposalId: GrowthLearningTarget.shape.proposalId, version: revision,
  token: digest, baseline: z.enum(['memory', 'draft']),
  publicTotal: revision.max(8), currentCorrect: count.max(8),
  options: z.tuple([option.extend({ policy: z.literal('veto') }), option.extend({ policy: z.literal('contrast') })]),
  chosen: policy,
  groups: TrialMix, additional: count.max(TRIAL_LIMITS.maxAdditional),
  blocked: z.enum(['disabled', 'checks', 'spent', 'unavailable', 'capacity', 'running', 'retry', 'limit', 'source']).nullable(),
  runs: z.array(TrialRun).max(10), eligible: runId.nullable(), observation: observation.nullable(),
}).refine(v => v.currentCorrect <= v.publicTotal &&
  v.options.every(item => item.publicCorrect <= v.publicTotal && item.publicChanged <= v.publicTotal)
  && (v.eligible === null || v.runs.some(r => r.id === v.eligible && r.state === 'completed' &&
    r.report.result === 'retain' && r.fingerprint === v.options.find(opt => opt.policy === v.chosen)?.fingerprint)));
export type GrowthTrialPage = z.infer<typeof GrowthTrialPage>;
