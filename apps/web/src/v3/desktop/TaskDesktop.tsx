import { useState } from 'react';
import type { DesktopCase, DesktopRun, DesktopTaskView } from '@starmeta-ai/contracts/rd/browser';
import { Button, Dialog } from '../ui';
import { EvidencePlayer, labels, Outcome, short, stamp } from './EvidencePlayer';

export function TaskDesktop({ view }: { view: DesktopTaskView }) {
  const { map, runs } = view;
  const [open, setOpen] = useState(false);
  const [selection, select] = useState<{ id: string; index: number; path?: DesktopCase }>();
  const latest = runs.at(-1);
  const attempts = runs.filter(r => !r.ordinal);
  const title = (run: DesktopRun) => {
    if (!run.ordinal) return attempts.length > 1 ? '自主复现 ' + (attempts.indexOf(run) + 1) : '自主复现';
    return run.status === 'blocked' ? '验收尝试 ' + (runs.indexOf(run) + 1 - attempts.length) : '第 ' + run.ordinal + ' 版';
  };
  const round = selection ? runs.find(r => r.id === selection.id) : latest;
  const proof = round ? round.proofs[selection?.index ?? 0] : map.calibration;
  const before = round && runs.slice(0, runs.indexOf(round)).reverse().find(r => r.ordinal && r.status !== 'blocked' && r.proofs[0]);
  const steps = runs.flatMap(r => r.proofs).flatMap(p => p.checks).reduce((n, c) => n + c.steps.length, 0);

  return <div className="sd-bar">
    <div>
      <strong>桌面验收</strong>
      <span>{latest ? labels[latest.status] : '已绑定地图'} · {steps} 步实录</span>
      <span>地图 {short(map.revision)}</span>
      {latest && <span>{title(latest)} · {short(latest.sha)}</span>}
    </div>
    <Button onClick={() => { select(undefined); setOpen(true); }}>查看桌面证据</Button>
    <Dialog open={open} title="Studio 桌面验收记录" size="lg" testId="desktop-history" onClose={() => setOpen(false)}>
      <div className="sd-versions">
        <button type="button" aria-pressed={!round} onClick={() => select({ id: 'map', index: 0 })}>
          功能地图 <small>{short(map.calibration.sha)}</small>
        </button>
        {runs.map(r => <button type="button" key={r.id} aria-pressed={round?.id === r.id} onClick={() => select({ id: r.id, index: 0 })}>
          {title(r)} · {labels[r.status]} <small>{short(r.sha)}</small>
        </button>)}
      </div>
      {round && <>
        <div className="sd-reason" data-status={round.status}>
          <b>{labels[round.status]} · {stamp(round.at)}</b>
          <div>{round.reason}</div>
        </div>
        {round.proofs.length > 1 && <div className="sd-actions">
          {round.proofs.map((p, index) => <Button key={p.id} kind={proof?.id === p.id ? 'primary' : 'default'}
            onClick={() => select({ id: round.id, index })}>{p.phase === 'confirm' ? '新窗口复查反例' : '首次独立验收'}</Button>)}
        </div>}
      </>}
      {proof && <EvidencePlayer key={proof.id + (selection?.path ?? '')} proof={proof} map={map}
        previous={round?.ordinal ? before?.proofs[0] ?? map.calibration : undefined} run={round} initial={selection?.path} />}
      {!!view.calls?.length && <details className="sd-receipt">
        <summary>开发模型回执 · {view.calls.length} 次完整响应</summary>
        <dl>{view.calls.map(({ stage, attempt, receipt: r }) => <div key={attempt + r.requestId} className="sd-model">
          <dt>{stage === 'understand' ? '理解' : '开发'} · {attempt}</dt>
          <dd>{stamp(r.at)} · {r.model} · {r.requestId}<br />请求 {r.request}<br />响应 {r.response}</dd>
        </div>)}</dl>
      </details>}
      {runs.length > 0 && <div className="sd-table">
        <table>
          <caption>各版本实测结果 · 点击状态可定位操作步骤</caption>
          <thead><tr><th>验收记录</th>{map.routes.map(r => <th key={r.id}>{r.id} · {r.title}</th>)}</tr></thead>
          <tbody>{runs.map(r => <tr key={r.id}>
            <th>{title(r)} · {short(r.sha)}</th>
            {map.routes.map(({ id }) => {
              const check = r.proofs[0]?.checks.find(c => c.id === id);
              return <td key={id}><button type="button" disabled={!check} aria-label={title(r) + ' ' + id + ' 的实测结果'}
                onClick={event => {
                  select({ id: r.id, index: 0, path: id });
                  event.currentTarget.closest('dialog')?.scrollTo({ top: 0 });
                }}><Outcome result={check?.outcome} /></button></td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>}
    </Dialog>
  </div>;
}
