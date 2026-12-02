import { describe, expect, it } from 'vitest';
import { CronExpression, cronMatches, FireTriggerBody, GitlabEventSpec, nextCronSlot, parseCron, renderGoalTemplate, scheduleSlotKey, transitionTrigger, TriggerDefinition, TriggerStateBody, UpdateTriggerBody } from '../src/rd';
import { nextCronSlot as browserNextCronSlot } from '../src/rd/browser';

describe('triggers', () => {
  it('enforces trigger lifecycle', () => {
    expect(transitionTrigger('draft', 'start_trial')).toBe('trial');
    expect(transitionTrigger('trial', 'auto_pause')).toBe('auto_paused');
    expect(transitionTrigger('auto_paused', 'resume')).toBe('enabled');
    expect(transitionTrigger('enabled', 'disable')).toBe('disabled');
    expect(() => transitionTrigger('disabled', 'enable')).toThrow();
    expect(GitlabEventSpec.safeParse({ kind: 'gitlab_event', event: 'issue_labeled' }).success).toBe(false);
  });
  it('validates numeric cron ranges and finds Shanghai weekday slots', () => {
    for (const expr of ['60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 7', '*/0 * * * *', '* * * *']) expect(CronExpression.safeParse(expr).success).toBe(false);
    const expr = '0 9 * * 1-5';
    const slot = nextCronSlot(expr, new Date('2026-11-07T04:00:00Z'), 'Asia/Shanghai')!;
    expect(slot.toISOString()).toBe('2026-11-09T01:00:00.000Z');
    expect(cronMatches(parseCron(expr), slot, 'Asia/Shanghai')).toBe(true);
    expect(scheduleSlotKey('t', new Date('2026-11-09T01:00:37Z'))).toBe('schedule:t:2026-11-09T01:00:00.000Z');
  });
  it('does not recursively expand untrusted values', () => {
    expect(renderGoalTemplate('a {{item}} {{missing}}', { item: '{{x}}', x: 'injected' })).toBe('a x {{missing}}');
    expect(renderGoalTemplate('{{item}}', { item: 'x'.repeat(5000) })).toHaveLength(4000);
  });
  it('validates concurrency, updates, acknowledgements and bounded inbound data', () => {
    const definition = { name: 'daily', spec: { kind: 'api' }, taskKind: 'review', employeeId: 'e',
      projectId: 'p', goalTemplate: '{{text}}', budget: { maxWallMs: 60000, maxModelCostMilli: 0, maxRetries: 1 } };
    expect(TriggerDefinition.parse(definition).maxConcurrency).toBe(2);
    for (const maxConcurrency of [0, 11, 1.5]) expect(TriggerDefinition.safeParse({ ...definition, maxConcurrency }).success).toBe(false);
    expect(UpdateTriggerBody.parse({ expectedVersion: 1, maxConcurrency: 3 })).toEqual({ expectedVersion: 1, maxConcurrency: 3 });
    for (const field of ['projectId', 'employeeId', 'taskKind']) expect(UpdateTriggerBody.safeParse({ expectedVersion: 1, [field]: 'x' }).success).toBe(false);
    expect(TriggerStateBody.parse({ expectedVersion: 1, event: 'start_trial', sample: {} }).sample).toEqual({ text: '', refs: {} });
    expect(TriggerStateBody.safeParse({ expectedVersion: 1, event: 'enable', acknowledgeCodingAutonomy: false }).success).toBe(false);
    expect(FireTriggerBody.parse({ externalId: 'id' })).toEqual({ externalId: 'id', text: '', refs: {} });
    expect(FireTriggerBody.safeParse({ externalId: 'x'.repeat(201) }).success).toBe(false);
    expect(FireTriggerBody.safeParse({ externalId: 'id', text: 'x'.repeat(8001) }).success).toBe(false);
    expect(FireTriggerBody.safeParse({ externalId: 'id', refs: { item: 'x'.repeat(501) } }).success).toBe(false);
    expect(FireTriggerBody.safeParse({ externalId: 'id', targetRef: 'x'.repeat(301) }).success).toBe(false);
    expect(browserNextCronSlot('0 9 * * *', new Date('2026-11-09T00:00:00Z'), 'Asia/Shanghai')).toEqual(nextCronSlot('0 9 * * *', new Date('2026-11-09T00:00:00Z'), 'Asia/Shanghai'));
  });
});
