import { describe, expect, it } from 'vitest';
import {
  AuthorizationSnapshot, AuthorizationSnapshotV3, CreateSessionBody, degradeSnapshotReadOnly, EXTERNAL_EFFECT_CAPABILITIES,
  registeredReviewRepository, SourceKind, WRITE_CAPABILITIES,
} from '../src/rd';
import type { SessionWorkView } from '../src/rd';

const planHash = `sha256:${'a'.repeat(64)}`;
const budget = { maxWallMs: 1000, maxModelCostMilli: 0, maxRetries: 1 };
const snapshot = AuthorizationSnapshot.parse({
  schemaVersion: 1, taskKind: 'coding', planHash, epoch: 2,
  capabilities: ['read_code', 'edit_code', 'run_tests', 'publish_branch', 'comment_mr', 'trigger_pipeline'],
  allowedPaths: ['src'], protectedPaths: [], commands: ['pnpm test'], networkAllow: [],
  budget, gatePolicyVersion: 'v2-default-1', approvedGateIds: [],
});
const v3Snapshot = {
  schemaVersion: 2, taskKind: 'coding', planHash, epoch: 1,
  capabilities: ['read_code', 'edit_code', 'comment_mr', 'trigger_pipeline'], allowedPaths: ['src'],
  protectedPaths: [], commands: ['pnpm test'], networkAllow: ['registry.npmjs.org', 'registry.npmjs.org:443'],
  budget, gatePolicyVersion: 'v3-default-1', approvedGateIds: [],
};
const sha = 'c'.repeat(40);

