import { useCallback, useEffect, useRef, useState } from 'react';
import { post, RdApiError } from '../studio/api';
import type { Project } from '../v2/types';
import { errorText } from '../v2/common';
import { useSession } from '../v2/SessionPage';
import type { SessionView } from '../v2/types';
import { Dock } from './Dock';
import { Flow } from './Flow';
import { UpIcon, PanelIcon } from './icons';
import { Panel, type PanelTab } from './Panel';
import { modeLabel, queueReasonText, statusOf } from './status';

export function SessionPage({ id, runtime, projects, changed, notify }: {
  id: string;
  runtime?: string;
  projects: Project[] | null;
  changed: () => void;
  notify: (text: string) => void;
}) {
  const { view, error, refresh } = useSession(id);
  const [tab, setTab] = useState<PanelTab>('plan');
  const [panel, setPanel] = useState(() => window.innerWidth > 1100);
  const [version, setVersion] = useState(0);
  const [composer, setComposer] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);
  const stream = useRef<HTMLDivElement>(null);
  const refreshAll = useCallback(async () => { await refresh(); changed(); }, [refresh, changed]);
  useEffect(() => { if (view) setVersion(view.task.deliveryVersion); }, [view?.task.deliveryVersion]);
  useEffect(() => {
    const esc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setConfirmStop(false);
      setPanel(false);
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, []);
  const timelineLength = view?.timeline.length ?? 0;
  const deliveryLength = view?.deliveries?.length ?? 0;
  useEffect(() => {
    const element = stream.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [view?.task.id, timelineLength, deliveryLength]);
  if (error) return <div className="lt-wrap">
    <h1>读取会话失败</h1>
    <div className="lt-error" role="alert">读取失败：{error} <button className="lt-btn" onClick={() => void refresh()}>重试</button></div>
  </div>;
  if (!view) return <div className="lt-wrap lt-fg3">正在读取会话…</div>;
  const status = statusOf(view.task.state, view.task.waitReason, view.session.queueReason);
  const queueText = queueReasonText(view.session.queueReason);
  if (view.session.autonomyPolicy !== 'v2_publish') return <div className="lt-wrap">
    <h1>这是旧版任务</h1>
    <p className="lt-fg3">旧版任务需要在旧版工作台处理。当前界面只显示只读摘要，不提供任何操作。</p>
    <dl className="lt-kv" style={{ marginTop: 16 }}>
      <dt>标题</dt><dd>{view.task.title}</dd>
      <dt>状态</dt><dd>{status.label}</dd>
      <dt>项目</dt><dd>{view.task.projectName ?? '—'}</dd>
      <dt>员工</dt><dd>{view.task.employeeName ?? '—'}</dd>
      <dt>目标</dt><dd>{view.task.goal}</dd>
    </dl>
  </div>;
  const actions = view.allowedActions ?? [];
  const url = `/api/sessions/${encodeURIComponent(view.task.id)}`;
  const terminal = ['done', 'partial', 'cancelled'].includes(view.task.state);
  const review = actions.includes('accept');
  const canRetry = view.task.state === 'failed' && actions.includes('retry');
  const canMessage = actions.includes('message');
  const composerEnabled = !terminal && (canMessage || review || canRetry);
  const placeholder = review ? `写返工意见，会生成 v${view.task.deliveryVersion + 1}`
    : canRetry ? '补充说明后重试'
      : terminal ? '会话已结束'
        : canMessage ? '补充要求，下一个检查点生效' : '等待你处理后再继续';
  const baseBranch = projects?.find((project) => project.id === view.task.projectId)?.baseBranch ?? null;
  const perform = async (path: string, body: Record<string, unknown>, success?: () => void): Promise<boolean> => {
    if (busy) return false;
    setBusy(true); setNotice('');
    try {
      await post(path, { expectedVersion: view.task.version, ...body });
      setComposer('');
      await refreshAll();
      success?.();
      return true;
    } catch (err) {
      if (err instanceof RdApiError && err.status === 409) { await refreshAll(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(err));
      return false;
    } finally { setBusy(false); }
  };
  /** D6: supplement first, then retry with the version returned by the supplement. */
  const retry = async () => {
    if (busy) return;
    const text = composer.trim();
    setBusy(true); setNotice('');
    try {
      let version = view.task.version;
      if (text) {
        const result = await post<SessionView & { requires?: string }>(`${url}/messages`, { expectedVersion: version, text });
        if (result.requires === 'plan_upgrade') {
          setNotice('补充涉及计划外范围，尚未纳入执行。');
          setComposer('');
          await refreshAll();
          return;
        }
        version = result.task.version;
        setComposer('');
        await refreshAll();
      }
      await post(`${url}/retry`, { expectedVersion: version });
      await refreshAll();
    } catch (err) {
      if (err instanceof RdApiError && err.status === 409) { await refreshAll(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(err));
    } finally { setBusy(false); }
  };
  const submitComposer = async () => {
    if (busy || !composerEnabled || !composer.trim()) return;
    if (review) { await perform(`${url}/deliveries/${view.task.deliveryVersion}/decision`, { decision: 'reject', comment: composer.trim() }); return; }
    if (canRetry) { await retry(); return; }
    if (!canMessage) return;
    const text = composer.trim();
    if (busy) return;
    setBusy(true); setNotice('');
    try {
      const result = await post<SessionView & { requires?: string }>(`${url}/messages`, { expectedVersion: view.task.version, text });
      setComposer('');
      if (result.requires === 'plan_upgrade') setNotice('补充涉及计划外范围，尚未纳入执行。');
      await refreshAll();
    } catch (err) {
      if (err instanceof RdApiError && err.status === 409) { await refreshAll(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(err));
    } finally { setBusy(false); }
  };
  const openPanel = (nextTab: PanelTab, nextVersion?: number) => {
    setTab(nextTab);
    if (nextVersion !== undefined) setVersion(nextVersion);
    setPanel(true);
  };
  return <div className={`lt-sx${panel ? '' : ' nopanel'}`}>
    <div className="lt-sx-main">
      <header className="lt-sx-head">
        <div className="lt-grow">
          <h1 className="lt-ell">{view.task.title}</h1>
          <div className="lt-meta">
            <span className="lt-st"><span className={`lt-dot ${status.dot}`} />{status.label}</span>
            {queueText && <span className="lt-chip lt-queue">排队原因：{queueText}</span>}
            <span className="lt-chip">{view.task.publicNumber}</span>
            <span className="lt-chip">{view.task.projectName ?? '—'}</span>
            <span className="lt-chip">{modeLabel(view.task.kind)}</span>
            <span className="lt-chip">{view.task.employeeName ?? '全栈研发'}</span>
            {view.task.deliveryVersion > 0 && <span className="lt-chip">v{view.task.deliveryVersion}</span>}
            {view.task.stopping && <span className="lt-chip">停止确认中</span>}
          </div>
        </div>
        {actions.includes('pause') && <button className="lt-btn ghost red" disabled={busy} onClick={() => setConfirmStop(true)}>停止</button>}
        <button className={`lt-icon-btn${panel ? ' on' : ''}`} aria-label="工作面板" onClick={() => setPanel(!panel)}><PanelIcon size={15} /></button>
      </header>
      <div className="lt-stream" ref={stream}><Flow view={view} openPanel={openPanel} /></div>
      <div className="lt-bottom"><div className="lt-bottom-in">
        <Dock view={view} refresh={refreshAll} openPanel={openPanel} focusComposer={() => document.getElementById('lt-reply')?.focus()} retry={retry} busy={busy} />
        <div className="lt-comp">
          <textarea id="lt-reply" aria-label="补充要求" rows={1} placeholder={placeholder} disabled={!composerEnabled || busy}
            value={composer} onChange={(event) => setComposer(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submitComposer(); } }} />
          <div className="lt-comp-bar">
            <span className="lt-chip">{modeLabel(view.task.kind)} · 本地</span>
            <button className="lt-send" aria-label="发送" disabled={!composerEnabled || busy || !composer.trim()} onClick={() => void submitComposer()}><UpIcon size={15} /></button>
          </div>
        </div>
        <div className="lt-hintline">高风险操作会停下来等你；合并和部署始终由你完成。</div>
        {notice && <div className="lt-notice" role="status" aria-live="polite">{notice}</div>}
      </div></div>
    </div>
    {panel && <>
      <button className="lt-panel-backdrop" aria-label="关闭工作面板" onClick={() => setPanel(false)} />
      <Panel view={view} tab={tab} setTab={setTab} version={version} setVersion={setVersion} close={() => setPanel(false)} baseBranch={baseBranch} runtime={runtime} />
    </>}
    {confirmStop && <div className="lt-mbg open" onClick={(event) => { if (event.target === event.currentTarget) setConfirmStop(false); }}>
      <div className="lt-modal" role="dialog" aria-modal="true" aria-label="停止会话">
        <h1 style={{ fontSize: 15 }}>停止这个会话？</h1>
        <p className="lt-fg3 lt-sm">已有改动和证据会保留，之后可以补充说明再继续。</p>
        <div className="lt-mfoot">
          <button className="lt-btn ghost" onClick={() => setConfirmStop(false)}>取消</button>
          <button className="lt-btn pri" disabled={busy} onClick={() => { setConfirmStop(false); void perform(`${url}/stop`, { intent: 'pause' }, () => notify('已停止')); }}>停止</button>
        </div>
      </div>
    </div>}
  </div>;
}
