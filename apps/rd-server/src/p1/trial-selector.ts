import type { TrialPolicy } from '@starmeta-ai/contracts/rd';

export type Rule = {
  trigger: number[]; include: number[]; exclude: number[]; weights: number[];
};

export type Question = {
  words: number[]; allowed: boolean; size: number; ranked: [relevance: number, signedSize: number][] | null;
};

// The exact same pure program is used for public development and the read-only verifier.
// Its inputs are local integer feature IDs, scores, lengths and a permission bit. No
// text, expected labels, model, network, executable user input or state from a previous case.
export function decision(policy: Rule, question: Question, arm: 'off' | 'current' | TrialPolicy): boolean {
  if (arm === 'off' || !question.allowed) return false;
  const words = new Set(question.words);
  const count = (features: number[]) => {
    let score = 0;
    for (const id of features) if (words.has(id)) score += policy.weights[id]!;
    return score;
  };
  let current = false;
  let space = true;
  if (question.ranked === null) {
    // An unpublished method has no live memory. Test the reviewed trigger itself.
    current = count(policy.trigger) > 0;
  } else {
    // Stable sorting breaks ties by the frozen recency order. Only the target has a
    // negative length. Never displace another selected memory to admit a candidate.
    let items = 0, used = 0;
    for (const [, size] of [...question.ranked].sort((a, b) => b[0] - a[0])) {
      if (items === 20) break;
      if (used + Math.abs(size) > 4000) continue;
      items++;
      used += Math.abs(size);
      if (size < 0) current = true;
    }
    space = items < 20 && used + question.size <= 4000;
  }
  if (arm === 'current') return current;
  const negative = count(policy.exclude);
  const positive = count(policy.include);
  const nearCounterexample = negative >= 2 && negative >= positive;
  if (nearCounterexample) return false;
  if (arm === 'veto') return current;
  return current || (space && positive >= 3 && positive - negative >= 2);
}