describe('v3 sessions', () => {
  it('accepts repository-qualified review targets and existing number-only requests', () => {
    const body = { requestId: 'r', goal: '评审', workKind: 'review' };
    const github = { provider: 'github', repository: 'Acme/Service', iid: 7 };
    const gitlab = { provider: 'gitlab', repository: 'Group/Subgroup/Service', iid: 7 };
    expect(CreateSessionBody.parse({ ...body, mergeRequestIid: 7 })).not.toHaveProperty('reviewTarget');
    for (const reviewTarget of [github, gitlab]) {
      expect(CreateSessionBody.parse({ ...body, reviewTarget }).reviewTarget).toEqual(reviewTarget);
      expect(CreateSessionBody.parse({ ...body, reviewTarget, mergeRequestIid: 7 }).mergeRequestIid).toBe(7);
    }
    for (const invalid of [
      { reviewTarget: { ...github, repository: 'only-name' } }, { reviewTarget: { ...github, repository: 'one/two/three' } },
      { reviewTarget: { ...gitlab, repository: 'Group/../Service' } }, { reviewTarget: { ...github, provider: 'fake' } },
      { reviewTarget: { ...github, iid: 0 } }, { reviewTarget: github, mergeRequestIid: 8 },
      { reviewTarget: github, target: { type: 'merge_request', iid: 8, headSha: sha } },
      { reviewTarget: github, workKind: 'code' },
    ]) expect(CreateSessionBody.safeParse({ ...body, ...invalid }).success).toBe(false);
  });

  it('resolves registered paths, clone URLs and GitLab numeric references for a linked review', () => {
    const displayHttpUrl = 'https://code.example.test/Group/Sub/Service.git';
    expect(registeredReviewRepository({ displayHttpUrl, remoteProjectRef: '42' }, 'gitlab')).toEqual({
      repository: 'Group/Sub/Service', origin: 'https://code.example.test',
    });
    expect(registeredReviewRepository({ displayHttpUrl, remoteProjectRef: 'New/Service' }, 'github')?.repository).toBe('New/Service');
    expect(registeredReviewRepository({ displayHttpUrl: '/local/checkout', remoteProjectRef: '42' }, 'gitlab')).toBeUndefined();
  });

  it('adds derived and proposal sources', () => {
    expect(SourceKind.options).toEqual(['web', 'im_wps', 'schedule', 'gitlab_event', 'api', 'parent', 'derived', 'proposal', 'task_card', 'inbound']);
    expect(SourceKind.safeParse('inbound').success).toBe(true);
    expect(SourceKind.safeParse('derived').success).toBe(true);
    expect(SourceKind.safeParse('proposal').success).toBe(true);
    expect(SourceKind.safeParse('unknown').success).toBe(false);
  });

  it('derives taskKind from workKind and rejects contradictions', () => {
    expect(CreateSessionBody.parse({ requestId: 'r', goal: 'fix' }).runnerPref).toBe('auto');
    expect(CreateSessionBody.parse({
      requestId: 'r', goal: '评审', workKind: 'review', target: { type: 'merge_request', iid: 3, headSha: sha },
    })).toMatchObject({ workKind: 'review', target: { type: 'merge_request', iid: 3 } });
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', workKind: 'code', taskKind: 'coding' }).success).toBe(true);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', workKind: 'review', taskKind: 'review' }).success).toBe(true);
    const conflict = CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', workKind: 'review', taskKind: 'coding' });
    expect(conflict.success).toBe(false);
    expect(conflict.success ? [] : conflict.error.issues).toMatchObject([{ path: ['taskKind'], message: 'taskKind must match workKind' }]);
    // 未给 workKind 时仍按目标推断 taskKind（v2 行为）。
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: '看一下代码有没有问题', taskKind: 'review' }).success).toBe(true);
  });

  it('accepts team members and targets within bounds', () => {
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', memberEmployeeIds: ['a', 'b', 'c'] }).success).toBe(true);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', memberEmployeeIds: ['a', 'b', 'c', 'd'] }).success).toBe(false);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', target: { type: 'none' } }).success).toBe(true);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', target: { type: 'mergerequest', iid: 1 } }).success).toBe(false);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', target: { type: 'merge_request' } }).success).toBe(false);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'fix', extra: true }).success).toBe(false);
  });

  it('keeps the review-delivery source pairing when taskKind is derived', () => {
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'x', workKind: 'code', sourceTaskId: 't', sourceDeliveryVersion: 1 }).success).toBe(true);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'x', workKind: 'review', sourceTaskId: 't', sourceDeliveryVersion: 1 }).success).toBe(false);
    expect(CreateSessionBody.safeParse({ requestId: 'r', goal: 'x', sourceTaskId: 't' }).success).toBe(false);
  });

  it('strips write and external-effect capabilities when degrading to read-only', () => {
    expect([...EXTERNAL_EFFECT_CAPABILITIES]).toEqual(['publish_branch', 'create_mr', 'comment_mr', 'trigger_pipeline']);
    expect([...WRITE_CAPABILITIES]).toEqual(['edit_code', 'run_tests', 'publish_branch', 'create_mr']);
    const degraded = degradeSnapshotReadOnly(snapshot, 'question_timeout');
    expect(degraded.capabilities).toEqual(['read_code']);
    expect(degraded.commands).toEqual([]);
    expect(degraded.degraded).toBe('question_timeout');
    expect(new Set(degraded.capabilities).size).toBe(degraded.capabilities.length);
    expect(snapshot.capabilities).toHaveLength(6);
    expect(snapshot.commands).toEqual(['pnpm test']);
    // v3 快照同样可以降级，且保留版本号与出网白名单。
    const degradedV3 = degradeSnapshotReadOnly(AuthorizationSnapshotV3.parse(v3Snapshot), 'question_timeout');
    expect(degradedV3.schemaVersion).toBe(2);
    expect(degradedV3.capabilities).toEqual(['read_code']);
    expect(degradedV3.commands).toEqual([]);
    expect(degradedV3.networkAllow).toEqual(['registry.npmjs.org', 'registry.npmjs.org:443']);
  });

  it('freezes the v1 snapshot but allows project egress in v3', () => {
    expect(AuthorizationSnapshot.safeParse({ ...snapshot, networkAllow: ['example.com'] }).success).toBe(false);
    expect(AuthorizationSnapshotV3.parse(v3Snapshot)).toMatchObject({
      schemaVersion: 2, networkAllow: ['registry.npmjs.org', 'registry.npmjs.org:443'],
    });
    expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, networkAllow: [] }).success).toBe(true);
    expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, schemaVersion: 1 }).success).toBe(false);
    for (const networkAllow of [['*.example.com'], [`${[10, 0, 0, 0].join('.')}/8`], ['UPPER.example.com'], ['example.com:'], ['example.com:https']]) {
      expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, networkAllow }), networkAllow.join(',')).toMatchObject({ success: false });
    }
    expect(AuthorizationSnapshotV3.safeParse({
      ...v3Snapshot, networkAllow: Array.from({ length: 21 }, (_, index) => `host${index}.example.com`),
    }).success).toBe(false);
    // v3 的只读语义与 v2 相同：review 不能有写入能力或项目命令，降级快照同样。
    expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, taskKind: 'review' }).success).toBe(false);
    expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, taskKind: 'review', capabilities: ['read_code', 'comment_mr'], commands: [] }).success).toBe(true);
    expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, taskKind: 'review', capabilities: ['read_code'], commands: ['test'] }).success).toBe(false);
    expect(AuthorizationSnapshotV3.safeParse({ ...v3Snapshot, degraded: 'question_timeout', capabilities: ['read_code', 'edit_code'] }).success).toBe(false);
  });

  it('types the read-only work view', () => {
    const view: SessionWorkView = {
      workKind: 'code', sourceCategory: 'human', target: { type: 'none' }, team: null, sandboxes: [],
    };
    expect(view.workKind).toBe('code');
    expect(view.team).toBeNull();
    expect(view.sandboxes).toEqual([]);
    expect(view.sourceCategory).toBe('human');
    expect(view.target).toEqual({ type: 'none' });
  });
});
