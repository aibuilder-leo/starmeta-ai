import { MeetingPending, MeetingNote } from '@starmeta-ai/contracts/rd/browser';
import { rd, RdApiError, withRequestKey } from './http';

/** Only poll the authenticated read route. Never resend a transcript or a one-time grant. */
async function waitForMeeting(path: string, projectId: string, requestId: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ projectId, requestId });
  const active = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(600_000)]);
  let delay = 1000, retries = 0;
  for (;;) {
    await new Promise(resolve => window.setTimeout(resolve, delay));
    active.throwIfAborted();
    let result: unknown;
    try {
      result = await rd(path + '?' + query, { signal: active });
      retries = 0;
    } catch (error) {
      const transient = error instanceof TypeError || (error instanceof RdApiError && [502, 503, 504].includes(error.status));
      if (!transient || active.aborted || ++retries > 2) throw error;
      continue;
    }
    const pending = MeetingPending.safeParse(result).data;
    if (!pending) return result;
    if (pending.requestId !== requestId) throw Error('整理记录不匹配，请刷新纪要列表。');
    delay = Math.min(4000, delay + 1000);
  }
}

export function organizeMeeting(input: { projectId: string; title: string; text: string }, signal: AbortSignal, onAccepted: () => void) {
  const path = '/api/meetings';
  return withRequestKey(path, 'POST', input, async requestId => {
    const first = await rd<MeetingNote | MeetingPending>(path, {
      method: 'POST', body: { ...input, requestId }, idempotencyKey: requestId, respondAsync: true, signal,
    });
    if (!('state' in first)) {
      if (!first.id || first.projectId !== input.projectId) throw Error('没收到完整的纪要，请重试。');
      return first;
    }
    if (first.state !== 'pending' || first.requestId !== requestId) throw Error('没收到整理进度，请重试。');
    onAccepted();
    const result = MeetingNote.safeParse(await waitForMeeting(path + '/status', input.projectId, requestId, signal)).data;
    if (!result || result.projectId !== input.projectId) throw Error('没收到完整的纪要，请重试。');
    return result;
  });
}

export async function wpsMeetingResult(first: unknown, projectId: string, signal?: AbortSignal) {
  const pending = MeetingPending.safeParse(first).data;
  return pending ? waitForMeeting('/api/wps/meeting-status', projectId, pending.requestId, signal) : first;
}
