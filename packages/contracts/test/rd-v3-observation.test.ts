import { describe, expect, it } from 'vitest';
import {
  AnalysisClaim, AnalysisEvidenceRef, AnalysisReport, analysisReportIssues, confidenceCeiling, incidentChanges, incidentPostmortem, Observation,
  ProjectSystem, SystemKind, SystemLoginState, sameOrigin,
} from '../src/rd/observation';
import type { AnalysisClaim as Claim, AnalysisReport as Report } from '../src/rd/observation';

const sha = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const observationRef = (observationId: string): AnalysisEvidenceRef => ({ type: 'observation', observationId });
const changeRef = (ref: string): AnalysisEvidenceRef => ({ type: 'change', ref });
const codeRef = (overrides: Partial<Extract<AnalysisEvidenceRef, { type: 'code' }>> = {}): AnalysisEvidenceRef =>
  ({ type: 'code', path: 'src/a.ts', startLine: 1, endLine: 2, sha, ...overrides });
const claim = (overrides: Partial<Claim> = {}): Claim =>
  ({ text: 'claim', status: 'unconfirmed', evidence: [], ...overrides });
const report = (claims: Claim[]): Report => ({
  conclusion: 'conclusion', confidence: 'high', claims, notRuledOut: [], recommendation: 'recommendation', unreadSystems: [],
});

describe('system registry contract', () => {
  const system = {
    id: 'sys-1', kind: 'monitor', name: '监控', url: 'https://monitor.example.com/dashboard',
    environment: 'staging', accountLabel: 'starmate-readonly', howTo: '打开监控页', readOnlyConfirmed: true,
  };
  it('accepts https systems and rejects non-URL or http addresses', () => {
    expect(ProjectSystem.safeParse(system).success).toBe(true);
    expect(ProjectSystem.safeParse({ ...system, kind: 'log' }).success).toBe(true);
    expect(ProjectSystem.safeParse({ ...system, url: 'http://monitor.example.com' }).success).toBe(false);
    expect(ProjectSystem.safeParse({ ...system, url: 'monitor.example.com' }).success).toBe(false);
    expect(ProjectSystem.safeParse({ ...system, kind: 'other' }).success).toBe(false);
    expect(ProjectSystem.safeParse({ ...system, name: '' }).success).toBe(false);
    expect(ProjectSystem.safeParse({ ...system, name: 'x'.repeat(61) }).success).toBe(false);
    expect(ProjectSystem.safeParse({ ...system, extra: true }).success).toBe(false);
  });
  it('requires a read-only account for monitor and log but not for pipeline', () => {
    for (const kind of ['monitor', 'log'] as const) {
      const parsed = ProjectSystem.safeParse({ ...system, kind, readOnlyConfirmed: false });
      expect(parsed.success).toBe(false);
      expect(parsed.success ? [] : parsed.error.issues).toMatchObject([{ path: ['readOnlyConfirmed'] }]);
    }
    expect(ProjectSystem.safeParse({ ...system, kind: 'pipeline', readOnlyConfirmed: false }).success).toBe(true);
  });
  it('keeps the enum vocabularies stable', () => {
    expect(SystemKind.options).toEqual(['monitor', 'log', 'pipeline']);
    expect(SystemLoginState.options).toEqual(['ok', 'expired', 'never', 'unreachable']);
  });
});

