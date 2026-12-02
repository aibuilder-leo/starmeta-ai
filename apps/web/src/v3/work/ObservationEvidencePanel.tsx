import { useEffect, useId, useState } from 'react';
import type { ObservationScreenshotMetadata } from '@starmeta-ai/contracts/rd';
import { needsRdLogin, onRdLoginRequired, rdFetch } from '../../rd-transport';
import { Button, DefinitionList } from '../ui';

type UnavailableReason = Extract<ObservationScreenshotMetadata, { status: 'unavailable' }>['reason'];

interface Observation {
  id: string;
  systemId: string;
  systemName?: string;
  url: string | null;
  observationUrl?: string | null;
  capturedAt: string;
  text: string;
  textAvailable?: boolean;
  screenshot?: { status: 'retained' } | { status: 'unavailable'; reason: UnavailableReason };
}

interface ObservationEvidencePanelProps {
  taskId: string;
  projectId?: string | null;
  refreshKey?: string | number;
}

type ListState = { status: 'loading' | 'failed' | 'unavailable' } | { status: 'ready'; observations: Observation[] };
type Preview = { status: 'loading' | 'unavailable' | 'failed' } | { status: 'ready'; src: string };

const screenshotLimit = 8 * 1024 * 1024;
const screenshotReason: Record<UnavailableReason, string> = {
  not_captured: '这次观察未采集截图或未获准采集。',
  sensitive_page: '页面含敏感内容，截图不可用。',
  purged: '截图已按留存规则清除。',
  missing_artifact: '留存的截图不可用。',
};
const observationTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const wrap = { overflowWrap: 'anywhere' } as const;

function displayUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch { return null; }
}

function parseList(value: unknown): Observation[] {
  if (!value || typeof value !== 'object' || !('observations' in value) || !Array.isArray(value.observations)) {
    throw new Error('Invalid observation list');
  }
  const observations: Observation[] = value.observations;
  if (observations.some((item) => !item || typeof item.id !== 'string' || typeof item.systemId !== 'string' ||
    typeof item.capturedAt !== 'string' || typeof item.text !== 'string')) {
    throw new Error('Invalid observation metadata');
  }
  return observations;
}

export function ObservationEvidencePanel({ taskId, projectId, refreshKey }: ObservationEvidencePanelProps) {
  const [loginRequired, setLoginRequired] = useState(needsRdLogin);
  useEffect(() => {
    const unsubscribe = onRdLoginRequired(() => setLoginRequired(true));
    if (needsRdLogin()) setLoginRequired(true);
    return unsubscribe;
  }, []);
  if (loginRequired) return <p role="status" className="v3-muted">请重新登录后查看观察证据。</p>;

  // A scope change unmounts mounted previews before the next project's requests begin.
  return <ScopedObservations key={JSON.stringify([projectId, taskId, refreshKey])} taskId={taskId} />;
}

function ScopedObservations({ taskId }: { taskId: string }) {
  const [state, setState] = useState<ListState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const path = '/api/sessions/' + encodeURIComponent(taskId) + '/observations';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const response = await rdFetch(path, { cache: 'no-store', signal });
        if ([401, 403, 404].includes(response.status)) {
          if (!signal.aborted) setState({ status: 'unavailable' });
          return;
        }
        if (!response.ok) throw new Error('Observation list unavailable');
        const observations = parseList(await response.json());
        if (!signal.aborted) setState({ status: 'ready', observations });
      } catch {
        if (!signal.aborted) setState({ status: 'failed' });
      }
    })();
    return () => controller.abort();
  }, [path, attempt]);

  if (state.status === 'loading') return <p role="status" className="v3-muted">正在读取观察证据…</p>;
  if (state.status === 'unavailable') return <p role="status" className="v3-muted">观察证据不可用。</p>;
  if (state.status === 'failed') {
    return <div>
      <p role="alert" className="v3-error">读取观察证据失败。</p>
      <Button onClick={() => { setState({ status: 'loading' }); setAttempt((previous) => previous + 1); }}>重试</Button>
    </div>;
  }
  if (state.status !== 'ready' || state.observations.length === 0) {
    return <p role="status" className="v3-empty">还没有读取过页面。</p>;
  }
  return <div className="v3-browser" aria-label="浏览器观察证据">
    {state.observations.map((observation) => <ObservationCard key={observation.id} observation={observation}
      path={path + '/' + encodeURIComponent(observation.id) + '/screenshot'} />)}
  </div>;
}

