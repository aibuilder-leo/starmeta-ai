import { browserRequestId } from '../../browser-request-id';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RdApiError, rd } from '../../studio/api';
import { Button, Chip, Dialog, Section, Time } from '../ui';

interface FalsePassState {
  active: boolean;
  version: number;
  actor: { kind: 'user'; subjectId: string };
  at: string;
}

type HistoryEntry = FalsePassState & { reason: string; evidence: string | null };
type ReadState = { kind: 'loading' | 'unavailable' | 'failed' } | { kind: 'ready'; history: HistoryEntry[] };
type Editor = { kind: 'mark' | 'revoke'; expectedVersion: number };

export interface FalsePassPanelProps {
  taskId: string;
  deliveryVersion: number;
  accepted: boolean;
  canEdit?: boolean;
  onChanged?: () => void;
}

const textLimit = 2000;

export function FalsePassPanel({ taskId, deliveryVersion, accepted, canEdit = true, onChanged }: FalsePassPanelProps) {
  if (!accepted) return null;
  const path = `/api/sessions/${encodeURIComponent(taskId)}/deliveries/${deliveryVersion}/false-pass`;
  return <FalsePassActions key={path} path={path} canEdit={canEdit} onChanged={onChanged} />;
}

function FalsePassActions({ path, canEdit, onChanged }: { path: string; canEdit: boolean; onChanged?: () => void }) {
  const [view, setView] = useState<ReadState>({ kind: 'loading' });
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [reason, setReason] = useState('');
  const [evidence, setEvidence] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [submitError, setSubmitError] = useState<string>();
  const mutation = useRef<AbortController | null>(null);
  const pending = useRef<{ payload: string; key: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void rd<HistoryEntry[]>(path, { signal: controller.signal }).then((history) => {
      if (!controller.signal.aborted) setView({ kind: 'ready', history });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setView({ kind: error instanceof RdApiError && [401, 403, 404].includes(error.status) ? 'unavailable' : 'failed' });
    });
    return () => controller.abort();
  }, [path, revision]);

  useEffect(() => () => mutation.current?.abort(), []);

  const history = view.kind === 'ready' ? view.history : [];
  const current = history[0];
  const nextAction = current?.active ? 'revoke' : 'mark';
  const actionLabel = nextAction === 'mark' ? '登记假通过' : '撤销假通过';
  const refresh = () => { setView({ kind: 'loading' }); setRevision((value) => value + 1); };
  const dismiss = () => { setEditor(null); setSubmitError(undefined); pending.current = null; };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editor || !canEdit || readOnly || mutation.current || !reason.trim() || (editor.kind === 'mark' && !evidence.trim())) return;
    const method = editor.kind === 'mark' ? 'PUT' : 'DELETE';
    const body = { expectedVersion: editor.expectedVersion, reason: reason.trim(),
      ...(editor.kind === 'mark' ? { evidence: evidence.trim() } : {}) };
    const payload = JSON.stringify([method, body]);
    if (pending.current?.payload !== payload) pending.current = { payload, key: browserRequestId() };
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setSubmitError(undefined);
    try {
      await rd<FalsePassState>(path, { method, body, idempotencyKey: pending.current.key, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof RdApiError && [401, 404].includes(error.status)) {
        dismiss();
        setNotice(undefined);
        setView({ kind: 'unavailable' });
      } else if (error instanceof RdApiError && error.status === 403) {
        dismiss();
        setReadOnly(true);
        setNotice({ text: '当前账号没有修改此标记的权限。', error: true });
      } else if (error instanceof RdApiError && error.status === 409) {
        dismiss();
        setNotice({ text: '标记已更新。请查看当前状态，再提交。', error: true });
        refresh();
      } else {
        setSubmitError(error instanceof RdApiError && error.status < 500 ? error.message : '提交结果暂不明确，请重试原请求。');
      }
      return;
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
    if (controller.signal.aborted) return;
    dismiss();
    setNotice({ text: method === 'PUT' ? '已登记假通过' : '已撤销假通过标记' });
    refresh();
    onChanged?.();
  };

  return <div data-testid="false-pass-panel">
    <Section title="假通过" actions={view.kind === 'ready' && canEdit && !readOnly &&
      <Button onClick={() => {
        setEditor({ kind: nextAction, expectedVersion: current?.version ?? 0 });
        setReason(''); setEvidence(''); setNotice(undefined);
      }}>{actionLabel}</Button>}>
      {view.kind === 'loading' && <p className="v3-tiny" role="status">正在读取标记…</p>}
      {view.kind === 'failed' && <p className="v3-tiny" role="alert">标记读取失败。 <Button kind="ghost" onClick={refresh}>重试</Button></p>}
      {view.kind === 'unavailable' && <p className="v3-tiny" role="status">标记不可用。</p>}
      {view.kind === 'ready' && <>
        <Chip tone={current?.active ? 'warn' : 'muted'}>{current?.active ? '已登记' : '未标记'}</Chip>
        {history.length > 0 && <details>
          <summary>标记变更记录</summary>
          <ol className="v3-rows">{history.map((entry) => <li key={entry.version}>
            <strong>{entry.active ? '登记' : '撤销'}</strong> <Time value={entry.at} />
            <p>{entry.reason}</p>
            {entry.evidence && <p className="v3-tiny">证据说明：{entry.evidence}</p>}
          </li>)}</ol>
        </details>}
      </>}
      {notice && <p className="v3-tiny" role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    </Section>
    <Dialog open={editor !== null} title={editor?.kind === 'revoke' ? '撤销假通过' : '登记假通过'}
      onClose={() => { if (!mutation.current) dismiss(); }} testId="false-pass-dialog">
      <form className="v3-form" onSubmit={(event) => void submit(event)}>
        <label>{editor?.kind === 'revoke' ? '撤销原因' : '登记原因'}
          <textarea required rows={3} maxLength={textLimit} disabled={busy} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        {editor?.kind === 'mark' && <label>证据说明
          <textarea required rows={3} maxLength={textLimit} disabled={busy} value={evidence} onChange={(event) => setEvidence(event.target.value)} />
        </label>}
        {submitError && <p role="alert">{submitError}</p>}
        <div className="v3-result-head">
          <Button kind="ghost" disabled={busy} onClick={dismiss}>取消</Button>
          <Button type="submit" kind="primary" disabled={busy || !canEdit || !reason.trim() || (editor?.kind === 'mark' && !evidence.trim())}>
            {busy ? '提交中…' : editor?.kind === 'revoke' ? '确认撤销' : '确认登记'}
          </Button>
        </div>
      </form>
    </Dialog>
  </div>;
}
