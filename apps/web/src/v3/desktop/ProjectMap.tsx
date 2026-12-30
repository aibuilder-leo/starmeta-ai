import { useEffect, useState } from 'react';
import type { DesktopCase, DesktopCommand, DesktopMapView } from '@starmeta-ai/contracts/rd/browser';
import { api } from '../api';
import { v3Link } from '../copy';
import { post, rd } from '../http';
import { Button, Dialog, InlineError, Section } from '../ui';
import { endpoint, EvidencePlayer, Frame, Outcome, short, stamp } from './EvidencePlayer';

type Sheet = 'draft' | 'approved' | 'dispatch' | 'revoke';
export function ProjectMap({ projectId, onChanged }: { projectId: string; onChanged(): void }) {
  const path = endpoint(projectId);
  const [view, update] = useState<DesktopMapView>();
  const [request, refresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet>();
  const [first, setFirst] = useState<DesktopCase>();
  const [goal, setGoal] = useState('');
  const [pending, setPending] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const map = sheet === 'approved' ? view?.approved : view?.draft ?? view?.approved;
  const working = pending || view?.busy;
  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    let timer: number | undefined;
    void rd<DesktopMapView>(path, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      update(data);
      if (data.busy) timer = window.setTimeout(() => refresh(n => n + 1), 4000);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [path, request, pending]);

  const open = (which?: Sheet) => { setConfirmed(false); setError(null); setSheet(which); };
  async function apply(command: DesktopCommand) {
    if (pending) return;
    setPending(true); setError(null);
    try {
      const data = await post<DesktopMapView>(path, command);
      update(data);
      open(command.action === 'discover' ? 'draft' : undefined);
    } catch (e) { setError((e as Error).message); }
    finally { setPending(false); }
  }
  async function dispatch() {
    if (!view?.approved || !goal.trim() || working) return;
    setPending(true); setError(null);
    try {
      const { task } = await api.createSession({ projectId, goal: goal.trim(), runnerPref: 'local', desktopMapRevision: view.approved.revision });
      onChanged();
      location.hash = v3Link('/w/' + encodeURIComponent(task.publicNumber));
    } catch (e) { setError((e as Error).message); }
    finally { setPending(false); }
  }
  const failure = <InlineError message={error} onDismiss={() => setError(null)} onRetry={() => { setError(null); refresh(n => n + 1); }} />;
  const state = view?.stale ? '待重新校准' : view?.draft ? '待确认' : view?.approved ? '已启用' : '未启用';
  const canDispatch = view?.approved && !view.draft && !view.stale && !working;
  return <Section title="产品功能地图" actions={<div className="sd-actions">
    {view?.approved && <Button kind="ghost" disabled={pending} onClick={() => open('revoke')}>停用</Button>}
    <Button disabled={!view || working} onClick={() => apply({ action: 'discover' })}>{map ? '重新走查' : '走查 Studio'}</Button>
    {map && <Button onClick={() => open(view?.draft ? 'draft' : 'approved')}>{view?.draft ? '检查地图' : '查看地图'}</Button>}
    {view?.approved && <Button kind="primary" disabled={!canDispatch} onClick={() => open('dispatch')}>从地图派活</Button>}
  </div>}>
    {!sheet && failure}
    {view?.error && !error && <p className="v3-error">{view.error}</p>}
    {working && <p role="status">验收机正在工作。走查时会启动独立 Studio 窗口，请勿操作该窗口。</p>}
    {view && <div className="sd-summary">
      <span><b>{state}</b> · 本机试点{map && ` · ${short(map.calibration.sha)} · ${stamp(map.calibration.endedAt)}`}</span>
      {map ? <div className="sd-tiles">{map.routes.map(route => {
        const check = map.calibration.checks.find(c => c.id === route.id)!;
        const step = check.steps.at(-1)!;
        return <button key={route.id} type="button" onClick={() => {
          setFirst(route.id); open(view.draft ? 'draft' : 'approved');
        }}>
          <span className="sd-preview"><Frame key={step.image} project={projectId} step={step} /></span>
          <strong>{route.title}</strong>
          <span className="sd-tile-line">{route.id} · {route.actions.length} 步 <Outcome result={check.outcome} /></span>
        </button>;
      })}</div> :
        <p>星伴将读取固定版本的源码，操作本机 Studio 窗口并调用已配置的模型。每步留图，核对路径后再启用。</p>}
      {view.draft && view.approved && <Button kind="ghost" onClick={() => open('approved')}>查看当前生效版本 {short(view.approved.revision)}</Button>}
    </div>}
    <Dialog open={sheet === 'draft' || sheet === 'approved'} title={sheet === 'draft' ? '核对操作路径 · 地图草稿' : '产品功能地图 · 已启用'} size="lg"
      onClose={() => open()} testId="desktop-map">
      {failure}
      {map && <EvidencePlayer key={map.revision} map={map} proof={map.calibration} initial={first} />}
      {map && sheet === 'draft' && <div className="sd-confirm">
        <label><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          已核对路径、预期与截图。允许在此版本上自动复现和验收，走查中发现的缺陷仍保留。</label>
        <Button kind="primary" disabled={!confirmed || working || view?.stale} onClick={() => apply({ action: 'approve', revision: map.revision, confirmed: true })}>确认启用</Button>
      </div>}
    </Dialog>
    <Dialog open={sheet === 'dispatch'} title="派发 Studio 桌面修复" size="md" onClose={() => open()}>
      {failure}
      <form className="sd-dispatch" onSubmit={e => { e.preventDefault(); void dispatch(); }}>
        <label>用户遇到了什么问题？
          <textarea maxLength={4000} required value={goal} onChange={e => setGoal(e.target.value)} placeholder="描述入口、动作和期望结果。星伴将先定位并复现。" />
        </label>
        <p>绑定地图 {view?.approved && short(view.approved.revision)} · 本机执行 · 仅交付代码差异</p>
        <p>独立窗口将复验原问题和相邻路径。可稳定重现的失败最多自动返工两次，交付仍由你验收。</p>
        <div className="v3-dialog-actions"><Button onClick={() => open()}>取消</Button><Button type="submit" kind="primary" disabled={!canDispatch || !goal.trim()}>开始复现与修复</Button></div>
      </form>
    </Dialog>
    <Dialog open={sheet === 'revoke'} title="停用桌面验收" onClose={() => open()}>
      {failure}
      <p>停止本机走查，绑定此地图的任务不能继续桌面验收。保留已有截图和历史记录。</p>
      <div className="v3-dialog-actions">
        <Button onClick={() => open()}>取消</Button>
        <Button danger disabled={pending} onClick={() => { if (view?.approved) void apply({ action: 'revoke', revision: view.approved.revision }); }}>确认停用</Button>
      </div>
    </Dialog>
  </Section>;
}