function ObservationCard({ observation, path }: { observation: Observation; path: string }) {
  const system = observation.systemName || observation.systemId;
  const registeredUrl = displayUrl(observation.url);
  const observedUrl = displayUrl(observation.observationUrl);
  const timestamp = Date.parse(observation.capturedAt);
  const screenshot = observation.screenshot;
  const headingId = useId();
  return <article aria-labelledby={headingId} className="v3-browser-shot" style={{ minWidth: 0 }}>
    <h3 id={headingId} style={wrap}>{system}</h3>
    <DefinitionList items={[
      { label: '登记地址', value: <span className="v3-mono" style={wrap}>{registeredUrl ?? '—'}</span> },
      ...(observedUrl && observedUrl !== registeredUrl
        ? [{ label: '观察地址', value: <span className="v3-mono" style={wrap}>{observedUrl}</span> }] : []),
      { label: '观察时间', value: Number.isFinite(timestamp)
        ? <time dateTime={observation.capturedAt}>{observationTime.format(timestamp)}</time> : '—' },
    ]} />
    {screenshot?.status === 'retained' ? <Screenshot path={path} system={system} /> :
      <p className="v3-tiny">{screenshot?.status === 'unavailable'
        ? screenshotReason[screenshot.reason] ?? '截图不可用。'
        : '这次观察没有可查看的截图。'}</p>}
    {observation.textAvailable !== false && observation.text.length > 0
      ? <pre className="v3-browser-text" style={wrap} tabIndex={0} aria-label={system + '的观察文本'}>{observation.text}</pre>
      : <p className="v3-tiny">观察文本不可用。</p>}
  </article>;
}

function Screenshot({ path, system }: { path: string; system: string }) {
  const [shown, setShown] = useState(false);
  const [preview, setPreview] = useState<Preview>({ status: 'loading' });
  const previewId = useId();

  useEffect(() => {
    if (!shown) return;
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    void (async () => {
      try {
        const response = await rdFetch(path, { headers: { Accept: 'image/png' }, cache: 'no-store', signal });
        if ([401, 403, 404].includes(response.status)) {
          if (!signal.aborted) setPreview({ status: 'unavailable' });
          return;
        }
        if (!response.ok) throw new Error('Screenshot request failed');
        const length = Number(response.headers.get('content-length'));
        if (response.headers.get('content-type') !== 'image/png' || !Number.isSafeInteger(length) ||
          length <= 0 || length > screenshotLimit) throw new Error('Invalid screenshot headers');
        const blob = await response.blob();
        if (blob.size !== length) throw new Error('Invalid screenshot length');
        if (signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setPreview({ status: 'ready', src: objectUrl });
      } catch {
        if (!signal.aborted) setPreview({ status: 'failed' });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, shown]);

  return <>
    <button type="button" className="v3-btn v3-btn-default" aria-expanded={shown} aria-controls={previewId}
      onClick={() => {
        if (!shown) setPreview({ status: 'loading' });
        setShown(!shown);
      }}>{shown ? '收起截图' : '查看截图'}</button>
    <div id={previewId} hidden={!shown}>
      {shown && <>
        {preview.status === 'loading' && <p role="status" className="v3-muted">正在读取截图…</p>}
        {preview.status === 'unavailable' && <p role="status" className="v3-muted">截图已不可用。</p>}
        {preview.status === 'failed' && <p role="alert" className="v3-error">读取截图失败。</p>}
        {preview.status === 'ready' && <img src={preview.src} alt={system + '的观察截图'}
          style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
          onError={() => { URL.revokeObjectURL(preview.src); setPreview({ status: 'failed' }); }} />}
      </>}
    </div>
  </>;
}
