import { WPS_MINUTES_CHARS, WpsApprovalCard, type WpsMeetingCard } from '@starmeta-ai/contracts/rd';

export type ApprovalResult = 'confirmed' | 'cancelled' | 'expired';
const labels = { pending: '待本人确认 · 30 分钟内有效', confirmed: '已确认启动', cancelled: '已取消', expired: '已过期' };
const templates = { pending: 'blue', confirmed: 'green', cancelled: 'grey', expired: 'orange' };

function plain(content: string) {
  return { tag: 'text', text: { type: 'plain', content } };
}

function paragraph(content: string) {
  // WPS div is a two-column component even when it contains only one field.
  return { text: plain(content) };
}

function body(summary: string, code: string, pending: boolean) {
  const footer = `\n请本人在 30 分钟内回复「确认 ${code}」启动，或回复「取消 ${code}」放弃。`;
  let content = summary.trim();
  if (pending && content.endsWith(footer)) content = content.slice(0, -footer.length);
  const [heading = '', ...lines] = content.split('\n');
  const draft = pending && /^(?:群协作)?任务草稿（未启动）$/u.test(heading);
  const title = draft && heading.startsWith('群协作') ? '群协作任务审批' : '任务审批';
  // Keep numbered criteria together. WPS restarts markdown lists in each field.
  const text = draft ? lines.filter(line => line !== '协作 · 无').join('\n') : content;
  const elements: unknown[] = [];
  const url = !pending && lines.length === 1 && /^https?:\/\/[^\s()]+\/#\/v3\/w\/[^\s()]+$/u.test(lines[0]!) ? lines[0] : undefined;
  for (const section of (url ? heading : text).split(/\n(?=验收条件\n)/u)) {
    // The contract bounds the whole summary at 5,000 characters. Pack it into
    // fields without clipping criteria or dropping the actions at item 20.
    const chars = Array.from(section);
    for (let i = 0; i < chars.length; i += 900) elements.push(paragraph(chars.slice(i, i + 900).join('')));
  }
  if (url) elements.push({ text: { tag: 'text', text: { type: 'markdown', content: `[在星伴查看工作项](${url})` } } });
  return { title, elements };
}

function buttonAction(key: string, cardId: string, privateChatId?: string) {
  if (!privateChatId) return { key, required: false };
  // Only the gateway may resolve this conversation from WPS. Never use a
  // group ID, the source message, a model-supplied link or a display name.
  const text = (key === 'confirm:' + cardId ? '确认 ' : '取消 ') + cardId;
  const url = 'ksoxz://xz.wps.cn/sendMsg?chat_id=' + encodeURIComponent(privateChatId)
    + '&msg_type=0&content=' + encodeURIComponent(JSON.stringify({ text }));
  return { link: { url } };
}

function buttons(actions: {key:string;label:string}[], cardId:string, privateChatId?:string) {
  return { action: { tag: 'action', layout: 'flow', actions: actions.map(({ key, label }, i) => ({
    // WPS Web accepts a missing type at send time but renders a blank button.
    button: { tag: 'button', text: plain(label).text, style: i ? 'secondary' : 'primary_filled', width: '120px',
      ...buttonAction(key, cardId, privateChatId) },
  })) } };
}

export function meetingCardContent(card: WpsMeetingCard, privateChatId?:string) {
  const titles = {pending:'整理会议纪要',confirmed:'纪要已整理',cancelled:'已取消整理',expired:'确认已过期'};
  const header = {title:plain(titles[card.state]),template:templates[card.state]};
  const elements: unknown[] = [];
  if (card.state === 'pending') {
    if (!privateChatId) return;
    const time = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',
      hour:'2-digit',minute:'2-digit',hour12:false});
    elements.push(paragraph(card.subject + '\n' + time.format(card.endedAt) + ' 结束 · 仅自己可见'),
      paragraph('确认后才读取本场转写，最多 8 段、共 ' + WPS_MINUTES_CHARS + ' 字。' +
        (card.indexed ? '整理后可在个人纪要中搜索。' : '')),
      buttons([{key:'confirm:'+card.code,label:'确认整理'},{key:'cancel:'+card.code,label:'取消'}],card.code,privateChatId),
      {text:{tag:'text',text:{type:'plain',text_size:'small',content:'请在 ' + time.format(card.expiresAt) + '（北京时间）前选择'}}});
  } else {
    elements.push(paragraph(card.state === 'confirmed' ? '已保存到个人纪要，仅自己可见。' : '没有生成个人纪要。'));
  }
  return {config:{},i18n_items:[{key:'zh-CN',value:{header,elements}}]};
}

export function approvalCard(summary: string, code: string, state: 'pending' | ApprovalResult = 'pending', updateMessageId?: string, privateChatId?: string) {
  const cardId = code.toUpperCase();
  const { title, elements } = body(summary, cardId, state === 'pending');
  const actions = state === 'pending' ? [
    { key: `confirm:${cardId}`, label: '确认启动' }, { key: `cancel:${cardId}`, label: '取消任务' },
  ] : [];
  if (actions.length) {
    elements.push(buttons(actions, cardId, privateChatId));
    elements.push({ text: { tag: 'text', text: { type: 'plain', text_size: 'small',
      content: `也可回复「确认 ${cardId}」或「取消 ${cardId}」` } } });
  }
  const header = { title: plain(title), subtitle: plain(labels[state]), template: templates[state] };
  return WpsApprovalCard.parse({
    kind: 'approval', cardId, actions, native: { config: {}, i18n_items: [{ key: 'zh-CN', value: { header, elements } }] },
    ...(updateMessageId ? { updateMessageId } : {}),
  });
}
