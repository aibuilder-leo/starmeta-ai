import { useCallback, useEffect, useRef, useState } from 'react';
import { rd } from '../studio/api';
import { errorText } from './common';
import { openSessionStream } from './stream';
import type { SessionView } from './types';

export function useSession(id: string, live = true) {
  const [view, setView] = useState<SessionView | null>(null);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const current = ++sequence.current;
    try { const result = await rd<SessionView>(`/api/sessions/${encodeURIComponent(id)}`, { signal }); if (!signal?.aborted && current === sequence.current) { setView(result); setError(''); } }
    catch (err) { if (!signal?.aborted && current === sequence.current) { setView(null); setError(errorText(err)); } }
  }, [id]);
  useEffect(() => {
    const controller = new AbortController(); setView(null); setError(''); setConnected(false);
    void refresh(controller.signal);
    if (live) openSessionStream(id, () => void refresh(controller.signal), setConnected, controller.signal);
    return () => controller.abort();
  }, [id, live, refresh]);
  useEffect(() => {
    if (!live || connected) return;
    const controller = new AbortController();
    const timer = setInterval(() => void refresh(controller.signal), 3000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [connected, live, refresh]);
  const refreshNow = useCallback(() => refresh(), [refresh]);
  return { view, error, refresh: refreshNow };
}
