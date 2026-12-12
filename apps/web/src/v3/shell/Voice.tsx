import { useEffect, useRef, useState } from 'react';
import { rdFetch } from '../../rd-transport';

const limit = 12 * 1024 * 1024;

export async function transcribe(audio: Blob, signal: AbortSignal) {
  if (audio.size > limit || !audio.size) throw Error('请选择小于 12 MB 的非空音频');
  const response = await rdFetch('/api/speech/transcribe', { method: 'POST', body: audio, signal,
    headers: { 'Content-Type': audio.type.split(';')[0] || 'audio/webm' } });
  if (!response.ok) throw Error('语音识别失败，请重试或改用文字输入');
  return (await response.json() as { text: string }).text;
}

export function Voice({ enabled, onText }: { enabled: boolean; onText: (text: string) => void }) {
  const recorder = useRef<MediaRecorder | undefined>(undefined);
  const work = useRef<AbortController | undefined>(undefined);
  const clock = useRef<number | undefined>(undefined);
  const press = useRef(0);
  const stopOnReady = useRef(false);
  const [state, setState] = useState<'idle'|'starting'|'recording'|'processing'>('idle');
  const [error, setError] = useState('');
  useEffect(() => () => {
    work.current?.abort();
    window.clearTimeout(clock.current);
    const rec = recorder.current;
    if (rec?.state === 'recording') rec.stop();
    rec?.stream.getTracks().forEach(track => track.stop());
  }, []);
  const stop = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
    else stopOnReady.current = true;
  };
  async function begin() {
    if (!enabled || state !== 'idle') return;
    setError(''); setState('starting'); stopOnReady.current = false;
    const controller = new AbortController();
    work.current = controller;
    let stream: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw Error('请在支持录音的安全浏览器中打开');
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (controller.signal.aborted) { stream.getTracks().forEach(t => t.stop()); return; }
      const rec = new MediaRecorder(stream);
      recorder.current = rec;
      const chunks: Blob[] = [];
      let bytes = 0;
      rec.ondataavailable = e => { bytes += e.data.size; chunks.push(e.data); if (bytes > limit) stop(); };
      rec.onerror = () => { stream?.getTracks().forEach(t => t.stop()); controller.abort(); setState('idle'); setError('录音失败，请重试'); };
      rec.onstop = () => {
        window.clearTimeout(clock.current);
        rec.stream.getTracks().forEach(t => t.stop());
        if (controller.signal.aborted) return;
        setState('processing');
        void transcribe(new Blob(chunks, { type: rec.mimeType }), controller.signal)
          .then(text => { if (!controller.signal.aborted) onText(text); })
          .catch(() => { if (!controller.signal.aborted) setError('识别失败，请检查音频并重试'); })
          .finally(() => { if (!controller.signal.aborted) setState('idle'); });
      };
      rec.start(1000); setState('recording');
      clock.current = window.setTimeout(stop, 180000);
      if (stopOnReady.current) stop();
    } catch (e) {
      stream?.getTracks().forEach(track => track.stop());
      if (!controller.signal.aborted) { setState('idle'); setError(e instanceof DOMException ? '无法使用麦克风，请检查浏览器权限' : '此浏览器无法录音'); }
    }
  }
  if (!enabled) return null;
  const title = state === 'recording' ? '结束录音' : '语音输入';
  return <>{error && <span className="tiny" role="alert" style={{ color: 'var(--err)' }}>{error}</span>}
    {state !== 'idle' && <span className="chip run" role="status">{state === 'recording' ? '录音中' : state === 'starting' ? '请求权限' : '识别中'}</span>}
    <button type="button" className={'icon mic' + (state === 'recording' ? ' pulse' : '')} title={title} aria-label={title}
      aria-pressed={state === 'recording'} disabled={!enabled || state === 'processing'}
      onPointerDown={event => {
        if (event.button !== 0 || state !== 'idle') return;
        event.currentTarget.setPointerCapture(event.pointerId);
        press.current = Date.now(); void begin();
      }}
      onPointerUp={() => { if (press.current && Date.now() - press.current > 450) stop(); else if (!press.current && state === 'recording') stop(); press.current = 0; }}
      onPointerCancel={() => { press.current = 0; stop(); }}
      onClick={event => { if (event.detail === 0) { if (state === 'recording') stop(); else void begin(); } }}>🎙</button></>;
}
