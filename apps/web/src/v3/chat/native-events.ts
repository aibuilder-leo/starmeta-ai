import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client';
import type { AssistantMessage, LlmAttemptId, UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session/types';
import type { ChatTurn } from '@starmeta-ai/contracts/rd/browser';

/** Present only the text allowed through the StarMate BFF, using DSH's session view contract. */
export function nativeEvents(turns: readonly ChatTurn[]): SessionEventLikeEntry[] {
  const entries: SessionEventLikeEntry[] = [];
  turns.forEach((input, index) => {
    const turn = index + 1;
    const step = 1;
    const time = Date.parse(input.createdAt);
    const event = <T extends SessionEvent['type']>(type: T, data: SessionEvent<T>['data'], message = false) => {
      const seq = (entries.length + 1) as SessionSeq;
      entries.push({ type: 'event', event: { type, data, seq, time, ...(message ? { surfaceOp: 'append' } : {}) } as SessionEvent<T> });
    };
    event('turn/start', { turn });
    event('step/start', { turn, step });
    event('user/message', {
      id: input.id as UserMessage['id'], role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: input.text }],
    }, true);
    if (input.reply && input.state === 'running') {
      const attemptId = input.id as LlmAttemptId;
      const chunk = (part: { type: 'block-start'; index: number; blockType: 'text' } | { type: 'text-delta'; index: number; text: string }) => {
        entries.push({ type: 'transient', event: {
          type: 'assistant/live-chunk', seq: entries.length + 1, time, data: { attemptId, turn, step, chunk: part },
        } });
      };
      chunk({ type: 'block-start', index: 0, blockType: 'text' });
      chunk({ type: 'text-delta', index: 0, text: input.reply });
    } else if (input.reply) {
      const modelMessage: AssistantMessage = {
        id: ('reply-' + input.id) as AssistantMessage['id'], role: 'assistant',
        source: { kind: 'model', provider: 'starmate', model: 'proxy-bound' } as AssistantMessage['source'],
        content: [{ type: 'text', text: input.reply }],
      };
      event('assistant/message', {
        turn, step, message: modelMessage, stream: [],
        ...(input.state === 'cancelled' ? { interrupted: true } : {}),
      }, true);
    }
    if (input.state !== 'running') {
      event('step/end', { turn, step });
      const reason: SessionEvent<'turn/end'>['data']['reason'] = input.state === 'cancelled'
        ? { kind: 'aborted', reason: { kind: 'legacy' } }
        : input.state === 'failed' ? { kind: 'error', error: { message: '回复未完成，可以重新发送。', code: 'UNKNOWN' } }
          : { kind: 'completed' };
      event('turn/end', { turn, reason });
    }
  });
  return entries;
}
