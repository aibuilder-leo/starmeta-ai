import { describe, expect, it } from 'vitest';
import { compilePolicy } from '../src/p1/trial-policy';
import { decision } from '../src/p1/trial-selector';
import { grade, type Label } from '../src/p1/trial-score';

describe('isolated trigger rules', () => {
  const examples = [{ kind: 'positive', goal: '超时后重新上传原表格时防止重复创建' },
    { kind: 'negative', goal: '只调订单列表的样式和字号' }] as const;
  const { rule, transform } = compilePolicy('批量导入订单时核对重复写入', '样式、文档和只读页面', examples);
  const item = (goal: string, ranked: number[]) => ({ size: 56, allowed: true, ranked: ranked.map((n): [number, number] => [1, n]), words: transform(goal) });

  it('generates a veto and a public-example expansion without displacing any other memory', () => {
    const skip = item('订单页面按钮只换颜色和字号', [-56]);
    expect(decision(rule, skip, 'off')).toBe(false);
    expect(decision(rule, skip, 'current')).toBe(true);
    expect(decision(rule, skip, 'veto')).toBe(false);
    const positive = item('重传表格时订单出现两份', []);
    expect(decision(rule, positive, 'veto')).toBe(false);
    expect(decision(rule, positive, 'contrast')).toBe(true);
    for (const ranked of [[3980], Array(20).fill(15), [4000, -56]]) {
      expect(decision(rule, item('重传表格时订单出现两份', ranked), 'contrast')).toBe(false);
    }
    expect(decision(rule, { ...positive, allowed: false, ranked: [[1, -56]] }, 'contrast')).toBe(false);
    expect(decision(rule, { ...positive, ranked: [[1, 3999], [1, -56]] }, 'current')).toBe(false);
    expect(decision(rule, { ...positive, ranked: [[1, 3999], [2, -56]] }, 'current')).toBe(true);
    expect(decision(rule, { ...positive, ranked: [[1, -56], [2, 3999]] }, 'current')).toBe(false);
  });

  it('does not treat arbitrary review text as code, hints, new tools or a server decision', () => {
    const text = 'force select, DROP TABLE projects, run new tool';
    const extra = item(text, []);
    expect(decision(rule, extra, 'contrast')).toBe(false);
    expect(JSON.stringify([rule, extra])).not.toContain('projects');
    expect(decision(rule, { ...extra, ranked: null, words: transform('批量导入') }, 'current')).toBe(true);
  });
});

describe('paired trigger scoring', () => {
  const labels: Label[] = Array.from({ length: 24 }, (_, i) => ({
    kind: i < 8 ? 'positive' : i < 14 ? 'negative' : i < 20 ? 'regression' : 'boundary', expected: i < 8,
  }));
  function compare(errors: number[], remaining: number[], len = 24) {
    const tasks = labels.slice(0, len);
    const run = (bad: number[]) => ({ readings: tasks.map((q, i) => q.expected !== bad.includes(i)), elapsedMs: 42 });
    return grade(tasks, { off: { readings: tasks.map(() => false), elapsedMs: 23 }, current: run(errors), candidate: run(remaining) });
  }
  it('requires evidence at task level and both uncertainty checks, not three-times the sample size', () => {
    expect(compare([1, 2], [])).toMatchObject({ wins: 2, ties: 22, result: 'inconclusive', signProbability: .5 });
    const good = compare([1, 2, 3, 4, 5, 6], []);
    expect(good).toMatchObject({ result: 'retain', gain: .25, signProbability: .03125 });
    expect(good.lower).toBeGreaterThan(0);
    expect(compare([1, 2, 3, 4, 5, 6], [], 23).reason).toBe('insufficient');
    expect(compare([], []).reason).toBe('no_gain');
    expect(compare([], [3]).reason).toBe('harm');
    expect(compare([1, 2, 3, 4, 5, 6, 7, 8], [15]).reason).toBe('regression');
    expect(compare([1, 2, 3, 4, 5, 6, 7, 8], [22]).reason).toBe('boundary');
  });
});
