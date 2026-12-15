import { useRef, useState } from 'react';
import type { ManualConfirmation } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session } from '../types';
import { proofOf, versionFacts, versionOf } from '../shell/evidence';
import './manual-acceptance.css';

interface Props {
  session: V3Session;
  disabled: boolean;
  className: string;
  label?: string;
  accept: (confirmation?: ManualConfirmation) => void;
}

/** Changing delivery, evidence, or task revision discards all checkmarks, even in a second panel. */
export function AcceptDelivery(props: Props) {
  const { session, className, label, disabled, accept } = props;
  const proof = proofOf(session);
  const delivery = versionOf(session);
  if (!delivery || session.task.state !== 'review' || session.p1Features?.canDecideDelivery === false) return null;
  const rows = proof?.checks?.flatMap((check, i) => check.result === 'unverified' ? [{ ...check, index: i }] : []) ?? [];
  if ((delivery.evidence && !proof) || (proof && versionFacts({ ...delivery, evidence: proof }).mismatch) ||
      (proof?.baseSha && session.task.baseSha && proof.baseSha !== session.task.baseSha) || (rows.length && !proof?.id)) {
    return <span role="alert">交付证据与当前版本不一致，请刷新后核对</span>;
  }
  if (!rows.length || !proof?.id) return <button type="button" className={className} disabled={disabled} onClick={() => accept()}>{label ?? '通过'}</button>;
  return <ConfirmChecks key={[session.task.id,session.task.version,delivery.version,proof.id].join('/')}
    {...props} rows={rows} evidenceId={proof.id}/>;
}

function ConfirmChecks({ session, disabled, className, accept, rows, evidenceId }: Props & {
  rows: Array<{ index:number; text:string; basis?:string }>; evidenceId:string;
}) {
  const [checked, setChecked] = useState<number[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const version = session.task.deliveryVersion;
  const proof = proofOf(session);
  const files = versionOf(session)?.codingArtifacts;
  const submit = () => {
    if (disabled || !rows.every(row => checked.includes(row.index))) return;
    dialog.current?.close();
    accept({ evidenceId, checkIndexes: rows.map(row => row.index) });
  };
  return <>
    <button type="button" className={className} disabled={disabled} aria-haspopup="dialog"
      onClick={() => { setChecked([]); dialog.current?.showModal(); }}>验收 v{version} · {rows.length} 项需核对</button>
    <dialog className="manual-acceptance" aria-label={'验收 v' + version} ref={dialog}>
      <h2>验收 v{version}</h2>
      <p>以下条件未由平台自动验证。请对照本版交付逐项核对，确认后将记录本次人工判断。</p>
      {proof?.commitSha && <p>候选提交 <code>{proof.commitSha.slice(0,12)}</code></p>}
      {files?.status === 'available' && <details open><summary>本版改动 · {files.files.length} 个文件</summary>
        <ul>{files.files.map(file => <li key={file.path}><code>{file.path}</code></li>)}</ul></details>}
      {rows.map(row => <label key={row.index}>
        <input type="checkbox" checked={checked.includes(row.index)} onChange={e => {
          const mark = e.currentTarget.checked;
          setChecked(prev => mark ? [...prev, row.index] : prev.filter(i => i !== row.index));
        }}/>
        <span>{row.text}{row.basis && <small>{row.basis}</small>}</span>
      </label>)}
      <footer><button type="button" className={className} onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className={className} disabled={disabled || checked.length !== rows.length}
          onClick={submit}>确认验收 v{version}</button></footer>
    </dialog>
  </>;
}