describe('sameOrigin', () => {
  it('compares scheme, host and port only', () => {
    const cases: Array<[string, string, boolean]> = [
      ['https://example.com', 'https://example.com', true],
      ['https://Example.COM/dashboard', 'https://example.com/other?x=1#fragment', true],
      ['HTTPS://EXAMPLE.COM:443', 'https://example.com', true],
      ['https://example.com', 'https://example.com:443', true],
      ['http://example.com', 'http://example.com:80', true],
      ['https://example.com', 'https://example.com.', true],
      ['https://example.com/', 'https://example.com', true],
      ['https://example.com', 'https://example.com:8443', false],
      ['https://example.com', 'http://example.com', false],
      ['https://example.com', 'http://example.com:443', false],
      ['https://example.com', 'wss://example.com', false],
      ['https://example.com', 'https://a.example.com', false],
      ['https://a.example.com', 'https://example.com', false],
      ['https://example.com', 'https://example.com@evil.com', false],
      ['https://example.com', 'https://user:pass@example.com', true],
      ['https://例子.测试/x', 'https://xn--fsqu00a.xn--0zwm56d/y', true],
      ['https://xn--fsqu00a.xn--0zwm56d', 'https://例子.测试', true],
      ['https://[::1]:8443', 'https://[::1]:8443', true],
      ['https://[::1]', 'https://[::1]:8443', false],
    ];
    for (const [registered, candidate, expected] of cases) {
      expect(sameOrigin(registered, candidate), `${registered} vs ${candidate}`).toBe(expected);
    }
  });
  it('rejects unparseable or hostless references', () => {
    for (const [registered, candidate] of [['not a url', 'https://example.com'], ['https://example.com', 'not a url'], ['file:///tmp/a', 'file:///tmp/a']] as const) {
      expect(sameOrigin(registered, candidate)).toBe(false);
    }
  });
});

