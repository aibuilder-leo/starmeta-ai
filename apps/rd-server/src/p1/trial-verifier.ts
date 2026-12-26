import { createHash, randomUUID } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import { RUNTIME_FILE_WRITE_MAX_BYTES, TRIAL_LIMITS, type TrialArm, type TrialFailure, type TrialPolicy } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';
import type { SandboxHandle, SandboxProvider } from '../providers/sandbox';
import { decision, type Question, type Rule } from './trial-selector';
import type { Measurements } from './trial-score';

const hash = (input: string) => createHash('sha256').update(input).digest('hex');

// The payload is a data file. The executable and argv are fixed and do not interpolate any input.
// No repository, project-specific command, model, expected label or case text enters the Pod.
// Strip the fixed, reviewed selector on the control plane so the verification image only needs JavaScript.
const selector = readFileSync(new URL('./trial-selector.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const source = stripTypeScriptTypes(selector) + `
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const digest = v => createHash('sha256').update(v).digest('hex');
const data = readFileSync('inputs.json');
const { rule, questions, variant, nonce } = JSON.parse(data);
const bits = questions.map(q => decision(rule, q, variant));
process.stdout.write(JSON.stringify({ nonce, bits, payload: digest(data), code: digest(readFileSync(new URL(import.meta.url))) }));
`;
export const programHash = hash(source);
const receipt = z.strictObject({
  nonce: z.string().uuid(), bits: z.array(z.boolean()).min(1).max(48), payload: z.string(), code: z.string(),
});

export type TrialResources = {
  provider?: SandboxProvider;
  canReserve: (projectId: string) => boolean;
  disabled?: boolean;
};

export class TrialProblem extends Error {
  constructor(readonly reason: TrialFailure) { super(reason); }
}

export function environment(provider?: SandboxProvider) {
  if (provider?.id !== 'agentkit-e2b' || provider.describe().version !== 'pod-v1') return;
  const id = provider.trialEnvironment?.();
  return id && /^[a-f0-9]{64}$/.test(id) ? id : undefined;
}

export function admitted(resources?: TrialResources) {
  if (resources?.disabled || !environment(resources?.provider)) return false;
  return resources!.provider!.health('verify').available;
}

type Job = {
  db: Db; now(): string; runId: string; employeeId: string; provider: SandboxProvider; environment: string;
  signal: AbortSignal; check(): void; remaining(): number; progress(): void;
  rule: Rule; candidate: TrialPolicy; questions: Question[];
};

async function repeat(job: Job, sandboxId: string, arm: TrialArm) {
  const { signal, provider, rule, questions, db, runId } = job;
  const variant = arm === 'candidate' ? job.candidate : arm;
  job.check();
  await provider.writeFile(sandboxId, 'verify-trigger.mjs', source, { signal });
  let previous: string | undefined;
  let readings: boolean[] | undefined;
  let elapsedMs = 0;
  for (let repetition = 1; repetition <= TRIAL_LIMITS.repetitions; repetition++) {
    const nonce = randomUUID();
    const payload = JSON.stringify({ variant, nonce, rule, questions });
    if (Buffer.byteLength(payload) > RUNTIME_FILE_WRITE_MAX_BYTES) throw new TrialProblem('invalid_receipt');
    job.check();
    await provider.writeFile(sandboxId, 'inputs.json', payload, { signal, ...(previous ? { expectedSha256: previous } : {}) });
    previous = 'sha256:' + hash(payload);
    job.check();
    const started = Date.now();
    let stdout = '', invalid = false;
    const result = await provider.exec(sandboxId, {
      cwd: '.', argv: ['/usr/local/bin/node', 'verify-trigger.mjs'], readOnly: true, signal,
      timeoutMs: Math.min(job.remaining(), 10_000),
    }, chunk => {
      if (chunk.stream !== 'stdout' || stdout.length + chunk.text.length > 2048) invalid = true;
      else stdout += chunk.text;
    });
    const ms = Math.max(0, Date.now() - started);
    job.check();
    if (result.status === 'timeout') throw new TrialProblem('timeout');
    if (invalid || result.status !== 'exited' || result.exitCode !== 0 || result.simulated) throw new TrialProblem('execute');
    let parsed;
    try { parsed = receipt.parse(JSON.parse(stdout)); } catch { throw new TrialProblem('invalid_receipt'); }
    if (parsed.code !== programHash || parsed.payload !== hash(payload) || parsed.nonce !== nonce ||
      parsed.bits.length !== questions.length) throw new TrialProblem('invalid_receipt');
    const unstable = readings && readings.some((bit, i) => bit !== parsed.bits[i]);
    const mismatch = questions.some((q, i) => parsed.bits[i] !== decision(rule, q, variant));
    db.tx(() => {
      db.run('INSERT INTO p1_trial_receipts(run_id,arm,repetition,at,elapsed_ms,receipt_json) VALUES (?,?,?,?,?,?)',
        runId, arm, repetition, job.now(), ms, JSON.stringify(parsed));
      job.progress();
    });
    if (unstable) throw new TrialProblem('unstable');
    if (mismatch) throw new TrialProblem(arm === 'current' ? 'baseline_mismatch' : 'invalid_receipt');
    readings = parsed.bits;
    elapsedMs += ms;
  }
  return { readings: readings!, elapsedMs };
}

// An interrupted CREATE may commit after a successful 404 readback. A lease is
// uncertain from the pre-write reservation until the Pod has been acknowledged.
// Recheck absence after the API write window, including after a process restart.
const SETTLE_MS = 120_000;
export async function releaseLease(db: Db, provider: SandboxProvider, id: string, now: () => string) {
  const lease = db.get<{ task: string; ready_at: string | null; verify_after: string | null }>(`SELECT
    run_id || '-' || arm AS task,ready_at,verify_after FROM p1_trial_leases
    WHERE sandbox_id=? AND provider_hash=? AND released_at IS NULL`, id, environment(provider) ?? null);
  if (!lease) return 'unconfirmed';
  if (lease.verify_after && lease.verify_after > now()) return 'waiting';
  const result = await provider.release(id, lease.task).catch(() => undefined);
  const at = now();
  if (!result?.confirmed) {
    db.run('UPDATE p1_trial_leases SET last_check_at=? WHERE sandbox_id=?', at, id);
    return 'unconfirmed';
  }
  if (!lease.ready_at && !lease.verify_after) {
    db.run('UPDATE p1_trial_leases SET last_check_at=?,verify_after=? WHERE sandbox_id=?',
      at, new Date(Date.parse(at) + SETTLE_MS).toISOString(), id);
    return 'waiting';
  }
  db.run('UPDATE p1_trial_leases SET last_check_at=?,released_at=? WHERE sandbox_id=? AND released_at IS NULL', at, at, id);
  return 'released';
}

async function armResults(job: Job, arm: TrialArm) {
  job.check();
  const { db, provider, runId, employeeId, now } = job;
  let reserved: SandboxHandle | undefined;
  const onProvision = (handle: SandboxHandle) => {
    job.check();
    if (!handle.sandboxId || !handle.remoteRef || reserved ||
      db.get('SELECT 1 FROM p1_trial_leases WHERE sandbox_id=? OR remote_ref=?', handle.sandboxId, handle.remoteRef)) {
      throw new TrialProblem('invalid_receipt');
    }
    db.run('INSERT INTO p1_trial_leases(run_id,arm,sandbox_id,remote_ref,provider_hash,acquired_at) VALUES (?,?,?,?,?,?)',
      runId, arm, handle.sandboxId, handle.remoteRef, job.environment, now());
    reserved = { ...handle };
  };
  let outcome: Awaited<ReturnType<typeof repeat>> | undefined, failure: unknown;
  try {
    let lease: SandboxHandle;
    try {
      lease = await provider.acquire({ taskId: runId + '-' + arm, employeeId, purpose: 'verify', epoch: 1, egress: [],
        limits: { wallMs: job.remaining(), memoryMb: 256, cpus: 1 }, onProvision, signal: job.signal });
    } catch (e) { throw e instanceof TrialProblem ? e : new TrialProblem('acquire'); }
    if (reserved?.sandboxId !== lease.sandboxId || reserved?.remoteRef !== lease.remoteRef) throw new TrialProblem('invalid_receipt');
    db.run('UPDATE p1_trial_leases SET ready_at=? WHERE sandbox_id=? AND run_id=? AND arm=?', now(), lease.sandboxId, runId, arm);
    outcome = await repeat(job, lease.sandboxId, arm);
  } catch (e) { failure = e; }
  if (reserved && await releaseLease(db, provider, reserved.sandboxId, now) === 'unconfirmed') throw new TrialProblem('release');
  if (!outcome) throw failure instanceof TrialProblem ? failure : new TrialProblem('execute');
  return outcome;
}

export async function verifyTrial(job: Job): Promise<Measurements> {
  // Serialize to one reserved project slot. Every arm receives an empty, independently released Pod.
  const off = await armResults(job, 'off');
  const current = await armResults(job, 'current');
  const candidate = await armResults(job, 'candidate');
  job.check();
  return { off, current, candidate };
}
