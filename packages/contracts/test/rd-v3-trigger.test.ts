import { describe, expect, it } from 'vitest';
import {
  AlertSpec, alertAnalysisCapabilities, alertRuleProblem, canAnalyseAlerts, CreateTriggerBody, FireTriggerBody, GitlabEventSpec, isInboundTriggerKind, requiresFirstEnableApproval, TriggerDefinition, TriggerKind, TriggerSpec, UpdateTriggerBody,
} from '../src/rd';
import type { TriggerDefinition as TriggerDefinitionType } from '../src/rd';

const budget = { maxWallMs: 60_000, maxModelCostMilli: 0, maxRetries: 1 };
const definition = {
  name: 'daily', spec: { kind: 'api' }, taskKind: 'review', employeeId: 'e',
  projectId: 'p', goalTemplate: '{{text}}', budget,
} as const;

describe('v3 triggers', () => {
  it('accepts issue assignment and MR opening events', () => {
    expect(GitlabEventSpec.parse({ kind: 'gitlab_event', event: 'issue_assigned' }))
      .toEqual({ kind: 'gitlab_event', event: 'issue_assigned' });
    expect(GitlabEventSpec.parse({ kind: 'gitlab_event', event: 'mr_opened' }))
      .toEqual({ kind: 'gitlab_event', event: 'mr_opened' });
    expect(GitlabEventSpec.safeParse({ kind: 'gitlab_event', event: 'issue_labeled' }).success).toBe(false);
    expect(GitlabEventSpec.safeParse({ kind: 'gitlab_event', event: 'issue_assigned', extra: true }).success).toBe(false);
    expect(GitlabEventSpec.safeParse({ kind: 'gitlab_event', event: 'mr_approved' }).success).toBe(false);
    expect(TriggerKind.options).toEqual(['schedule', 'gitlab_event', 'api', 'alert']);
  });

  it('types alert inbound rules as their own trigger spec', () => {
    expect(AlertSpec.parse({ kind: 'alert' })).toEqual({ kind: 'alert' });
    expect(AlertSpec.safeParse({ kind: 'alert', token: 'x' }).success).toBe(false);
    expect(TriggerSpec.parse({ kind: 'alert' })).toEqual({ kind: 'alert' });
    expect(TriggerSpec.safeParse({ kind: 'alert', label: 'x' }).success).toBe(false);
  });

  it('defaults mode and duty while keeping the v2 approval semantics', () => {
    const parsed = TriggerDefinition.parse(definition);
    expect(parsed.mode).toBe('act');
    expect(parsed.duty).toBe(true);
    expect(parsed.workKind).toBeUndefined();
    // v2：review 规则不需要首次启用确认，coding 规则需要。
    expect(requiresFirstEnableApproval(parsed)).toBe(false);
    expect(requiresFirstEnableApproval(TriggerDefinition.parse({ ...definition, taskKind: 'coding' }))).toBe(true);
    expect(TriggerDefinition.safeParse({ ...definition, workKind: 'unknown' }).success).toBe(false);
    expect(TriggerDefinition.safeParse({ ...definition, mode: 'observe' }).success).toBe(false);
    expect(TriggerDefinition.safeParse({ ...definition, duty: 'yes' }).success).toBe(false);
    expect(TriggerDefinition.safeParse({ ...definition, extra: true }).success).toBe(false);
  });

  it('requires first-enable approval for acting on code or any release', () => {
    const build = (overrides: Partial<TriggerDefinitionType>): TriggerDefinitionType => TriggerDefinition.parse({ ...definition, ...overrides });
    expect(requiresFirstEnableApproval(build({ workKind: 'code', taskKind: 'review' }))).toBe(true);
    expect(requiresFirstEnableApproval(build({ workKind: 'code', taskKind: 'coding' }))).toBe(true);
    expect(requiresFirstEnableApproval(build({ workKind: 'review', taskKind: 'coding' }))).toBe(false);
    expect(requiresFirstEnableApproval(build({ workKind: 'analysis', taskKind: 'coding' }))).toBe(false);
    expect(requiresFirstEnableApproval(build({ workKind: 'release' }))).toBe(true);
    expect(requiresFirstEnableApproval(build({ workKind: 'proposal' }))).toBe(false);
    expect(requiresFirstEnableApproval(build({ workKind: 'code', mode: 'propose' }))).toBe(false);
    expect(requiresFirstEnableApproval(build({ workKind: 'release', mode: 'propose' }))).toBe(true);
  });

  it('updates work kind, mode and duty without injecting defaults', () => {
    expect(UpdateTriggerBody.parse({ expectedVersion: 1 })).toEqual({ expectedVersion: 1 });
    expect(UpdateTriggerBody.parse({ expectedVersion: 1, workKind: 'analysis' })).toEqual({ expectedVersion: 1, workKind: 'analysis' });
    expect(UpdateTriggerBody.parse({ expectedVersion: 1, mode: 'propose', duty: false }))
      .toEqual({ expectedVersion: 1, mode: 'propose', duty: false });
    expect(UpdateTriggerBody.safeParse({ expectedVersion: 1, workKind: 'unknown' }).success).toBe(false);
    expect(UpdateTriggerBody.safeParse({ expectedVersion: 1, mode: 'observe' }).success).toBe(false);
    expect(UpdateTriggerBody.safeParse({ expectedVersion: 1, duty: 'yes' }).success).toBe(false);
    expect(UpdateTriggerBody.safeParse({ expectedVersion: 1, extra: true }).success).toBe(false);
  });

  it('creates alert rules with the same request envelope and defaults', () => {
    const body = CreateTriggerBody.parse({ ...definition, requestId: 'r', spec: { kind: 'alert' } });
    expect(body).toMatchObject({ requestId: 'r', mode: 'act', duty: true, maxConcurrency: 2, dailyLimit: 10 });
    expect(body.spec).toEqual({ kind: 'alert' });
    expect(CreateTriggerBody.safeParse({ ...definition, requestId: 'r', workKind: 'release' }).success).toBe(true);
  });
});

