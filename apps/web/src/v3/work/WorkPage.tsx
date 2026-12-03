import { useCallback, useEffect, useState } from 'react';
import { api, openSessionStream } from '../api';
import { v3Link } from '../copy';
import { toneOf, userStateLabelOf } from '../status';
import type { Overview, V3Session } from '../types';
import { Button, Section, Status, Tabs } from '../ui';
import { Dock } from './Dock';
import { InputBox } from './InputBox';
import { PlanPanel } from './PlanPanel';
import { Results } from './Results';
import { SandboxPanel } from './SandboxPanel';
import { TeamMembersDialog } from './TeamMembersDialog';
import { PhaseProgress, Timeline } from './Timeline';
import { WorkHeader } from './WorkHeader';

interface WorkPageProps { id: string; projects: Overview['projects'] | undefined; requestedDeliveryVersion?: number; onChanged: () => void; notify: (message: string) => void }

/** 工作项详情：过程记录 + 停靠区 + 输入框 + 沙箱实况 / 计划 / 成果。 */
export function WorkPage({ id, projects, requestedDeliveryVersion, onChanged, notify }: WorkPageProps) {
  void onChanged;
  const [session, setSession] = useState<V3Session | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'sandbox' | 'plan' | 'result'>(requestedDeliveryVersion === undefined ? 'sandbox' : 'result');
  const [tabInitialized, setTabInitialized] = useState(false);
  const [teamDialog, setTeamDialog] = useState(false);
  const [revision, setRevision] = useState(0);
  const [commentSelection, setCommentSelection] = useState<Record<number, string[]>>({});
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!session) setState('loading');
    api.session(id).then((value) => {
      if (cancelled) return;
      setSession(value);
      setState('ready');
      setError(null);
    }).catch((readError) => {
      if (cancelled) return;
      setSession(null);
      setState('failed');
      setError(readError instanceof Error ? readError.message : '请求失败');
    });
    return () => { cancelled = true; };
  }, [id, revision]);

  const readOnly = session?.p1Features?.readOnlyPreview === true;
  const hasSession = session !== null;
  useEffect(() => {
    if (!hasSession || readOnly) return;
    const controller = new AbortController();
    openSessionStream(id, refresh, () => undefined, controller.signal);
    return () => controller.abort();
  }, [id, hasSession, readOnly, refresh]);

  // FR-9.1：有待审成果时默认打开“成果”页签。
  useEffect(() => {
    if (!session || tabInitialized) return;
    setTabInitialized(true);
    if (session.deliveries.some((delivery) => delivery.status === 'submitted' || delivery.status === 'rejected')) setTab('result');
  }, [session, tabInitialized]);

  const task = session?.task;
  const pendingGates = session?.session.gates.filter((gate) => gate.state === 'pending') ?? [];
  const pendingGate = pendingGates.find((gate) => session?.p1Features?.approvableGateIds?.includes(gate.id)) ?? pendingGates[0];
  // 只有工作项本身在待审时才显示待审停靠区；评审自动完成后交付记录可能仍是 submitted。
  const reviewDelivery = session?.task.state === 'review' && session.p1Features?.canDecideDelivery !== false
    ? session.deliveries.find((delivery) => delivery.status === 'submitted'
      && (!session.task.deliveryVersion || delivery.version === session.task.deliveryVersion)
      && (requestedDeliveryVersion === undefined || delivery.version === requestedDeliveryVersion)) : undefined;
  const hasDock = Boolean((task?.workKind === 'proposal' && task.state === 'waiting') || pendingGate || task?.waitReason === 'question'
    || (session?.p1Features && task?.waitReason === 'publish') || reviewDelivery || session?.failure || task?.failure || task?.state === 'review');

  if (state === 'loading' && !session) return <div className="v3-page"><div className="v3-skeleton" aria-busy="true"><span /><span /><span /></div></div>;
  if (state === 'failed') return <div className="v3-page"><div className="v3-error" role="alert">读取失败：{error} <Button kind="ghost" onClick={refresh}>重试</Button></div></div>;
  if (!session || !task) return <div className="v3-page"><div className="v3-empty">工作项不存在。</div></div>;
  const codeHostKind = projects?.find((project) => project.id === task.projectId)?.codeHostKind;
  const visibleTab = readOnly && tab === 'sandbox' ? 'result' : tab;

  return (
    <div className="v3-page v3-work">
      <WorkHeader session={session} readOnly={readOnly} onOpenTeam={() => setTeamDialog(true)} refresh={refresh} notify={notify} />
      <TeamMembersDialog open={teamDialog} session={session} onClose={() => setTeamDialog(false)} onSaved={() => { setTeamDialog(false); refresh(); }} notify={notify} />

      <PhaseProgress session={session} />
      {!!session.session.children?.length && (
        <Section title="子任务">
          <ul className="v3-rows">
            {session.session.children.map(child => (
              <li key={child.id} className="v3-row v3-gap">
                <div className="v3-stack v3-grow">
                  <a href={v3Link(`/w/${encodeURIComponent(child.id)}`)}>{child.publicNumber} · {child.goal}</a>
                  {child.state === 'queued' && child.queueReason && <span className="v3-tiny">{child.queueReason}</span>}
                </div>
                <Status tone={toneOf(child.state, child.waitReason)}>{userStateLabelOf(child.state, child.waitReason)}</Status>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <div className="v3-work-grid" data-testid="work-grid">
        <section className="v3-timeline" aria-label="过程记录">
          <Timeline session={session} codeHostKind={codeHostKind} />
          {!readOnly && hasDock && <Dock session={session} codeHostKind={codeHostKind} gate={pendingGate} reviewDelivery={reviewDelivery} commentIds={reviewDelivery ? commentSelection[reviewDelivery.version] : undefined} refresh={refresh} notify={notify} />}
          {!readOnly && <InputBox session={session} refresh={refresh} notify={notify} />}
        </section>

        <section className="v3-panel" aria-label="工作项面板">
          <Tabs tabs={[...(readOnly ? [] : [{ id: 'sandbox' as const, label: '沙箱实况' }]), { id: 'plan' as const, label: '计划' }, { id: 'result' as const, label: '成果' }]}
            value={visibleTab} onChange={setTab} testIdPrefix="work-tab" />
          <div className="v3-panel-body">
            {visibleTab === 'sandbox' && <SandboxPanel session={session} />}
            {visibleTab === 'plan' && <PlanPanel session={session} />}
            {visibleTab === 'result' && <Results session={session} codeHostKind={codeHostKind} requestedDeliveryVersion={requestedDeliveryVersion} reviewVersion={reviewDelivery?.version}
              commentSelection={commentSelection} onSelection={(version, ids) => setCommentSelection((previous) => ({ ...previous, [version]: ids }))} />}
          </div>
        </section>
      </div>
    </div>
  );
}
