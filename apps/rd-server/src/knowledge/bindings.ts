import { ProjectKnowledgeBindings } from '@starmeta-ai/contracts/rd';

let cached: { raw: string; targets: ReadonlyMap<string, string> } | undefined;

/** Re-check deployment policy on each use, including previously persisted project bindings. */
export function allowedKnowledgeBase(projectId: string, override?: unknown): string | null {
  const configured = ProjectKnowledgeBindings.safeParse(override);
  if (configured.success) return configured.data[projectId] ?? null;
  const raw = process.env.STARMATE_KNOWLEDGE_BINDINGS ?? '';
  if (!cached || cached.raw !== raw) {
    let value: unknown;
    try { value = JSON.parse(raw || '{}'); } catch { value = null; }
    const result = ProjectKnowledgeBindings.safeParse(value);
    // Never fall back to a previous grant if the new configuration is malformed or missing.
    cached = { raw, targets: new Map(Object.entries(result.success ? result.data : {})) };
  }
  return cached.targets.get(projectId) ?? null;
}
