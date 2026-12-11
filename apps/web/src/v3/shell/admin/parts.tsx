import type { ReactNode } from 'react';

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="set-r"><span className="grow">{label}</span>{children}</div>;
}
export function Toggle({ label, description, checked, disabled, onClick }: { label: string; description?: string; checked: boolean; disabled?: boolean; onClick: () => void }) {
  return <button type="button" role="switch" aria-label={label} title={description} aria-description={description} aria-checked={checked} className={'switch2' + (checked ? ' on' : '')} disabled={disabled} onClick={onClick} />;
}
export function Confirm({ title, children, busy, onClose, onConfirm }: { title: string; children: ReactNode; busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return <div className="modal-bg"><div className="modal" role="dialog" aria-modal="true" aria-label={title}><h3>{title}</h3>
    <p>{children}</p><div className="acts"><button className="btn" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn ink" disabled={busy} onClick={onConfirm}>确认</button></div></div></div>;
}