describe('observations and analysis evidence', () => {
  const observation = {
    id: 'obs-1', sessionId: 's-1', systemId: 'sys-1', url: 'https://monitor.example.com/dashboard',
    capturedAt: '2026-11-10T10:00:00.000Z', screenshotArtifactId: null, textDigest: digest, textBytes: 1024,
  };
  it('parses a stored observation and rejects malformed fields', () => {
    expect(Observation.safeParse(observation).success).toBe(true);
    expect(Observation.safeParse({ ...observation, screenshotArtifactId: 'artifact-1' }).success).toBe(true);
    expect(Observation.safeParse({ ...observation, url: 'not a url' }).success).toBe(false);
    expect(Observation.safeParse({ ...observation, capturedAt: 'yesterday' }).success).toBe(false);
    expect(Observation.safeParse({ ...observation, textDigest: 'sha256:short' }).success).toBe(false);
    expect(Observation.safeParse({ ...observation, textBytes: 1.5 }).success).toBe(false);
    expect(Observation.safeParse({ ...observation, extra: true }).success).toBe(false);
  });
  it('validates each evidence variant, including code ranges', () => {
    expect(AnalysisEvidenceRef.safeParse(observationRef('obs-1')).success).toBe(true);
    expect(AnalysisEvidenceRef.safeParse(changeRef('MR!12')).success).toBe(true);
    expect(AnalysisEvidenceRef.safeParse(codeRef()).success).toBe(true);
    expect(AnalysisEvidenceRef.safeParse(codeRef({ endLine: 0 })).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse(codeRef({ endLine: 0, startLine: 1 })).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse(codeRef({ path: '../escape.ts' })).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse(codeRef({ path: '/absolute.ts' })).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse(codeRef({ sha: 'deadbeef' })).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse({ type: 'change', ref: 'x'.repeat(101) }).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse({ type: 'observation', observationId: '' }).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse({ type: 'other', id: 'x' }).success).toBe(false);
    expect(AnalysisEvidenceRef.safeParse({ type: 'observation', observationId: 'obs-1', extra: true }).success).toBe(false);
  });
  it('requires platform-stored references for confirmed claims', () => {
    expect(AnalysisClaim.safeParse(claim()).success).toBe(true);
    expect(AnalysisClaim.safeParse(claim({ status: 'confirmed' })).success).toBe(false);
    expect(AnalysisClaim.safeParse(claim({ status: 'confirmed', evidence: [observationRef('obs-1')] })).success).toBe(true);
    expect(AnalysisClaim.safeParse(claim({ evidence: Array.from({ length: 6 }, (_, index) => observationRef(`obs-${index}`)) })).success).toBe(false);
    expect(AnalysisClaim.safeParse(claim({ text: '' })).success).toBe(false);
    expect(AnalysisClaim.safeParse(claim({ text: 'x'.repeat(501) })).success).toBe(false);
    expect(AnalysisClaim.safeParse({ ...claim(), extra: true }).success).toBe(false);
  });
  it('parses reports with claims and defaults unread systems', () => {
    const parsed = AnalysisReport.safeParse({
      conclusion: 'conclusion', confidence: 'medium', claims: [claim()], notRuledOut: ['未排除项'], recommendation: '',
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.unreadSystems : null).toEqual([]);
    expect(AnalysisReport.safeParse({
      conclusion: 'conclusion', confidence: 'high', claims: [], notRuledOut: [], recommendation: '',
    }).success).toBe(false);
    expect(AnalysisReport.safeParse({
      conclusion: 'conclusion', confidence: 'high', claims: Array.from({ length: 13 }, () => claim()), notRuledOut: [], recommendation: '',
    }).success).toBe(false);
    expect(AnalysisReport.safeParse({
      conclusion: 'conclusion', confidence: 'certain', claims: [claim()], notRuledOut: [], recommendation: '',
    }).success).toBe(false);
    expect(AnalysisReport.safeParse({
      conclusion: 'conclusion', confidence: 'high', claims: [claim()], notRuledOut: Array.from({ length: 9 }, () => 'x'), recommendation: '',
    }).success).toBe(false);
    expect(AnalysisReport.safeParse({
      conclusion: 'conclusion', confidence: 'high', claims: [claim()], notRuledOut: [], recommendation: '', extra: true,
    }).success).toBe(false);
  });
});

describe('confidenceCeiling', () => {
  it('caps at medium when a required system was not read', () => {
    const confirmed = claim({ status: 'confirmed', evidence: [observationRef('obs-1')] });
    expect(confidenceCeiling({ requiredSystems: ['sys-1'], readSystems: ['sys-1'], claims: [confirmed] })).toBe('high');
    expect(confidenceCeiling({ requiredSystems: [], readSystems: [], claims: [confirmed] })).toBe('high');
    expect(confidenceCeiling({ requiredSystems: ['sys-1', 'sys-2'], readSystems: ['sys-1'], claims: [confirmed] })).toBe('medium');
    expect(confidenceCeiling({ requiredSystems: ['sys-1'], readSystems: [], claims: [confirmed, claim()] })).toBe('medium');
  });
  it('caps at low when every claim is unconfirmed', () => {
    expect(confidenceCeiling({ requiredSystems: ['sys-1'], readSystems: ['sys-1'], claims: [claim(), claim()] })).toBe('low');
    expect(confidenceCeiling({ requiredSystems: ['sys-1'], readSystems: [], claims: [claim()] })).toBe('low');
    expect(confidenceCeiling({ requiredSystems: [], readSystems: [], claims: [] })).toBe('low');
  });
});

describe('analysisReportIssues', () => {
  const ctx = { observations: new Set(['obs-1']), changes: new Set(['MR!12', sha]) };
  it('accepts a report whose references are all platform-stored', () => {
    const reportValue = report([
      claim({ status: 'confirmed', evidence: [observationRef('obs-1'), changeRef('MR!12'), codeRef({ sha })] }),
      claim(),
    ]);
    expect(analysisReportIssues(reportValue, ctx)).toEqual([]);
  });
  it('reports unknown observations and changes', () => {
    expect(analysisReportIssues(report([claim({ status: 'confirmed', evidence: [observationRef('obs-404')] })]), ctx)).toEqual(['unknown_observation']);
    expect(analysisReportIssues(report([claim({ status: 'confirmed', evidence: [changeRef('MR!404')] })]), ctx)).toEqual(['unknown_change']);
  });
  it('reports confirmed claims without evidence and invalid code references', () => {
    expect(analysisReportIssues(report([claim({ status: 'confirmed' })]), ctx)).toEqual(['confirmed_without_evidence']);
    for (const invalid of [
      codeRef({ path: '../escape.ts' }),
      codeRef({ sha: 'deadbeef' }),
      codeRef({ startLine: 5, endLine: 4 }),
      codeRef({ startLine: 0, endLine: 0 }),
    ]) {
      expect(analysisReportIssues(report([claim({ status: 'confirmed', evidence: [invalid] })]), ctx)).toEqual(['code_ref_invalid']);
    }
  });
  it('returns unique codes in a stable order', () => {
    const reportValue = report([
      claim({ status: 'confirmed' }),
      claim({ status: 'confirmed', evidence: [observationRef('obs-404'), observationRef('obs-405')] }),
      claim({ status: 'confirmed', evidence: [changeRef('MR!404'), codeRef({ sha: 'deadbeef' })] }),
    ]);
    expect(analysisReportIssues(reportValue, ctx)).toEqual(['confirmed_without_evidence', 'unknown_observation', 'unknown_change', 'code_ref_invalid']);
  });
  it('treats unconfirmed claims without evidence as valid', () => {
    expect(analysisReportIssues(report([claim(), claim({ evidence: [observationRef('obs-1')] })]), ctx)).toEqual([]);
  });
});

describe('incident postmortem draft', () => {
  const incident: Report = {
    conclusion: '重试复用原任务但没有刷新下载签名', confidence: 'medium',
    claims: [
      claim({ text: '签名 15 分钟后过期', status: 'confirmed', evidence: [observationRef('obs_1'), changeRef('!42')] }),
      claim({ text: '影响约 30% 的失败任务', evidence: [] }),
      claim({ text: '重试入口复用任务', status: 'confirmed', evidence: [codeRef({ path: 'src/retry.ts', startLine: 10, endLine: 10 }), changeRef('!42')] }),
    ],
    notRuledOut: ['队列积压'], recommendation: '重试时重新签发签名', unreadSystems: ['log'],
  };

  it('lists each referenced change once', () => {
    expect(incidentChanges(incident)).toEqual(['!42']);
    expect(incidentChanges(report([claim()]))).toEqual([]);
  });

  it('keeps confirmed facts apart from unverified claims and adds no new conclusions', () => {
    const draft = incidentPostmortem(incident, { title: '发票导出重试失败', publicNumber: 'T-2054', systemId: 'grafana', alertId: 'A-1', employeeName: '小研' });
    expect(draft).toContain('# 复盘草稿：发票导出重试失败');
    expect(draft).toContain('- 来源：告警 A-1（系统 grafana）');
    expect(draft).toContain('可信度中');
    expect(draft).toContain('- 签名 15 分钟后过期（证据：观察记录 obs_1；变更 !42）');
    expect(draft).toContain('- 重试入口复用任务（证据：src/retry.ts:10@aaaaaaaa；变更 !42）');
    const facts = draft.slice(draft.indexOf('## 已确认的事实'), draft.indexOf('## 待核实'));
    expect(facts).not.toContain('影响约 30%');
    expect(draft.slice(draft.indexOf('## 待核实'))).toContain('- 影响约 30% 的失败任务');
    expect(draft).toContain('## 相关变更\n- !42');
    expect(draft).toContain('## 尚未排除\n- 队列积压');
    expect(draft).toContain('## 未读取的系统\n- log');
    expect(draft).toContain('- [ ] 负责人确认根因');
  });

  it('says plainly when nothing is confirmed and omits empty sections', () => {
    const draft = incidentPostmortem(report([claim({ text: '可能是缓存' })]), { title: 'x', publicNumber: 'T-1' });
    expect(draft).toContain('## 已确认的事实\n- 暂无已确认的事实');
    expect(draft).not.toContain('## 相关变更');
    expect(draft).not.toContain('来源：');
  });
});
