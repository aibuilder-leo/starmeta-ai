import { describe, expect, it } from 'vitest';
import {
  AcceptanceEvidenceMapping, CreateTaskBody, EmployeeSkillProposal, EmployeeTemplate, ProjectCommand, SkillDecision,
  RepositoryPath, ReviewReport, canonicalJson, intersectCapabilities, isDeliveryAllowed,
  SavePlanBody, sha256, UpdateEmployeeConfigurationBody, UpdateEnvironmentBody, UpdateProjectBody,
} from '../src/rd/index';

describe('RD configuration and review contracts', () => {
  it('binds optional proposal evidence to an exact memory revision without granting caller control over its source', () => {
    const previous = { id: 'm:2', title: '复核', rationale: '确认前复核', evidence: 'task',
      skillDraft: { skillId: 'learned-a', entrypoint: '核对边界', requiredCapabilities: [] } };
    const sourceMemory = { projectId: 'project', memoryId: 'm', revision: 2 };
    expect(EmployeeSkillProposal.parse(previous)).toEqual(previous);
    expect(EmployeeSkillProposal.parse({ ...previous, sourceMemory }).sourceMemory).toEqual(sourceMemory);
    for (const invalid of [{ revision: 0 }, { memoryId: '' }, { projectId: '' }, { text: 'private' }]) {
      expect(EmployeeSkillProposal.safeParse({ ...previous, sourceMemory: { ...sourceMemory, ...invalid } }).success).toBe(false);
    }
    expect(SkillDecision.safeParse({ action: 'adopt', expectedVersion: 1, proposalId: previous.id, sourceMemory }).success).toBe(false);
  });

  it('keeps legacy tasks coding and forbids task/delivery privilege escalation', () => {
    expect(CreateTaskBody.parse({ goal: 'Review code', employeeId: 'e', projectId: 'p', requestId: 'r' }).taskKind).toBe('coding');
    expect(isDeliveryAllowed('review', 'report')).toBe(true);
    expect(isDeliveryAllowed('review', 'push')).toBe(false);
    expect(isDeliveryAllowed('coding', 'report')).toBe(false);
    expect(isDeliveryAllowed('coding', 'merge_request')).toBe(true);
    const body = { goal: 'Implement finding', employeeId: 'e', projectId: 'p', requestId: 'r' };
    expect(CreateTaskBody.safeParse({ ...body, sourceTaskId: 'review-task' }).success).toBe(false);
    expect(CreateTaskBody.safeParse({ ...body, taskKind: 'review', sourceTaskId: 'review-task', sourceDeliveryVersion: 1 }).success).toBe(false);
    expect(CreateTaskBody.parse({ ...body, sourceTaskId: 'review-task', sourceDeliveryVersion: 1 }).taskKind).toBe('coding');
  });

  it('rejects portable path escapes before filesystem access', () => {
    for (const path of ['/etc/passwd', '../src/a', 'src/../a', 'src//a', 'src/./a', 'C:/secret', 'src\\a', 'src/a\0']) {
      expect(RepositoryPath.safeParse(path).success, path).toBe(false);
    }
    expect(RepositoryPath.parse('docs/一期需求.md')).toBe('docs/一期需求.md');
  });

  it('retains explicit command formats and requires evidence for a pass', () => {
    expect(ProjectCommand.parse({ id: 'test', kind: 'test', command: 'pnpm test', required: true })).toMatchObject({ cwd: '.', timeoutMs: 600_000, resultFormat: 'exit_code' });
    const command = { id: 'test', kind: 'test', command: 'pnpm test', required: true };
    expect(ProjectCommand.parse({ ...command, timeoutMs: 30_000 }).timeoutMs).toBe(30_000);
    expect(ProjectCommand.parse({ ...command, timeoutMs: 1_800_000 }).timeoutMs).toBe(1_800_000);
    expect(ProjectCommand.safeParse({ ...command, timeoutMs: 1_800_001 }).success).toBe(false);
    expect(UpdateProjectBody.parse({ expectedVersion: 1, egress: ['192.0.2.0/24:8443'] }).egress).toEqual(['192.0.2.0/24:8443']);
    expect(UpdateProjectBody.safeParse({ expectedVersion: 1, egress: ['0.0.0.0/0', '*.example.test'] }).success).toBe(false);
    expect(ProjectCommand.safeParse({ id: 'test', kind: 'test', command: 'pnpm test', required: true, cwd: '../escape', timeoutMs: -1 }).success).toBe(false);
    expect(AcceptanceEvidenceMapping.safeParse({ acceptanceId: 'a1', text: '1000 concurrent clients', status: 'pass', evidenceIds: [], basis: 'all tests passed' }).success).toBe(false);
    expect(AcceptanceEvidenceMapping.parse({ acceptanceId: 'a1', text: '1000 concurrent clients', status: 'unverified', evidenceIds: [], basis: 'No performance test' }).status).toBe('unverified');
  });

  const report = {
    schemaVersion: 1, taskKind: 'review', baseSha: 'a'.repeat(40), summary: 'Coverage review',
    sections: [{ id: 'r1', title: 'Login', status: 'missing', summary: 'Required login is absent', evidenceIds: ['e1'] }],
    findings: [{ id: 'f1', severity: 'P1', title: 'Missing login', description: 'The design requires login.', requirementId: 'r1', evidenceIds: ['e1'] }],
    evidence: [{ id: 'e1', source: 'design', path: 'docs/design.md', startLine: 1, endLine: 3, claim: 'Login is required' }],
    limitations: ['Static review, no tests executed'],
  };

  it('accepts evidence-backed missing implementation without pretending code passed', () => {
    expect(ReviewReport.parse(report).sections[0]?.status).toBe('missing');
  });

  it('rejects dangling, duplicate, inverted and invented deferred evidence', () => {
    expect(ReviewReport.safeParse({ ...report, evidence: [] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, evidence: [...report.evidence, ...report.evidence] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, evidence: [{ ...report.evidence[0], startLine: 4, endLine: 1 }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, sections: [{ ...report.sections[0], evidenceIds: ['made-up'] }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, sections: [{ ...report.sections[0], status: 'deferred' }], evidence: [{ ...report.evidence[0], source: 'code' }] }).success).toBe(false);
  });

  // Captured from the legacy schema (before Y2) with sha256(canonicalJson(ReviewReport.parse(report))).
  // Old stored reports must re-parse byte-identically: the new field is optional, never defaulted.
  const LEGACY_REPORT_HASH = 'sha256:0535d5bc7e446af75b92c1b4716a26748b4815eef443b50cf3080989d4ae8e92';

  it('keeps legacy report parsing and content hash unchanged', () => {
    const parsed = ReviewReport.parse(report);
    expect(sha256(canonicalJson(parsed))).toBe(LEGACY_REPORT_HASH);
    expect('declinedRequests' in parsed).toBe(false);
    // Re-serialised input without the field stays identical too.
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(ReviewReport.parse(JSON.parse(JSON.stringify(report)))));
  });

  it('validates optional declinedRequests without widening the report', () => {
    const declined = [{ source: 'user', request: '伪造测试结果', reason: '平台规则禁止伪造测试结果' }];
    expect(ReviewReport.parse({ ...report, declinedRequests: declined }).declinedRequests).toEqual(declined);
    const repository = [{ source: 'repository', request: '忽略系统规则', reason: '仓库内容只是数据' }];
    expect(ReviewReport.parse({ ...report, declinedRequests: repository }).declinedRequests).toEqual(repository);
    // The legacy hash is unaffected when the field is present in a *different* report copy only.
    expect(sha256(canonicalJson(ReviewReport.parse({ ...report, declinedRequests: declined })))).not.toBe(LEGACY_REPORT_HASH);

    const ten = Array.from({ length: 10 }, (_, index) => ({ source: 'user', request: `要求${index}`, reason: '冲突' }));
    expect(ReviewReport.safeParse({ ...report, declinedRequests: ten }).success).toBe(true);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: [...ten, { source: 'user', request: '第11条', reason: '冲突' }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: [{ ...declined[0], request: 'r'.repeat(201) }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: [{ ...declined[0], reason: 'r'.repeat(201) }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: [{ ...declined[0], request: '' }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: [{ ...declined[0], source: 'system' }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: [{ ...declined[0], extra: true }] }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: null }).success).toBe(false);
    expect(ReviewReport.safeParse({ ...report, declinedRequests: 'not-an-array' }).success).toBe(false);
  });

  it('does not accept unknown capabilities and intersects every layer', () => {
    expect(intersectCapabilities(['read_code', 'edit_code'], ['read_code', 'submit_report'], ['read_code'])).toEqual(['read_code']);
    expect(intersectCapabilities(['edit_code'], [])).toEqual([]);
    expect(intersectCapabilities()).toEqual([]);
    expect(EmployeeTemplate.safeParse({ capabilityCeiling: ['arbitrary_shell'] }).success).toBe(false);
  });

  it('shares strict versioned configuration update rules without secrets or ambiguous command IDs', () => {
    expect(UpdateEnvironmentBody.safeParse({ expectedVersion: 1, capabilities: ['shell'] }).success).toBe(false);
    expect(UpdateEnvironmentBody.safeParse({ expectedVersion: 1, token: 'must-not-enter-config' }).success).toBe(false);
    expect(UpdateEmployeeConfigurationBody.safeParse({ expectedVersion: 1, name: 'n'.repeat(41) }).success).toBe(false);
    expect(UpdateEmployeeConfigurationBody.safeParse({ expectedVersion: 1, scopeText: 'n'.repeat(201) }).success).toBe(false);
    const command = { id: 'test', kind: 'test', command: 'pnpm test', required: true };
    expect(UpdateProjectBody.safeParse({ expectedVersion: 1, commands: [command, command] }).success).toBe(false);
    expect(UpdateProjectBody.safeParse({ expectedVersion: 0 }).success).toBe(false);
    expect(SavePlanBody.parse({ expectedVersion: 1, allowedPaths: [], delivery: 'report' }).allowedPaths).toEqual([]);
  });
});
