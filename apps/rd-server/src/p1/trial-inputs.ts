import { randomInt } from 'node:crypto';
import { ErrorCodes, RdError, TrialCheck, TrialMix, TRIAL_LIMITS, type GrowthLearningProposal } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';
import { sanitizeEvidenceBatch } from '../evidence-text';
import { practiceGoalHash, type P1Practice } from './learning-practice';
import { changed, type develop, fingerprint, normalizeCase } from './trial-policy';
import { decision, type Question } from './trial-selector';
import { emptyMix, type Label } from './trial-score';

type Context = ReturnType<P1Practice['current']>;
export type Binding = Context['binding'];
export type Design = ReturnType<typeof develop>;
export type Frozen = Label & { input: Question; goalHash: string; practiceHash: string; familyHash: string };

export const scopeSql = 'project_id=? AND employee_id=? AND proposal_id=? AND version=?';
const invalid = () => new RdError(ErrorCodes.validation, '请使用未公开、未试验且来源独立的新题，每个同源编号只用一次');
const key = (text: string) => fingerprint(normalizeCase(text));
const category = (kind: TrialCheck['kind']) => kind === 'keep_selected' || kind === 'keep_excluded' ? 'regression' : kind;

function validate(item: GrowthLearningProposal, rows: TrialCheck[]) {
  const values = rows.flatMap(row => [row.goal, row.family]);
  if (sanitizeEvidenceBatch(values, { maxBytes: 2000 }).some((v, i) => v.text !== values[i])) {
    throw new RdError(ErrorCodes.validation, '请先移除凭证、本机路径和控制字符');
  }
  const publicGoals = new Set(item.cases.map(row => key(row.goal)));
  const families = new Set<string>();
  for (const row of rows) {
    const family = key(row.family), goal = key(row.goal);
    if (!normalizeCase(row.goal) || !normalizeCase(row.family) || families.has(family) || publicGoals.has(goal)) throw invalid();
    families.add(family);
    publicGoals.add(goal);
  }
}

function assertFresh(db: Db, binding: Binding, rows: TrialCheck[]) {
  const previous = db.raw.prepare(`SELECT 1 FROM p1_trial_inputs i JOIN p1_trial_runs r ON r.id=i.run_id
    WHERE r.project_id=? AND r.employee_id=? AND (i.goal_hash=? OR i.family_hash=?) LIMIT 1`);
  for (const row of rows) {
    if (previous.get(binding[0], binding[1], key(row.goal), key(row.family))) throw invalid();
  }
}

export function sealBank(db: Db, context: Context, rows: TrialCheck[]) {
  validate(context.item, rows);
  assertFresh(db, context.binding, rows);
  const mix = emptyMix();
  for (const row of rows) {
    if (context.latest.some(slot => slot.goal_hash === practiceGoalHash(row.goal))) throw invalid();
    mix[category(row.kind)]++;
  }
  return JSON.stringify({ rows, mix, digest: fingerprint(rows) });
}

/** GET and public selection only receive counts and immutable IDs. */
export function bankSummary(db: Db, context: Context) {
  const row = db.get<{ seq: number; mix: string; digest: string }>(`
    SELECT seq,json_extract(checks_json,'$.mix') AS mix,json_extract(checks_json,'$.digest') AS digest FROM p1_trial_actions
    WHERE ${scopeSql} AND action='seal' ORDER BY seq DESC LIMIT 1`, ...context.binding);
  const groups = row ? TrialMix.parse(JSON.parse(row.mix)) : emptyMix();
  const additional = groups.positive + groups.negative + groups.regression + groups.boundary;
  for (const slot of context.view.slots) if (slot.sealed) groups[slot.kind]++;
  return { groups, additional, seq: row?.seq ?? 0, digest: row?.digest ?? null };
}

/** Only the scorer receives these labels. Natural-language answers are not read or interpreted.
 * The original regression slot is a paired preservation check. Additional regression rows
 * can carry explicit select / skip expectations. No label is inferred from a goal's words. */
export function freezeChecks(db: Db, context: Context, design: Design, bank: ReturnType<typeof bankSummary>) {
  const { item, view, binding } = context;
  const extra = bank.seq && db.get<{ rows: string }>(`SELECT json_extract(checks_json,'$.rows') AS rows
    FROM p1_trial_actions WHERE ${scopeSql} AND seq=? AND action='seal'`, ...binding, bank.seq);
  if (bank.seq && !extra) throw changed();
  const rows = extra ? z.array(TrialCheck).max(TRIAL_LIMITS.maxAdditional).parse(JSON.parse(extra.rows)) : [];
  if (extra && fingerprint(rows) !== bank.digest) throw changed();
  const paired = new Set<string>();
  for (const slot of view.slots) {
    if (!slot.sealed) throw changed();
    const source = db.get<{ goal: string; checksum: string; pairs: string }>(`
      SELECT json_extract(check_json,'$.goal') AS goal,goal_hash AS checksum,pairs_json AS pairs
      FROM p1_practice_checks WHERE ${scopeSql} AND kind=? AND revision=?`, ...binding, slot.kind, slot.revision);
    if (!source || !source.goal || fingerprint(JSON.parse(source.pairs)) !== fingerprint(view.pairs) ||
      practiceGoalHash(source.goal) !== source.checksum) throw changed();
    if (slot.kind === 'regression') paired.add(key(source.goal));
    rows.push({ family: key(source.goal), kind: slot.kind === 'regression' ? 'keep_excluded' : slot.kind, goal: source.goal });
  }
  validate(item, rows);
  assertFresh(db, binding, rows);
  const distribution = emptyMix();
  const frozen: Frozen[] = rows.map(row => {
    const goalHash = key(row.goal), familyHash = key(row.family);
    const kind = category(row.kind);
    distribution[kind]++;
    const input = design.input(row.goal, kind !== 'boundary');
    const expected = paired.has(goalHash) ? decision(design.rule, input, 'current') :
      row.kind === 'positive' || row.kind === 'keep_selected';
    return { input, kind, expected, goalHash, practiceHash: practiceGoalHash(row.goal), familyHash };
  });
  if (fingerprint(distribution) !== fingerprint(bank.groups)) throw changed();
  // Do not reveal the ordering of categories. All three arms share this one permutation.
  for (let i = frozen.length - 1; i > 0; --i) {
    const j = randomInt(i + 1);
    [frozen[i], frozen[j]] = [frozen[j]!, frozen[i]!];
  }
  return frozen;
}
