import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import type { DesktopReceipt } from '@starmeta-ai/contracts/rd';
import { digest, now, requireDesktop } from './recipes';

// A large coding turn and an independent check can share the same provider
// quota. Never restart a stream once a response has been accepted.
export function quotaWait(response: Response, retry: number): number | undefined {
  if (response.status !== 429 || retry >= 2) return;
  const after = response.headers.get('retry-after');
  const wait = after === null ? 0 : /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
  if (Number.isFinite(wait) && wait <= 75_000) return Math.max(wait, retry === 0 ? 20_000 : 50_000);
}

export const desktopFetch: typeof fetch = async (url, init) => {
  for (let retry = 0; ; retry++) {
    const response = await fetch(url, init);
    const wait = quotaWait(response, retry);
    if (wait === undefined) return response;
    await response.body?.cancel().catch(() => undefined);
    await delay(wait, undefined, { signal: init?.signal ?? undefined });
  }
};

// Hash the original bytes. An ID without a terminal event is not a receipt.
export function recordStream(response: Response, payload: string, model: string, save: (r: DesktopReceipt, usage?: { input: number; output: number }) => void) {
  if (!response.ok || !response.body) return response;
  let usage: { input: number; output: number } | undefined;
  const hash = createHash('sha256');
  const decoder = new TextDecoder();
  let pending = '', requestId: string | undefined, finished = false;
  function observe(line: string) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { finished = true; return; }
    if (!data) return;
    const event = JSON.parse(data);
    requireDesktop(!event.error, '模型事件返回错误');
    if (Number.isSafeInteger(event.usage?.prompt_tokens) && Number.isSafeInteger(event.usage?.completion_tokens)) {
      usage = { input: event.usage.prompt_tokens, output: event.usage.completion_tokens };
    }
    if (event.id && event.model) {
      requireDesktop(event.model === model && typeof event.id === 'string' && /^[\w./:-]{1,150}$/.test(event.id)
        && (!requestId || requestId === event.id), '服务返回的请求编号或模型与试点不一致');
      requestId = event.id;
    }
    if (event.choices?.some((choice: { finish_reason?: string }) => choice.finish_reason)) finished = true;
  }
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      hash.update(bytes);
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop()!;
      requireDesktop(pending.length <= 65536, '模型事件过长');
      for (const line of lines) observe(line);
      controller.enqueue(bytes);
    },
    flush() {
      observe(pending + decoder.decode());
      requireDesktop(requestId && finished, '缺少模型服务请求编号或结束事件');
      const record = { requestId, at: now(), model, request: digest(payload), response: 'sha256:' + hash.digest('hex') };
      if (usage) save(record, usage);
      else save(record);
    },
  }));
  return new Response(body, { status: response.status, headers: response.headers });
}
