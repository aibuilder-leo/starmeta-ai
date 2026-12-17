import { describe, expect, it } from 'vitest';
import { ExplorationCommand, ExplorationIdea, ExplorationReview, ExplorationSource, SignalLink } from '../src/rd';

describe('项目主动探索授权', () => {
  const start = { action: 'start', employeeId: 'analyst', expectedVersion: 0, cadence: 'daily', goal: '改善首次交付体验' };
  it('仅接受明确的项目职责和频率，不能通过请求注入网络地址、路径或指令', () => {
    expect(ExplorationCommand.parse(start)).toEqual(start);
    for (const patch of [{ goal: ' ' }, { cadence: 'instant' }, { url: 'https://example.org' }, { repo: '/tmp' }, { command: 'ls' }])
      expect(ExplorationCommand.safeParse({ ...start, ...patch }).success).toBe(false);
    for (const url of ['http://example.org/', 'https://user:pass@example.org/', 'https://example.org/?token=x'])
      expect(SignalLink.safeParse({ kind: 'market', title: '市场', url }).success).toBe(false);
  });
  it('预先采集的资料保留来源、实际采集时间和完整的摘录摘要，不能预填员工结论', () => {
    const item = { kind: 'research', title: '研究', url: 'https://example.org/',
      id: 'S1', fetchedAt: new Date().toISOString(), digest: 'a'.repeat(64), excerpt: '文献摘要' };
    expect(ExplorationSource.parse(item)).toEqual(item);
    for (const patch of [{ fetchedAt: undefined }, { digest: 'a'.repeat(40) }, { relevance: '预设结论' }])
      expect(ExplorationSource.safeParse({ ...item, ...patch }).success).toBe(false);
  });
  it('建议必须有可核查的代码、历史依据、外部资料和至少两条验收用例', () => {
    const idea = { id: crypto.randomUUID(), title: '优化', problem: '依据', impact: '影响', uncertainty: '待核对',
      recommendation: '实验', measure: '结果', decision: null, commits: ['a'.repeat(40)], signals: ['S1'],
      proof: [{ path: 'src/index.ts', line: 1, text: 'export {}', blob: 'b'.repeat(40) }],
      cases: [{ input: '正向', expected: '命中' }, { input: '反向', expected: '跳过' }] };
    expect(ExplorationIdea.parse(idea)).toEqual(idea);
    const review = { id: idea.id, title: idea.title, keep:false, reason:'有前置校验', context:idea.proof };
    expect(ExplorationReview.parse(review)).toEqual(review);
    expect(ExplorationReview.safeParse({ ...review, context:[] }).success).toBe(false);
    for (const patch of [{ proof: [] }, { commits: [] }, { signals: [] }, { cases: idea.cases.slice(1) }])
      expect(ExplorationIdea.safeParse({ ...idea, ...patch }).success).toBe(false);
  });
});
