import { describe, expect, it } from 'vitest';
import {
  SANDBOX_OUTPUT_LIMIT_BYTES, SANDBOX_VERIFIER_BY_WORK, SandboxOutputChunk, SandboxPurpose, SandboxState,
  SandboxView, SessionWorkOutput, WorkstationState,
} from '../src/rd/sandbox';

describe('sandbox contract', () => {
  it('permits native E2B only as the work side of a Pod-verified delivery', () => {
    expect(SANDBOX_VERIFIER_BY_WORK['ksadk-e2b']).toBe('agentkit-e2b');
    expect(Object.values(SANDBOX_VERIFIER_BY_WORK)).not.toContain('ksadk-e2b');
  });

  it('keeps the purpose, state and workstation vocabularies stable', () => {
    expect(SandboxPurpose.options).toEqual(['work', 'verify']);
    expect(SandboxState.options).toEqual(['acquiring', 'ready', 'releasing', 'released', 'failed', 'release_unconfirmed']);
    expect(WorkstationState.options).toEqual(['provisioning', 'online', 'offline', 'failed', 'stopped']);
    expect(SANDBOX_OUTPUT_LIMIT_BYTES).toBe(2 * 1024 * 1024);
  });
  it('parses a sandbox view and rejects unknown or mistyped fields', () => {
    const view = {
      id: 'sbx-1', purpose: 'work', state: 'ready', label: '工作沙箱', employeeId: 'emp-1',
      hasTerminal: true, hasFiles: true, hasBrowser: false, outputTruncated: false,
    };
    expect(SandboxView.safeParse(view).success).toBe(true);
    expect(SandboxView.safeParse({ ...view, purpose: 'preview' }).success).toBe(false);
    expect(SandboxView.safeParse({ ...view, state: 'pending' }).success).toBe(false);
    expect(SandboxView.safeParse({ ...view, hasTerminal: 'yes' }).success).toBe(false);
    expect(SandboxView.safeParse({ ...view, label: undefined }).success).toBe(false);
    expect(SandboxView.safeParse({ ...view, extra: true }).success).toBe(false);
    expect(SandboxView.safeParse({ ...view, id: '' }).success).toBe(false);
    expect(SandboxView.safeParse({ ...view, employeeId: '' }).success).toBe(false);
  });
  it('binds current work output to a run, a sandbox and a nonnegative exclusive cursor', () => {
    const binding = { runId: 'run-2', sandboxId: 'work-2', afterSeq: 0 };
    expect(SessionWorkOutput.parse(binding)).toEqual(binding);
    expect(SessionWorkOutput.safeParse({ ...binding, afterSeq: 203 }).success).toBe(true);
    for (const invalid of [{ runId: '' }, { sandboxId: '' }, { afterSeq: -1 }, { afterSeq: 0.5 }, { path: '/' }]) {
      expect(SessionWorkOutput.safeParse({ ...binding, ...invalid }).success).toBe(false);
    }
  });
  it('bounds output chunks by sequence, stream and text size', () => {
    const chunk = {
      sandboxId: 'sbx-1', seq: 1, stream: 'stdout', text: 'ok', at: '2026-11-10T10:00:00.000Z',
    };
    expect(SandboxOutputChunk.safeParse(chunk).success).toBe(true);
    for (const stream of ['cmd', 'stdout', 'stderr', 'note'] as const) {
      expect(SandboxOutputChunk.safeParse({ ...chunk, stream }).success).toBe(true);
    }
    expect(SandboxOutputChunk.safeParse({ ...chunk, seq: 0 }).success).toBe(false);
    expect(SandboxOutputChunk.safeParse({ ...chunk, seq: 1.5 }).success).toBe(false);
    expect(SandboxOutputChunk.safeParse({ ...chunk, stream: 'stdin' }).success).toBe(false);
    expect(SandboxOutputChunk.safeParse({ ...chunk, text: 'x'.repeat(8193) }).success).toBe(false);
    expect(SandboxOutputChunk.safeParse({ ...chunk, at: '2026-11-10' }).success).toBe(false);
    expect(SandboxOutputChunk.safeParse({ ...chunk, extra: true }).success).toBe(false);
  });
});
