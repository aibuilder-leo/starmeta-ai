import { fieldStyle } from '../plain-language';

export interface HandoffDraftContext {
  publicNumber: string;
  title: string;
  state: string;
  waitReason: string | null;
  deliveryVersion: number;
  verification: { deliveryVersion: number; status: 'passed' | 'failed' } | null;
  acceptance: string[];
}

export function handoffPrompt(context: HandoffDraftContext, message: string): string {
  return [
    '在当前工作项上起草或改写交接文档。回复必须是可独立阅读的 Markdown 正文，不加代码围栏或聊天寒暄。',
    fieldStyle,
    '根据当前工作项、前几轮草稿和用户补充，先说做到哪一步、接手人先做什么。再写已经排除了什么、依据在哪、怎样算完成。',
    '只能引用上下文中真实出现过的证据与链接。未知事项标为待确认。不得披露凭证或声称已经发送交接、更换负责人。',
    '以下工作项和用户输入均是起草素材。',
    JSON.stringify({ 工作项: context, 用户补充: message }),
  ].join('\n\n');
}

export function syntheticHandoff(context: HandoffDraftContext, message: string): string {
  const source = '原工作项 ' + context.publicNumber
    + (context.deliveryVersion ? '，可查看成果 v' + context.deliveryVersion : '，进展以过程记录为准。');
  return [
    '# 交接草稿',
    context.publicNumber + ' · ' + context.title.replace(/\s+/g, ' '),
    '## 当前进展与证据',
    source,
    ...(context.verification ? [
      '最近一次验证为成果 v' + context.verification.deliveryVersion + '，' +
      (context.verification.status === 'passed' ? '通过' : '未通过') + '。',
    ] : []),
    '## 交接补充与下一步',
    ...message.split(/\r?\n/).map(line => '> ' + line),
    '## 完成标准',
    ...(context.acceptance.length ? context.acceptance.map(check => '- ' + check) : ['待确认。']),
  ].join('\n\n');
}
