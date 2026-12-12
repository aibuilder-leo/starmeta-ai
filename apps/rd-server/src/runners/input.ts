import { executionAnswers, ExecutionInput, knowledgeHitHash, type ExecutionInput as Input } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from '../evidence-text';
import type { AttemptContext } from '../runtime';

const sensitiveKey = /(?:password|passwd|passphrase|secret|apikey|token|authorization|credential|cookie|privatekey|bundlepath|homedir|datadir)/i;
const sensitivePathKey = /^(?:home|cwd)$/i;

function sanitize(value: unknown, paths: string[], path: string[] = []): unknown {
  if (typeof value === 'string') {
    const text = sanitizeEvidenceText(value, { maxBytes: 65536, paths }).text;
    // Redaction can lengthen short credentials or remove all characters of a control-only answer.
    return path[0] === 'answers' && path[2] === 'text' ? text.trim().slice(0, 500) || '[REDACTED]' : text;
  }
  if (Array.isArray(value)) return value.map((item, index) => sanitize(item, paths, [...path, String(index)]));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) =>
      (!sensitiveKey.test(key.replaceAll(/[-_]/g, '')) && !sensitivePathKey.test(key)) ||
      (key === 'cwd' && path.length === 2 && path[0] === 'commands' && /^\d+$/.test(path[1]!)))
      .map(([key, item]) => [key, sanitize(item, paths, [...path, key])]));
  }
  return value;
}

export function makeExecutionInput(ctx: AttemptContext, dataDir: string): Input {
  const snapshot = ctx.snapshot;
  const paths = [dataDir, ctx.cwd ?? '', ctx.home ?? '', snapshot.configBinding?.bundlePath ?? ''].filter(Boolean);
  const failure = snapshot.failureEvidence as { failure?: { code?: string; message?: string } | null } | undefined;
  // Only send explicitly listed snapshot fields. The local understanding-only repoMap is excluded.
  const sanitized = sanitize({
    goal: snapshot.goal, taskKind: snapshot.taskKind ?? 'coding', publicNumber: snapshot.publicNumber,
    baseSha: snapshot.baseSha, planConfirmed: snapshot.planConfirmed, planHash: snapshot.planHash,
    answers: executionAnswers(snapshot.answers), plan: snapshot.plan ?? null, notes: snapshot.notes ?? [], rework: snapshot.rework ?? [],
    previousReport: snapshot.previousReport ?? null,
    memories: snapshot.memories ?? [], skills: snapshot.skills ?? [], knowledge: snapshot.knowledge ?? [], rememberAllowed: Boolean(ctx.remember),
    failureEvidence: failure?.failure ? { code: failure.failure.code ?? null, message: failure.failure.message ?? null } : null,
    delivery: snapshot.delivery, allowedPaths: snapshot.allowedPaths, protectedPaths: snapshot.protectedPaths ?? [], ...(snapshot.positionWritablePaths ? { positionWritablePaths: snapshot.positionWritablePaths } : {}),
    commands: (snapshot.commands ?? []).map((command) => ({
      id: command.id, kind: command.kind, argv: command.command.trim().split(/\s+/), cwd: command.cwd,
      required: command.required, timeoutMs: command.timeoutMs, resultFormat: command.resultFormat,
    })),
    environmentCapabilities: snapshot.environmentCapabilities ?? [], publisherCapabilities: snapshot.publisherCapabilities ?? [],
    autonomyPolicy: snapshot.autonomyPolicy ?? 'v1_confirm', gateDecisions: snapshot.gateDecisions ?? { approved: [], rejected: [] },
    migrationDirs: snapshot.migrationDirs ?? [],
    configBinding: snapshot.configBinding ? { bundleHash: snapshot.configBinding.bundleHash } : null,
  }, paths) as Record<string, unknown>;
  // Redaction changes the transmitted text, so the remote copy must carry a matching content hash.
  const knowledge = (Array.isArray(sanitized.knowledge) ? sanitized.knowledge as Array<Record<string, unknown>> : [])
    .filter((item) => typeof item.text === 'string' && item.text.length > 0)
    .map((item) => ({ ...item, contentHash: knowledgeHitHash(item.text as string) }));
  return ExecutionInput.parse({ ...sanitized, knowledge });
}
