import { describe, expect, it } from 'vitest';
import {
  DeliveryKind, inferWorkKind, isDeliveryAllowed, isDeliveryAllowedFor, REQUIRED_SKILL, requiredSkillOf,
  SessionSource, sourceCategory, SourceCategory, taskKindOf, WorkKind, workScenario, WorkScenario, WorkTarget,
} from '../src/rd';
import type { SourceKind } from '../src/rd';

describe('v3 work item kinds', () => {
  it('derives the permission-mode task kind and the required employee skill', () => {
    expect(WorkKind.options).toEqual(['code', 'review', 'analysis', 'release', 'proposal']);
    expect(taskKindOf('code')).toBe('coding');
    for (const kind of ['review', 'analysis', 'release', 'proposal'] as const) expect(taskKindOf(kind)).toBe('review');
    expect(REQUIRED_SKILL).toEqual({ code: 'code', review: 'review', analysis: 'observe', release: 'release' });
    expect(requiredSkillOf('code')).toBe('code');
    expect(requiredSkillOf('review')).toBe('review');
    expect(requiredSkillOf('analysis')).toBe('observe');
    expect(requiredSkillOf('release')).toBe('release');
    // 提议取目标类型的能力，未指定目标时按开发（假设 A-1，见交付说明）。
    expect(requiredSkillOf('proposal')).toBe('code');
    expect(requiredSkillOf('proposal', 'review')).toBe('review');
    expect(requiredSkillOf('proposal', 'analysis')).toBe('observe');
    expect(requiredSkillOf('proposal', 'release')).toBe('release');
    expect(requiredSkillOf('proposal', 'code')).toBe('code');
  });

  it('infers the default work kind from the goal (PRD FR-5.4)', () => {
    const samples: [string, string][] = [
      ['评审并修复登录问题', 'code'],
      ['为什么 P99 变高', 'analysis'],
      ['发到 staging', 'release'],
      ['评审这个 MR', 'review'],
      ['代码审查：支付模块', 'review'],
      ['review the auth module', 'review'],
      ['只读检查依赖版本', 'review'],
      ['审计权限配置', 'review'],
      ['看一下这段代码有没有问题', 'review'],
      ['排查线上告警', 'analysis'],
      ['分析延迟升高的原因', 'analysis'],
      ['日志里为什么报错', 'analysis'],
      ['监控 CPU 使用率', 'analysis'],
      ['investigate latency for checkout', 'analysis'],
      ['为什么没有告警', 'analysis'],
      ['修复排查超时问题', 'code'],
      ['实现告警规则', 'code'],
      ['新增导出接口', 'code'],
      ['重构发布流程', 'code'],
      ['fix the flaky test', 'code'],
      ['implement retry logic', 'code'],
      ['add a health check endpoint', 'code'],
      ['update the dependency version', 'code'],
      ['发布到 staging', 'release'],
      ['把 v2.3 上线到 preprod', 'release'],
      ['部署到 preprod 环境', 'release'],
      ['灰度发布 v2', 'release'],
      ['把修复的版本发布到 staging', 'release'],
      ['release to staging', 'release'],
      ['merge request review', 'review'],
    ];
    expect(samples.length).toBeGreaterThanOrEqual(20);
    for (const [goal, expected] of samples) expect(inferWorkKind(goal), goal).toBe(expected);
  });

  it('classifies the work item source for the UI filter', () => {
    const source = (kind: SourceKind) => SessionSource.parse({ kind });
    expect(SourceCategory.options).toEqual(['human', 'event', 'duty', 'proposal']);
    for (const kind of ['web', 'im_wps', 'parent', 'derived'] as const) expect(sourceCategory(source(kind))).toBe('human');
    expect(sourceCategory(source('proposal'))).toBe('proposal');
    expect(sourceCategory(source('schedule'))).toBe('duty');
    expect(sourceCategory(source('schedule'), { duty: false })).toBe('duty');
    expect(sourceCategory(source('gitlab_event'))).toBe('event');
    expect(sourceCategory(source('gitlab_event'), { duty: false })).toBe('event');
    expect(sourceCategory(source('gitlab_event'), { duty: true })).toBe('duty');
    expect(sourceCategory(source('api'))).toBe('event');
    expect(sourceCategory(source('api'), { duty: true })).toBe('duty');
  });

  it('types the work target as a strict discriminated union', () => {
    const sha = 'a'.repeat(40);
    expect(WorkTarget.parse({ type: 'none' })).toEqual({ type: 'none' });
    expect(WorkTarget.parse({ type: 'merge_request', iid: 12, headSha: sha })).toEqual({ type: 'merge_request', iid: 12, headSha: sha });
    expect(WorkTarget.parse({ type: 'deploy', targetId: 'staging', sha })).toEqual({ type: 'deploy', targetId: 'staging', sha });
    expect(WorkTarget.parse({ type: 'alert', externalId: 'alert-1' })).toEqual({ type: 'alert', externalId: 'alert-1' });
    expect(WorkTarget.parse({ type: 'alert', systemId: 'mon-1', externalId: 'alert-1' })).toMatchObject({ systemId: 'mon-1' });
    for (const invalid of [
      { type: 'merge_request', iid: 0, headSha: sha },
      { type: 'merge_request', iid: 1.5, headSha: sha },
      { type: 'merge_request', iid: 1 },
      { type: 'none', extra: true },
      { type: 'alert', externalId: 'x'.repeat(201) },
      { type: 'alert' },
      { type: 'unknown' },
    ]) expect(WorkTarget.safeParse(invalid).success).toBe(false);
  });

  it('maps delivery kinds per work kind while keeping the legacy function', () => {
    expect(DeliveryKind.options).toEqual(['diff', 'push', 'merge_request', 'report', 'analysis_report', 'release_record', 'proposal']);
    for (const delivery of ['diff', 'push', 'merge_request'] as const) {
      expect(isDeliveryAllowedFor('code', delivery)).toBe(true);
      expect(isDeliveryAllowedFor('review', delivery)).toBe(false);
    }
    expect(isDeliveryAllowedFor('code', 'report')).toBe(false);
    expect(isDeliveryAllowedFor('code', 'release_record')).toBe(false);
    expect(isDeliveryAllowedFor('review', 'report')).toBe(true);
    expect(isDeliveryAllowedFor('analysis', 'analysis_report')).toBe(true);
    expect(isDeliveryAllowedFor('analysis', 'report')).toBe(false);
    expect(isDeliveryAllowedFor('release', 'release_record')).toBe(true);
    expect(isDeliveryAllowedFor('release', 'merge_request')).toBe(false);
    expect(isDeliveryAllowedFor('proposal', 'proposal')).toBe(true);
    expect(isDeliveryAllowedFor('proposal', 'analysis_report')).toBe(false);
    // v1/v2 的旧函数语义不变。
    expect(isDeliveryAllowed('review', 'report')).toBe(true);
    expect(isDeliveryAllowed('review', 'diff')).toBe(false);
    expect(isDeliveryAllowed('coding', 'report')).toBe(false);
    expect(isDeliveryAllowed('coding', 'merge_request')).toBe(true);
  });
});

describe('work scenarios', () => {
  it('classifies work by platform source and target only', () => {
    expect(WorkScenario.options).toEqual(['incident', 'chat', 'request', 'routine']);
    const alert = { type: 'alert' as const, systemId: 'grafana', externalId: 'A-1' };
    expect(workScenario({ sourceKind: 'api', target: alert })).toBe('incident');
    // An alert target wins over every entry point, including a WPS group message.
    expect(workScenario({ sourceKind: 'im_wps', target: alert })).toBe('incident');
    expect(workScenario({ sourceKind: 'im_wps' })).toBe('chat');
    expect(workScenario({ sourceKind: 'im_wps', target: { type: 'none' } })).toBe('chat');
    for (const kind of ['schedule', 'gitlab_event', 'api', 'proposal'] as const) expect(workScenario({ sourceKind: kind })).toBe('routine');
    for (const kind of ['web', 'task_card', 'parent', 'derived', 'inbound'] as const) expect(workScenario({ sourceKind: kind, target: null })).toBe('request');
  });
});
