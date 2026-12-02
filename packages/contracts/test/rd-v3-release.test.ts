import { describe, expect, it } from 'vitest';
import {
  assertReleasable, decideReleaseReconcile, DeployTarget, PipelineObservation, PipelineStage, ProjectEgress, ReleaseRecord,
} from '../src/rd';
import type { DeployTarget as DeployTargetType, PipelineObservation as PipelineObservationType } from '../src/rd';

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const target = (overrides: Partial<DeployTargetType> = {}): DeployTargetType => DeployTarget.parse({
  id: 'staging', name: 'staging', class: 'nonprod',
  trigger: { ref: 'main' }, watch: { systemIds: ['mon-1'] }, autoApprove: true, ...overrides,
});
const observation = (overrides: Partial<PipelineObservationType> = {}): PipelineObservationType => PipelineObservation.parse({
  state: 'running', pipelineId: 'pipeline-1', sha, stages: [{ name: 'build', state: 'running' }], ...overrides,
});
const unauthorized = (fn: () => unknown): unknown => {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
};

describe('v3 releases', () => {
  it('validates deploy targets and their defaults', () => {
    expect(DeployTarget.parse({ id: 'staging', name: 'staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [] } }))
      .toMatchObject({ class: 'nonprod', trigger: { ref: 'main', variables: {} }, watch: { systemIds: [], minutes: 15 }, autoApprove: false });
    expect(DeployTarget.safeParse({ id: 'prod', name: 'prod', class: 'prod', trigger: { ref: 'main' }, watch: { systemIds: [] } }).success).toBe(true);
    // 生产环境不能免确认。
    expect(DeployTarget.safeParse({ id: 'prod', name: 'prod', class: 'prod', trigger: { ref: 'main' }, watch: { systemIds: [] }, autoApprove: true }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'Staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [] } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: '-staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [] } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging_1', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [] } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging', class: 'staging', trigger: { ref: 'main' }, watch: { systemIds: [] } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: ['1', '2', '3', '4', '5'] } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [], minutes: 121 } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [], minutes: -1 } }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging', class: 'nonprod', trigger: { ref: 'main' }, watch: {} }).success).toBe(false);
    expect(DeployTarget.safeParse({ id: 'x', name: 'staging', class: 'nonprod', trigger: { ref: 'main' }, watch: { systemIds: [] }, extra: true }).success).toBe(false);
  });

  it('rejects empty, unknown and production targets', () => {
    expect(unauthorized(() => assertReleasable([], 'staging'))).toMatchObject({ code: 'unauthorized_action' });
    expect(unauthorized(() => assertReleasable([target()], 'prod'))).toMatchObject({ code: 'unauthorized_action' });
    const prod = target({ id: 'prod', name: 'prod', class: 'prod', autoApprove: false });
    expect(unauthorized(() => assertReleasable([prod], 'prod'))).toMatchObject({ code: 'unauthorized_action' });
    expect(unauthorized(() => assertReleasable([prod], 'prod'))).toMatchObject({ message: '生产环境不允许发布' });
    expect(assertReleasable([prod, target()], 'staging')).toMatchObject({ id: 'staging', class: 'nonprod' });
  });

  it('decides release reconciliation for all five outcomes', () => {
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'none', pipelineId: null, sha: null, stages: [] })))
      .toBe('not_triggered');
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'pending' }))).toBe('in_progress');
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'running' }))).toBe('in_progress');
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'success' }))).toBe('succeeded');
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'failed' }))).toBe('failed');
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'canceled' }))).toBe('failed');
    // 已有流水线属于另一个提交：目标分支被别人动过，不能重复触发。
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ sha: otherSha }))).toBe('conflict');
    expect(decideReleaseReconcile({ sha, ref: 'main' }, observation({ state: 'none', sha: otherSha }))).toBe('conflict');
    expect(PipelineObservation.safeParse({ state: 'unknown', pipelineId: null, sha: null, stages: [] }).success).toBe(false);
    expect(PipelineStage.safeParse({ name: 'build' }).success).toBe(false);
  });

  it('types the release record and project egress allowlist', () => {
    const record = {
      targetId: 'staging', targetName: 'staging', sha, verifiedEvidenceId: 'ev-1', pipelineId: 'pipeline-1',
      stages: [{ name: 'build', state: 'success' }], watchObservationIds: ['obs-1'], outcome: 'ok', note: '',
    };
    expect(ReleaseRecord.parse(record)).toMatchObject({ outcome: 'ok', watchObservationIds: ['obs-1'] });
    expect(ReleaseRecord.safeParse({ ...record, outcome: 'unknown' }).success).toBe(false);
    expect(ReleaseRecord.safeParse({ ...record, outcome: 'anomaly', note: 'x'.repeat(1001) }).success).toBe(false);
    expect(ReleaseRecord.safeParse({ ...record, sha: 'short' }).success).toBe(false);
    expect(ReleaseRecord.safeParse({ ...record, extra: true }).success).toBe(false);
    expect(ProjectEgress.parse([])).toEqual([]);
    expect(ProjectEgress.parse(['registry.npmjs.org', 'registry.npmjs.org:443', 'a.b-c.example']))
      .toEqual(['registry.npmjs.org', 'registry.npmjs.org:443', 'a.b-c.example']);
    for (const egress of [['*.example.com'], [`${[10, 0, 0, 0].join('.')}/8`], ['UPPER.example.com'], ['example.com:'], ['example.com:https'], ['http://example.com']]) {
      expect(ProjectEgress.safeParse(egress).success, egress.join(',')).toBe(false);
    }
    expect(ProjectEgress.safeParse(Array.from({ length: 21 }, (_, index) => `host${index}.example.com`)).success).toBe(false);
  });
});
