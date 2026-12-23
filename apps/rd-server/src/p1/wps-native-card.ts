import { WpsApprovalCard } from '@starmeta-ai/contracts/rd';

const MAX_TEXT = 1024;
const bounded = (value: unknown, limit = MAX_TEXT) => {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};

function textNode(content: string, type: 'markdown' | undefined = 'markdown') {
  const value = bounded(content);
  return value ? { tag: 'text', text: { content: value, ...(type ? { type } : {}) } } : null;
}

function divElement(content: string) {
  const text = textNode(content);
  return text ? { div: { tag: 'div', fields: [text] } } : null;
}

function actionElement(code: string) {
  return {
    action: {
      tag: 'action',
      layout: 'exclusive_row',
      actions: [
        { button: { tag: 'button', text: { content: '确认启动' }, style: 'primary_filled', key: `confirm:${code}`, required: false } },
        { button: { tag: 'button', text: { content: '取消任务' }, style: 'primary_filled', key: `cancel:${code}`, required: false } },
      ],
    },
  };
}

function nativeCard(lines: string[], code: string, state: 'pending' | 'confirmed' | 'cancelled' | 'expired') {
  const status = state === 'pending' ? '待本人确认' : state === 'confirmed' ? '已确认启动' : state === 'cancelled' ? '已取消' : '已过期';
  const elements: unknown[] = lines.map(divElement).filter(Boolean);
  elements.push(divElement(`状态 · ${status}`));
  if (state === 'pending') {
    elements.push(actionElement(code));
    elements.push(divElement(`也可回复「确认 ${code}」或「取消 ${code}」`));
  }
  return {
    config: { width_mode: 'fill' },
    i18n_items: [{
      key: 'zh-CN',
      value: {
        header: {
          title: { tag: 'text', text: { content: '任务审批' } },
          subtitle: { tag: 'text', text: { content: status, text_size: 'small' } },
          template: state === 'pending' ? 'blue' : state === 'confirmed' ? 'green' : state === 'expired' ? 'orange' : 'grey',
        },
        elements: elements.slice(0, 20),
      },
    }],
  };
}

/**
 * WPS card shape follows local-dsh-channel's verified message_card builder.
 * The text remains in the card as a fallback for clients that do not render
 * interactive buttons.
 */
export function approvalCard(summary: string, code: string, state: 'pending' | 'confirmed' | 'cancelled' | 'expired' = 'pending', updateMessageId?: string) {
  const normalized = code.toUpperCase();
  const lines = summary.split('\n').map(line => bounded(line)).filter(Boolean);
  return WpsApprovalCard.parse({
    kind: 'approval', cardId: normalized, native: nativeCard(lines, normalized, state),
    actions: [{ key: `confirm:${normalized}`, label: '确认启动' }, { key: `cancel:${normalized}`, label: '取消任务' }],
    ...(updateMessageId ? { updateMessageId } : {}),
  });
}
