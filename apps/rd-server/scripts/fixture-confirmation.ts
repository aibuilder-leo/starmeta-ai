import type { ManualConfirmation } from '@starmeta-ai/contracts/rd';

/** Synthetic test reviewer only. Never used in the product or by real deployment scripts. */
export function fixtureConfirmation(evidence: { id: string; checks: unknown } | null | undefined): { manualConfirmation?: ManualConfirmation } {
  if (!evidence || !Array.isArray(evidence.checks)) return {};
  const checkIndexes = evidence.checks.flatMap((row, i) => row.result === 'unverified' ? [i] : []);
  return checkIndexes.length ? { manualConfirmation: { evidenceId: evidence.id, checkIndexes } } : {};
}
