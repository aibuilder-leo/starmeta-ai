import { rdFetch } from '../rd-transport';

function openStream(path: string, onEvent: () => void, onState: (connected: boolean) => void, signal: AbortSignal) {
  const run = async () => {
    let last = '0';
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await rdFetch(path, {
          headers: { Accept: 'text/event-stream', 'Last-Event-ID': last }, signal,
        });
        if (response.status === 401) return;
        if (response.status !== 200 || !response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel();
          throw new Error('stream unavailable');
        }
        reader = response.body.getReader();
        let live = false;
        const decoder = new TextDecoder(); let buffer = '';
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/); buffer = frames.pop() ?? '';
          let changed = false;
          for (const frame of frames) {
            const eventId = frame.split(/\r?\n/).find((line) => line.startsWith('id:'));
            if (eventId) last = eventId.slice(3).trim();
            if (frame.split(/\r?\n/).some((line) => line.startsWith('event:'))) changed = true;
          }
          if (changed) {
            if (!live) { live = true; onState(true); }
            onEvent();
          }
        }
      } catch { /* Reconnect and poll when the stream is unavailable. */ }
      finally { await reader?.cancel().catch(() => undefined); reader?.releaseLock(); }
      if (signal.aborted) return;
      onState(false);
      await new Promise<void>((resolve) => {
        const abort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 3000);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
  };
  void run();
}

export function openSessionStream(id: string, onEvent: () => void, onState: (connected: boolean) => void, signal: AbortSignal) {
  openStream(`/api/sessions/${encodeURIComponent(id)}/stream`, onEvent, onState, signal);
}

export function openOverviewStream(onEvent: () => void, signal: AbortSignal, onState: (connected: boolean) => void = () => undefined) {
  openStream('/api/sessions/stream', onEvent, onState, signal);
}
