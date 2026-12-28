import { afterAll, describe, expect, it, vi } from 'vitest';
import { PersonalDiscovery, type PersonalSource } from '@starmeta-ai/contracts/rd';
import { ReadOnlyRounds } from '../src/chat/discussion';
import type { ChatRuntime } from '../src/chat/service';
import { openDatabase } from '../src/db';
import { assertPersonalTextSafe, discoverPersonal } from '../src/personal/discovery';
import { Store } from '../src/store';

const db = openDatabase(':memory:');
const store = new Store(db);
afterAll(() => db.raw.close());
const active = () => true;
function rounds(run?: ChatRuntime['run']) {
  const runtime = { run: vi.fn(run ?? (async () => { throw Error('unexpected_model_call'); })), removeHistory: vi.fn(async () => {}) };
  return { runtime, model: new ReadOnlyRounds(store, runtime, !run, () => undefined) };
}
const mock = (source: PersonalSource) => discoverPersonal(rounds().model, source, active);

describe('私人会议整理', () => {
  it('从产品示例分别提取核验、本人承诺、等待、调研和目标，给出可用的复测问题', async () => {
    const source = {
      text: ['小陈：重复导入已经修好了，自动检查都通过了。', '我：我周四 16 点前给出演示结论。',
        '小陈：我来补第二次导入的复测记录。', '产品：能否调研一下同类产品如何处理重复导入？'].join('\r\n'),
      previous: '只有同一文件第二次导入新增 0 行，才可以演示。', goal: '本季度全量用户批量导入成功率从 97% 提至 99%。',
    };
    const result = await mock(source);
    for (const f of result.findings) expect(source[f.source]).toContain(f.quote);
    expect(result.findings.map(f => f.kind)).toEqual(expect.arrayContaining(['claim','commitment','waiting','research','goal']));
    expect(result.findings.filter(f => f.kind === 'commitment').map(f => f.quote)).toEqual(['我：我周四 16 点前给出演示结论。']);
    expect(result.findings.some(f => f.source === 'previous')).toBe(true);
    expect(result.checklist.join('')).toContain('来源');
    expect(result.replyDraft).toContain('复测');
    expect(result.replyDraft).toContain('第二次导入');
  });

  it('区分上一次决定、口头判断和目标，不把目标当作实绩', async () => {
    const source = { text: '同事：已经全量上线。体验组首次导入率是 52%，肯定是引导页起效。',
      previous: '先不全量上线。', goal: '全量用户首次导入率达到 50%' };
    const result = await mock(source);
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: 'conflict', quote: '同事：已经全量上线。' }));
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: 'goal', quote: source.goal, source: 'goal' }));
    expect(result.checklist.join('')).toMatch(/分子.*分母.*对照/u);
    expect(result.replyDraft).not.toContain('已达标');
    const unrelated = await mock({ ...source, goal: '降低财务报销等待时长' });
    expect(unrelated.findings.map(f => f.kind)).not.toContain('goal');
  });

  it('不把建议、否定、未署名转写或他人的第一人称当作本人承诺', async () => {
    const { findings } = await mock({ text: '小夏：我来调研。\n我：小夏能否负责？\n说话人 1：我周五提交报告。\n我来复测。\n我：我不负责上线。\n我：请小李提交材料。' });
    expect(findings.filter(f => f.kind === 'waiting').map(f => f.quote)).toEqual(['小夏：我来调研。']);
    expect(findings.some(f => f.kind === 'commitment')).toBe(false);
    expect(findings.some(f => f.issue.includes('发言人'))).toBe(true);
    expect((await mock({ text: '辛苦大家。' })).findings).toEqual([]);
  });

  it('追加明确撤回后不再催办，其他人的取消和无关事项不替用户作决定', async () => {
    const first = '我：我负责核实数据。';
    const changes = await mock({ text: first + '\n我：我负责提交结论。\n我：我撤回刚才的承诺，这件事不再跟进。' });
    expect(changes.findings.map(f => f.kind)).toEqual(['withdrawal']);
    const unrelated = await mock({ text: first + '\n我：取消聚餐。\n我：小陈不再跟进了。\n我：不再跟进聚餐安排。\n小陈：我不再跟进了。' });
    expect(unrelated.findings.map(f => f.kind)).toContain('commitment');
    expect(unrelated.findings.map(f => f.kind)).not.toContain('withdrawal');
    const resumed = await mock({ text: first + '\n我：不再跟进。\n我：我来继续核实数据。' });
    expect(resumed.findings.map(f => f.kind)).toEqual(['commitment']);
  });

  it('撤回他人等待项时保留本人承诺，未明确认领的目标线索不构成授权', async () => {
    const result = await mock({ text: '我：我明天交报告。\n小许：我来提供原始数据。\n小许：撤回刚才的承诺。\n达成 KR2 可能有风险。' });
    const kinds = result.findings.map(f => f.kind);
    expect(kinds).toEqual(expect.arrayContaining(['claim', 'goal', 'commitment']));
    expect(kinds).not.toContain('waiting');
    expect(kinds).not.toContain('withdrawal');
  });

  it('区分“要不调研”和“不调研”，把提议留作建议', async () => {
    const result = await mock({ text: '小王：要不调研一下竞品？\n我：不调研其他市场。' });
    expect(result.findings.map(f => [f.kind, f.quote])).toEqual([['research', '小王：要不调研一下竞品？']]);
  });

  it('很长的材料仍处理最后一次补充，引用和待办数量有界，不拆断字符', async () => {
    const result = await mock({ text: '复测已通过。\n'.repeat(2000) + '我：我负责提交' + '🧾'.repeat(500) + '。' });
    PersonalDiscovery.parse(result);
    expect(result.findings.find(f => f.kind === 'commitment')?.quote).toMatch(/🧾$/u);
    expect(result.findings.length).toBeLessThanOrEqual(12);
  });
});