describe('alert rules', () => {
  it('fire through the same token inbound as API rules', () => {
    expect(TriggerKind.options.filter(isInboundTriggerKind)).toEqual(['api', 'alert']);
    expect(FireTriggerBody.parse({ externalId: 'A-1', systemId: 'grafana', text: '5xx 升高' })).toMatchObject({ systemId: 'grafana', refs: {} });
    expect(FireTriggerBody.safeParse({ externalId: 'A-1', systemId: '' }).success).toBe(false);
  });

  it('only start read-only analysis', () => {
    const alert = { spec: { kind: 'alert' as const }, taskKind: 'review' as const };
    expect(alertRuleProblem({ ...alert, workKind: 'analysis' })).toBeNull();
    expect(alertRuleProblem({ ...alert, workKind: 'review' })).toMatch(/只读排查/);
    expect(alertRuleProblem({ ...alert })).toMatch(/只读排查/);
    expect(alertRuleProblem({ spec: { kind: 'alert' }, taskKind: 'coding', workKind: 'code' })).toMatch(/只读排查/);
    expect(alertRuleProblem({ spec: { kind: 'api' }, taskKind: 'coding', workKind: 'code' })).toBeNull();
    expect(alertRuleProblem({ ...alert, workKind: 'analysis', mode: 'propose' })).toMatch(/不能只提议/);
    expect(alertRuleProblem({ ...alert, workKind: 'analysis', mode: 'act' })).toBeNull();
  });
});

describe('alert analysts', () => {
  it('need system access only when the project registers monitors or logs', () => {
    expect(alertAnalysisCapabilities(true)).toEqual(['read_code', 'submit_report', 'observe_systems']);
    expect(alertAnalysisCapabilities(false)).toEqual(['read_code', 'submit_report']);
    expect(canAnalyseAlerts(['observe'], true)).toBe(true);
    expect(canAnalyseAlerts(['review'], true)).toBe(false);
    expect(canAnalyseAlerts(['review'], false)).toBe(true);
    expect(canAnalyseAlerts(['code'], false)).toBe(false);
  });
});
