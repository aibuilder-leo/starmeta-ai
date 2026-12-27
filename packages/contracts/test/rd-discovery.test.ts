import { describe, expect, it } from 'vitest';
import { ChatCreate, DiscoveryCommand, DiscoveryLink, DiscoveryReport, DiscoverySignal, type DiscoveryIdea } from '../src/rd';
import { DiscoveryView } from '../src/rd/browser';

const at = '2026-12-23T08:00:00Z';
const internal: DiscoverySignal = {
  id: 'S1', projectId: 'studio', kind: 'galaxy', title: '首次接入失败', detail: '缺少环境配置提示。', ref: 'Galaxy #1',
};
const external: DiscoverySignal = {
  id: 'S2', projectId: null, kind: 'community', title: '接入前置检查', detail: '用户希望提前发现缺项。',
  ref: 'github.com', url: 'https://github.com/example/tool/issues/1',
};
const idea: DiscoveryIdea = {
  id: crypto.randomUUID(), kind: 'opportunity', priority: 'medium', horizon: 'next', title: '接入前检查环境',
  observation: '接入后才发现缺项。', impact: '需要重复接入。', proposal: '接入前提示缺项。', counterpoint: '可能是一次性配置错误。',
  experiment: '使用缺少必填项的样本测试。', measure: '记录首轮成功率。', evidence: ['S1','S2'], decision: null,
};
const report: DiscoveryReport = {
  id: crypto.randomUUID(), createdAt: at, trigger: 'manual', summary: '先验证预检是否有效。',
  projects: [{ id: 'studio', name: '工作室' }], signals: [internal, external], ideas: [idea], team: [], gaps: ['未核对源码。'],
};

describe('星伴全局探索', () => {
  it('仅把来源绑定到项目对话，关联工作仅含跳转入口和进度',()=>{
    const discovery={reportId:report.id,ideaId:idea.id};
    expect(ChatCreate.safeParse({discovery}).success).toBe(false);
    expect(ChatCreate.safeParse({discovery,projectId:'studio'}).success).toBe(true);
    const link={...discovery,projectId:'studio',kind:'task',taskId:'task-1',state:'review'};
    expect(DiscoveryLink.parse(link)).toEqual(link);
    expect(DiscoveryLink.safeParse({...link,lesson:'不显示'}).success).toBe(false);
    expect(DiscoveryLink.safeParse({...link,state:'draft'}).success).toBe(false);
  });
  it('可以不设方向直接开启，命令无法指定项目、员工、工具或额外数据源', () => {
    const start = { action: 'start', expectedVersion: 0, cadence: 'weekly' };
    expect(DiscoveryCommand.parse(start)).toEqual({ ...start, focus: '' });
    const decide = { action: 'decide', expectedVersion: 2, reportId: report.id, ideaId: idea.id, verdict: 'adopt' };
    expect(DiscoveryCommand.parse(decide)).toEqual(decide);
    for (const command of [start, decide, { action: 'check', expectedVersion: 1 }]) {
      for (const patch of [{ employeeId: 'other' }, { projectId: 'other' }, { projects: ['other'] },
        { url: external.url }, { command: 'build' }, { signals: [internal] }]) {
        expect(DiscoveryCommand.safeParse({ ...command, ...patch }).success).toBe(false);
      }
    }
  });

  it('项目内证据只能保留引用，公开链接只接受无凭证的 HTTPS 地址', () => {
    expect(DiscoverySignal.parse(internal)).toEqual(internal);
    expect(DiscoverySignal.safeParse({ ...internal, url: external.url }).success).toBe(false);
    for (const url of ['https://api.npmjs.org/downloads/point/last-month/@openai/codex',
      'https://github.com/example/tool/releases/tag/v1.2.0%2Bbuild', 'https://arxiv.org/abs/2410.10813']) {
      expect(DiscoverySignal.parse({ ...external, url }).url).toBe(url);
    }
    for (const url of ['not a URL', 'https://', 'http://example.org', 'file:///tmp/source', 'javascript:void(0)',
      'https://user@example.org', 'https://:pass@example.org', 'https://user:pass@example.org',
      'https://example.org/?token=x', 'https://example.org/#token=x', 'https://example.org:444/']) {
      expect(DiscoverySignal.safeParse({ ...external, url }).success).toBe(false);
    }
  });

  it('引用必须可回查、互不重复，不能只依赖外部材料或跨出本轮项目范围', () => {
    for (const evidence of [['S1'], ['S1','S1'], ['S1','S3']]) {
      expect(DiscoveryReport.safeParse({ ...report, ideas: [{ ...idea, kind: 'problem', evidence }] }).success).toBe(false);
    }
    for (const patch of [
      { signals: [internal, external, external] }, { ideas: [idea, idea] },
      { projects: [] }, { signals: [{ ...external, id: 'S1', kind: 'release' }, external] },
    ]) expect(DiscoveryReport.safeParse({ ...report, ...patch }).success).toBe(false);
  });

  it('没有代码依据也可以从卡片和外部资料、同一项目的不同来源或跨项目共性提出机会', () => {
    expect(DiscoveryReport.parse(report)).toEqual(report);
    const second = { ...internal, id: 'S2', ref: 'Galaxy #2' };
    const same = { ...report, signals: [internal, second] };
    expect(DiscoveryReport.safeParse(same).success).toBe(false);
    expect(DiscoveryReport.safeParse({ ...same, ideas: [{ ...idea, kind: 'problem' }] }).success).toBe(true);
    expect(DiscoveryReport.safeParse({ ...report, signals: [internal, { ...second, kind: 'review' }] }).success).toBe(true);
    expect(DiscoveryReport.safeParse({ ...report, projects: [...report.projects, { id: 'desk', name: '工作台' }],
      signals: [internal, { ...second, projectId: 'desk' }] }).success).toBe(true);
  });

  it('浏览器可以展示无结论报告并保留信息缺口，历史中的无效证据同样会被拒绝', () => {
    const empty = { ...report, id: crypto.randomUUID(), ideas: [], signals: [], summary: '证据不足。' };
    const view = { version: 2, phase: 'completed', projects: report.projects, focus: '', cadence: 'once', team: [],
      nextCheckAt: null, lastCheckedAt: at, issue: null, reports: [empty, report] };
    expect(DiscoveryView.parse(view)).toEqual(view);
    expect(DiscoveryView.safeParse({ ...view, reports: [empty, { ...report, signals: [] }] }).success).toBe(false);
  });
});