const source = { text: '小陈：我来核对版本。', previous: '昨天合并。', goal: '提高稳定性' };
const answer = {
  summary: '小陈答应核对版本。', checklist: ['核对版本号'], replyDraft: '请问是哪一版？',
  findings: [{ source: 'text', kind: 'waiting', quote: source.text, issue: '等小陈核对', next: '确认版本号' }],
};

describe('只读模型边界', () => {
  it('整理结果面向用户显示中文字段名，保留原话中的英文标识', async () => {
    const input = { text: '小陈：我来核对接口里的 goal 字段。' };
    const raw = { ...answer, summary: '根据 text 核对 goal，未提供 previous。', checklist: ['对照 previous'],
      findings: [{ ...answer.findings[0], quote: input.text, issue: '缺少 previous', next: '核实 text 中的 goal' }],
      replyDraft: '请补充 previous。' };
    const { model } = rounds(async ({emit}) => emit(JSON.stringify(raw)));
    const result = await discoverPersonal(model, input, active);
    expect(result).toMatchObject({ summary: '根据会议摘录核对 goal，未提供上次结论。', checklist: ['对照上次结论'],
      findings: [{ source: 'text', quote: input.text, issue: '缺少上次结论', next: '核实会议摘录中的 goal' }],
      replyDraft: '请补充上次结论。' });
    const plain = rounds(async ({emit}) => emit(JSON.stringify({ ...answer, summary: '未提供 previous 或 goal。' })));
    expect((await discoverPersonal(plain.model, source, active)).summary).toBe('未提供上次结论或关联目标。');
  });

  it('保留要交付的建议和同事汇报状态后认领的工作，分清承诺与完成', async () => {
    const mine = '我：周四上午我会给出演示建议。';
    const other = '小李：重复导入已修好，我周三发第二次导入的复测报告。';
    const input = { text: mine + other };
    const reply = { ...answer, findings: [
      { ...answer.findings[0], quote: mine, kind: 'commitment' },
      { ...answer.findings[0], quote: other, kind: 'waiting' },
      { ...answer.findings[0], quote: '小李：重复导入已修好', kind: 'claim' },
    ] };
    const { model } = rounds(async ({emit}) => emit(JSON.stringify(reply)));
    await expect(discoverPersonal(model, input, active)).resolves.toEqual(reply);
    const result = await mock(input);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'commitment', quote: mine }),
      expect.objectContaining({ kind: 'waiting', quote: other }),
    ]));
  });

  it('不把提议、假设、否定、转述或单独的进度描述当成承诺', async () => {
    const examples = [
      '我：我建议周五提交报告。', '我：我不会给出评审建议。', '我：我不提交建议。',
      '我：要是验证通过，我来提交修改建议。', '我：据小李说已修好，我负责复测。',
      '我：如果已经合并，我来提交建议。', '小李：已发布，我已发报告。',
      '小李：更新已部署，我不发报告。', '我：我没打算提交评审建议。',
      '小李：已经修好，我周三发报告吗？', '小李：已经合并，我没有答应复测。',
      '小李：已经合并，按原计划由小陈负责复测。', '说话人1：已经合并，我来提交报告。',
    ];
    const result = await mock({ text: examples.join('\n') });
    expect(result.findings.filter(f => f.kind === 'commitment' || f.kind === 'waiting')).toEqual([]);
    const progress = '小李：更新已经发布';
    for (const [kind, quote] of [['waiting', progress], ['commitment', '我来复测']]) {
      const partial = { ...answer.findings[0], quote, kind };
      const { model } = rounds(async ({emit}) => emit(JSON.stringify({ ...answer, findings: [partial] })));
      await expect(discoverPersonal(model, {text: progress + '，我来复测。'}, active)).rejects.toMatchObject({code: 'not_ready'});
    }
  });

  it('发往模型前拒绝中文凭据、Cookie 赋值和对象存储签名，包括标题或结果字段单独调用', async () => {
    const { model, runtime } = rounds();
    for (const value of [
      '密码：示例', '访问令牌：示例', '令牌=示例', '密钥 ＝ 示例', 'Cookie: session=example', 'cookie = 示例',
      '{"Set-Cookie":"id=example"}', 'X-Amz-Signature=example', 'https://files.example.test/?id=1&X-Amz-Signature=example',
      'https://files.example.test/?X-Ksc-Security-Token=example', 'https://files.example.test/?KSSAccessKeyId=example',
    ]) {
      expect(() => assertPersonalTextSafe(value)).toThrow('移除');
      for (const field of ['text', 'previous', 'goal']) {
        await expect(discoverPersonal(model, { ...source, [field]: value }, active)).rejects.toMatchObject({ code: 'validation' });
      }
    }
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it('不误拦讨论凭证的会议，保留原始标点、换行和普通链接', async () => {
    const input = {
      text: '我：我来核对 Cookie 过期时间。\r\n小陈：我来调研密码重置流程。', previous: '令牌续期：已通过回归。',
      goal: '对照 https://files.example.test/?id=1 和 /tmp/report，检查 X-Amz-Signature 参数的说明。',
    };
    const { model, runtime } = rounds(async ({ emit }) => emit(JSON.stringify({ ...answer, findings: [], summary: '需核对 Cookie 过期时间。' })));
    await expect(discoverPersonal(model, input, active)).resolves.toMatchObject({ summary: '需核对 Cookie 过期时间。' });
    expect(JSON.parse(runtime.run.mock.calls[0]![0].text)).toEqual(input);
  });

  it('模型输出解码后再检查每个字段，命中时不回显、不重试', async () => {
    for (const patch of [
      { summary: '密码：示例' }, { checklist: ['令牌：示例'] }, { replyDraft: 'Cookie: id=example' },
      { findings: [{ ...answer.findings[0], issue: 'X-Amz-Signature=example' }] },
      { findings: [{ ...answer.findings[0], next: '访问令牌：示例' }] },
      { findings: [{ ...answer.findings[0], quote: '密码：示例' }] },
    ]) {
      const { model, runtime } = rounds(async ({ emit }) => emit(JSON.stringify({ ...answer, ...patch }).replaceAll('：', '\\uff1a')));
      await expect(discoverPersonal(model, source, active)).rejects.toMatchObject({ code: 'not_ready', message: '整理结果可能包含敏感信息，已停止处理。' });
      expect(runtime.run).toHaveBeenCalledTimes(1);
      expect(runtime.removeHistory).toHaveBeenCalledTimes(1);
    }
  });

  it('每次只传主动提交的三个字段，纠正错误引用时不带上次回复，不共享会话', async () => {
    const bad = '不应回传给模型的编造原话';
    const { model, runtime } = rounds(async ({ emit }) => {
      emit(runtime.run.mock.calls.length === 1 ? JSON.stringify(answer).replace(source.text, bad) : JSON.stringify(answer));
    });
    const input = { ...source, requestId: 'private-id', task: { id: 'ignore-me' } };
    await expect(discoverPersonal(model, input, active)).resolves.toEqual(answer);
    const calls = runtime.run.mock.calls.map(([call]) => call);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(JSON.parse(call.text)).toEqual(source);
      expect(call.employeeId).toBeUndefined();
      expect(call.system).not.toContain(bad);
      expect(call.system).toContain('不调用工具');
      expect(runtime.removeHistory).toHaveBeenCalledWith(call.chatId);
    }
    expect(calls[0]?.chatId).not.toBe(calls[1]?.chatId);
  });

  it.each([
    { source: 'previous', quote: source.text, kind: 'claim' },
    { source: 'text', quote: '我来核对版本', kind: 'commitment' },
    { source: 'text', quote: '小陈', kind: 'withdrawal' },
  ])('拒绝伪造的来源或归属 $kind，不将异常或模拟结果写回', async change => {
    const { model, runtime } = rounds(async ({ emit }) => emit(JSON.stringify({ ...answer, findings: [{ ...answer.findings[0], ...change }] })));
    await expect(discoverPersonal(model, source, active)).rejects.toMatchObject({ code: 'not_ready' });
    expect(runtime.run).toHaveBeenCalledTimes(2);
  });

  it('已有工作项时仍按材料归属承诺，不把计划或撤回说成新承诺', async () => {
    for (const quote of ['我：我明天要拿两条例子去开评审会。', '我：我停止本次跟进。']) {
      const { model, runtime } = rounds(async ({ emit }) => {
        const invalid = { ...answer.findings[0], quote, kind: 'commitment' };
        emit(JSON.stringify(runtime.run.mock.calls.length === 1 ? { ...answer, findings: [invalid] } : answer));
      });
      const input = { text: quote + source.text };
      expect(await discoverPersonal(model, input, active, true)).toEqual(answer);
      expect(runtime.run).toHaveBeenCalledTimes(2);
      for (const [call] of runtime.run.mock.calls) {
        expect(JSON.parse(call.text)).toEqual(input);
        expect(call.system).not.toContain(quote);
      }
    }
  });

  it('不发送含凭据的材料，模型异常不回显原文，撤权后丢弃正在返回的响应', async () => {
    const failing = rounds(async () => { throw Error(source.text); });
    await expect(discoverPersonal(failing.model, { ...source, goal: 'password=' + 'example' }, active)).rejects.toMatchObject({ code: 'validation' });
    expect(failing.runtime.run).not.toHaveBeenCalled();
    await expect(discoverPersonal(failing.model, source, active)).rejects.not.toThrow(source.text);
    expect(failing.runtime.run).toHaveBeenCalledTimes(1);
    let allowed = true;
    const changed = rounds(async ({ emit }) => { emit(JSON.stringify(answer)); allowed = false; });
    await expect(discoverPersonal(changed.model, source, () => allowed)).rejects.toMatchObject({ code: 'forbidden' });
    expect(changed.runtime.run).toHaveBeenCalledTimes(1);
    expect(changed.runtime.removeHistory).toHaveBeenCalledTimes(1);
  });
});
