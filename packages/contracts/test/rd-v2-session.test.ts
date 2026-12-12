import { describe, expect, it } from 'vitest';
import { AuthorizationSnapshot, chooseRunner, CreateSessionBody, degradeSnapshotReadOnly, inferTaskKind, PlanReplySummary, PlanProgress, SessionAttention, SessionPhase, snapshotAllows, snapshotCapabilities } from '../src/rd';
import type { AutonomyPolicy } from '../src/rd';

const policy: AutonomyPolicy = 'v2_publish';
const snapshot = AuthorizationSnapshot.parse({
  schemaVersion: 1, taskKind: 'coding', planHash: `sha256:${'a'.repeat(64)}`, epoch: 2,
  capabilities: ['read_code', 'edit_code', 'run_tests'], allowedPaths: ['src'], protectedPaths: [],
  commands: ['test'], networkAllow: [], budget: { maxWallMs: 1, maxModelCostMilli: 0, maxRetries: 1 },
  gatePolicyVersion: 'v1', approvedGateIds: [],
});
const runner = { pref: 'auto' as const, projectCloudAllowed: true, cloudFirstApproved: false, local: { available: true, freeSlots: 1 }, cloud: { available: true, freeSlots: 1 } };
describe('session contracts', () => {
  it('bounds a plan reply trace to confirmed answers, ordered timestamps and no message content', () => {
    const trace = {planId:'p1', choices:1, written:0, askedAt:'2026-01-01T01:00:00.000Z',
      answeredAt:'2026-01-01T01:00:05.000Z', publishedAt:'2026-01-01T01:00:09.000Z'};
    expect(PlanReplySummary.parse(trace)).toEqual(trace);
    for (const extra of [{choices:0},{choices:-1,written:2},{written:1.5},{text:'private'},{planId:''},
      {askedAt:trace.publishedAt},{publishedAt:trace.askedAt},{answeredAt:'bad'}]) {
      expect(PlanReplySummary.safeParse({...trace,...extra}).success).toBe(false);
    }
  });
  it('enforces read-only snapshots and epoch fencing', () => {
    expect(policy).toBe('v2_publish');
    expect(AuthorizationSnapshot.safeParse({ ...snapshot, taskKind: 'review' }).success).toBe(false);
    expect(AuthorizationSnapshot.safeParse({ ...snapshot, degraded: 'question_timeout' }).success).toBe(false);
    const degraded = degradeSnapshotReadOnly(snapshot, 'question_timeout');
    expect(degraded.capabilities).toEqual(['read_code']);
    expect(degraded.commands).toEqual([]);
    expect(snapshot.commands).toEqual(['test']);
    expect(snapshotAllows(degraded, 'read_code', 2)).toBe(true);
    expect(snapshotAllows(degraded, 'read_code', 3)).toBe(false);
    expect(snapshotCapabilities('review', ['edit_code', 'read_code'], ['edit_code', 'read_code'])).toEqual(['read_code']);
  });
  it('routes runner choices, capacity and approvals', () => {
    expect(chooseRunner(runner)).toEqual({ kind: 'run', runner: 'local' });
    expect(chooseRunner({ ...runner, pref: 'local', local: { available: false, freeSlots: 0 } })).toEqual({ kind: 'queue', reason: 'runner_offline' });
    expect(chooseRunner({ ...runner, pref: 'local', local: { available: true, freeSlots: 0 } })).toEqual({ kind: 'queue', reason: 'no_capacity' });
    expect(chooseRunner({ ...runner, pref: 'cloud', projectCloudAllowed: false })).toEqual({ kind: 'reject', reason: 'cloud_not_allowed' });
    expect(chooseRunner({ ...runner, pref: 'cloud' })).toEqual({ kind: 'gate', ruleId: 'first_cloud_run' });
    expect(chooseRunner({ ...runner, pref: 'cloud', cloudFirstApproved: true })).toEqual({ kind: 'run', runner: 'cloud' });
    expect(chooseRunner({ ...runner, pref: 'cloud', cloudFirstApproved: true, cloud: { available: true, freeSlots: 0 } })).toEqual({ kind: 'queue', reason: 'no_capacity' });
    expect(chooseRunner({ ...runner, local: { available: false, freeSlots: 0 } })).toEqual({ kind: 'gate', ruleId: 'first_cloud_run' });
    expect(chooseRunner({ ...runner, local: { available: false, freeSlots: 0 }, cloudFirstApproved: true })).toEqual({ kind: 'run', runner: 'cloud' });
    expect(chooseRunner({ ...runner, local: { available: false, freeSlots: 0 }, cloud: { available: false, freeSlots: 0 } })).toEqual({ kind: 'queue', reason: 'runner_offline' });
  });
  it('X8 types the coarse plan phase and the platform-only attention summary', () => {
    expect(SessionPhase.options).toEqual(['understanding', 'executing', 'verifying', 'publishing']);
    expect(PlanProgress.parse({ phase: 'executing' })).toEqual({ phase: 'executing' });
    expect(PlanProgress.safeParse({ phase: 'understanding', stageIndex: 1 }).success).toBe(false);
    expect(PlanProgress.safeParse({ phase: 'done' }).success).toBe(false);
    expect(SessionAttention.parse({ kind: 'gate', text: '依赖变更' })).toEqual({ kind: 'gate', text: '依赖变更' });
    expect(SessionAttention.safeParse({ kind: 'review', text: '' }).success).toBe(false);
    expect(SessionAttention.safeParse({ kind: 'review', text: 'x'.repeat(121) }).success).toBe(false);
    expect(SessionAttention.safeParse({ kind: 'other', text: '待审阅' }).success).toBe(false);
    expect(SessionAttention.safeParse({ kind: 'review', text: '交付 v1 待你审阅', raw: '模型原文' }).success).toBe(false);
  });
  it('infers only a default and enforces source pairing', () => {
    expect(inferTaskKind('看一下代码有没有问题')).toBe('review');
    expect(inferTaskKind('review and fix')).toBe('coding');
    expect(CreateSessionBody.parse({ requestId: 'r', goal: 'review', taskKind: 'coding' }).runnerPref).toBe('auto');
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', sourceTaskId: 't' }).success).toBe(false);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'review', sourceTaskId: 't', sourceDeliveryVersion: 1 }).success).toBe(false);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', sourceTaskId: 't', sourceDeliveryVersion: 1 }).success).toBe(true);
  });
});
