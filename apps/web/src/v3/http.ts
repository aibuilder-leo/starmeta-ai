import { hash as sha256 } from 'fast-sha256';
import { browserRequestId } from '../browser-request-id';
import { rdFetch } from '../rd-transport';

export class RdApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly details?: unknown) {
    super(message);
  }
}

export async function rd<T>(path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string; signal?: AbortSignal; respondAsync?: boolean }): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init?.respondAsync) headers.Prefer = 'respond-async';
  if (init?.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
  const response = await rdFetch(path, {
    method: init?.method ?? 'GET',
    headers,
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init?.signal,
  });
  const data = await response.json().catch(() => ({})) as { error?: { message?: string; code?: string; details?: unknown } };
  if (!response.ok) throw new RdApiError(data.error?.message ?? '请求失败', response.status, data.error?.code, data.error?.details);
  return data as T;
}

export async function download(path: string, filename: string): Promise<void> {
  const response = await rdFetch(path);
  if (!response.ok) throw new RdApiError('导出失败', response.status);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  URL.revokeObjectURL(url);
}

const pendingKeys = new Map<string, string>();

/** Persist only a payload digest and request ID; never persist task text or credentials. */
export async function post<T>(path: string, body?: Record<string, unknown>, withRequestId = false): Promise<T> {
  return writeRequest(path, 'POST', body, withRequestId);
}

export async function writeRequest<T>(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: Record<string, unknown>, withRequestId = false): Promise<T> {
  return withRequestKey(path, method, body, key =>
    rd<T>(path, { method, body: withRequestId ? { ...body, requestId: key } : body, idempotencyKey: key }));
}

/** Release the key only once the actual result arrives, including a background submission. */
export async function withRequestKey<T>(path: string, method: 'POST' | 'PUT' | 'DELETE', body: Record<string, unknown> | undefined, finish: (key: string) => Promise<T>) {
  const bytes = new TextEncoder().encode(JSON.stringify(method === 'POST' ? [path, body ?? null] : [method, path, body ?? null]));
  const digest = crypto.subtle ? new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)) : sha256(bytes);
  const slot = `rd-request:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  let key = pendingKeys.get(slot);
  try { key ??= sessionStorage.getItem(slot) ?? undefined; } catch { /* Memory fallback for unavailable browser storage. */ }
  key ??= browserRequestId();
  pendingKeys.set(slot, key);
  try { sessionStorage.setItem(slot, key); } catch { /* Keep the same request key for in-session retries. */ }
  const result = await finish(key);
  pendingKeys.delete(slot);
  try { sessionStorage.removeItem(slot); } catch { /* A completed request does not depend on storage cleanup. */ }
  return result;
}

export type StreamState = 'connecting' | 'connected' | 'reconnecting';

export function openTaskStream(id: string, onEvent: () => void, signal: AbortSignal, onState?: (state: StreamState) => void): void {
  const run = async () => {
    let last = '0';
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await rdFetch(`/api/tasks/${encodeURIComponent(id)}/stream`, {
          headers: { Accept: 'text/event-stream', 'Last-Event-ID': last },
          signal,
        });
        if (response.status === 401) return;
        if (!response.ok || !response.body) throw new Error('stream');
        reader = response.body.getReader();
        onState?.('connected');
        const decoder = new TextDecoder();
        let buffer = '';
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
          const parts = buffer.split('\n\n');
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            const idLine = part.split('\n').find((line) => line.startsWith('id: '));
            if (idLine) last = idLine.slice(4).trim();
            if (part.includes('event:')) onEvent();
          }
        }
      } catch {
        if (signal.aborted) return;
      } finally {
        await reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
      }
      if (signal.aborted) return;
      onState?.('reconnecting');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };
  void run();
}
