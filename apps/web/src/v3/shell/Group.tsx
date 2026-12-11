import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, openSessionStream } from '../api';
import type { V3Employee, V3Session } from '../types';
import { parsePatch } from '../work/diff';
import { shellApi, type TeamTimelineItem } from './api';
import { Av, EmpAv, meColor, Ring, Typing } from './parts';
import { Profile } from './Profile';

/**
 * 任务群：主区是群时间线（需求、补充、计划、闸门、交付、评审、交接），右侧是任务进度与下钻。
 * 群里的“批准 / 通过”直接调用现有闸门与交付决定接口，权限与两人规则不变。
 */

export function useGroup(id: string) {
  const [session, setSession] = useState<V3Session>();
  const [items, setItems] = useState<TeamTimelineItem[]>([]);
  const [error, setError] = useState<string>();
  const refresh = useCallback(() => {
    void api.session(id).then(setSession).catch((problem: unknown) => setError(problem instanceof Error ? problem.message : '读取失败'));
    void shellApi.teamTimeline(id).then((value) => setItems(value.items)).catch(() => undefined);
  }, [id]);
  useEffect(() => {
    refresh();
    const controller = new AbortController();
    openSessionStream(id, refresh, () => undefined, controller.signal);
    return () => controller.abort();
  }, [id, refresh]);
  return { session, items, error, refresh };
}

type Group = ReturnType<typeof useGroup>;

function employeeOf(employees: V3Employee[], id: string | undefined): V3Employee | undefined {
  return employees.find((employee) => employee.id === id);
}

export function GroupMain({ group, employees }: { group: Group; employees: V3Employee[] }) {
  const { session, items, refresh } = group;
  const input = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (thread.current) thread.current.scrollTop = thread.current.scrollHeight; }, [items.length, session?.task.state]);
  if (!session) return <section className="pane mainpane"><div className="thread"><div className="thread-inner"><div className="sys">{group.error ?? '正在读取任务群…'}</div></div></div></section>;
  const owner = employeeOf(employees, session.task.employeeId);
  const members = memberIds(session, employees);
  const gate = session.session.gates.find((item) => item.state === 'pending');
  const review = session.task.state === 'review' ? session.deliveries.find((item) => item.version === session.task.deliveryVersion) : undefined;
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); try { await fn(); refresh(); } finally { setBusy(false); } };
  const send = () => {
    const text = input.current?.value.trim();
    if (!text) return;
    void act(async () => { await api.message(session.task.id, { expectedVersion: session.task.version, text }); if (input.current) input.current.value = ''; });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
  };
  return (
    <section className="pane mainpane">
      <div className="main-head"><span className="grp">⚡</span><div className="title"><b>{session.task.title}</b>
        <div className="sub" style={{ fontSize: 12, color: 'var(--fg-3)' }}>{`任务启动时自动建群 · 成员共享任务上下文 · ${members.length + 1} 位成员`}</div></div>
        <div className="members"><Av name="我" color={meColor} />{members.map((id) => { const e = employeeOf(employees, id); return e ? <EmpAv key={id} employee={e} /> : null; })}</div></div>
      <div className="thread" ref={thread}><div className="thread-inner">
        {items.map((item) => <Item key={item.id} item={item} employees={employees} />)}
        {gate && owner && <div className="m"><EmpAv employee={owner} lg /><div className="body"><div className="who">{owner.name}<small>{owner.skillLabel ?? ''}</small></div>
          <div>{`${gate.summary.what}，需要你确认：`}</div>
          <div className="card attn"><h4>需要你确认</h4><div style={{ fontSize: 13 }}>{gate.summary.why}{gate.summary.scope.length ? ` · 范围：${gate.summary.scope.join('、')}` : ''}</div>
            <div className="acts"><button type="button" className="btn ink" disabled={busy} onClick={() => void act(() => api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision: 'approve' }))}>批准</button>
              <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision: 'reject' }))}>先别执行</button></div></div></div></div>}
        {review && owner && <div className="m"><EmpAv employee={owner} lg /><div className="body"><div className="who">{owner.name}<small>{owner.skillLabel ?? ''}</small></div>
          <div>{`成果 v${review.version} 已提交，等你审阅：`}</div>
          <div className="card blue"><h4>{session.mr ? `PR #${session.mr.iid}` : `成果 v${review.version}`} · {session.task.title}</h4>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>{changeSummary(session, review.version)}</div>
            <div className="acts"><button type="button" className="btn ink" onClick={() => window.dispatchEvent(new CustomEvent('sm-focus', { detail: { kind: 'diff' } }))}>看改动</button>
              <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept' }))}>通过</button>
              <button type="button" className="btn" onClick={() => { if (input.current) { input.current.value = owner ? `@${owner.name} ` : ''; input.current.focus(); } }}>要改…</button></div></div></div></div>}
      </div></div>
      <div className="composer-wrap"><div className="composer"><textarea ref={input} placeholder="在群里说话，@成员 可以点名…" rows={1} onKeyDown={onKeyDown} aria-label="在群里说话" />
        <div className="cbar"><span className="bind">{`⌂ ${session.task.projectName ?? ''} ▾`}</span><span className="grow" />
          <button type="button" className="icon mic" title="二期：语音对话与会议记录">🎙</button>
          <button type="button" className="send" title="发送（Enter）" disabled={busy} onClick={send}>↑</button></div></div></div>
    </section>
  );
}

function Item({ item, employees }: { item: TeamTimelineItem; employees: V3Employee[] }) {
  if (item.actor.kind === 'user') return <div className="m me"><div className="bubble">{item.text}</div></div>;
  if (item.actor.kind === 'platform') return <div className="sys">{item.text}</div>;
  const actor = item.actor;
  const employee = employeeOf(employees, actor.id) ?? { id: actor.id, name: actor.name, color: null };
  return <div className="m"><EmpAv employee={employee} lg /><div className="body"><div className="who">{employee.name}<small>{'skillLabel' in employee ? employee.skillLabel ?? '' : ''}</small></div><div>{item.text}</div></div></div>;
}

function changeSummary(session: V3Session, version: number): string {
  const delivery = session.deliveries.find((item) => item.version === version);
  const files = delivery?.codingArtifacts?.status === 'available' ? delivery.codingArtifacts.files : [];
  const add = files.reduce((n, file) => n + (file.additions ?? 0), 0), del = files.reduce((n, file) => n + (file.deletions ?? 0), 0);
  const tests = session.evidence?.tests ?? [];
  const passedTests = tests.filter((test) => test.exitCode === 0).length;
  return [files.length ? `${files.length} 个文件 +${add} −${del}` : null, tests.length ? `测试 ${passedTests}/${tests.length}` : null,
    session.evidence?.rangeCheck === 'pass' ? '改动都在方案范围内' : session.evidence?.rangeCheck ? '有计划外改动' : null].filter(Boolean).join(' · ');
}

function memberIds(session: V3Session, employees: V3Employee[]): string[] {
  const ids = new Set<string>();
  if (session.task.employeeId) ids.add(session.task.employeeId);
  const team = (session.session as unknown as { team?: { members?: Array<{ employeeId: string }> } }).team;
  for (const member of team?.members ?? []) ids.add(member.employeeId);
  return [...ids].filter((id) => employees.some((employee) => employee.id === id));
}

/* ===== 右侧：任务进度 ===== */

type StageKey = 'design' | 'plan' | 'dev' | 'check' | 'pr';
type StageState = 'pending' | 'run' | 'wait' | 'done';
const stageLabel: Record<StageKey, string> = { design: '方案', plan: '计划', dev: '开发', check: '检查', pr: 'PR' };

/** 把现有工作项状态映射到五段：理解中=方案，计划公示=计划，执行=开发，验证=检查，待审/完成=PR。 */
function stagesOf(session: V3Session): Record<StageKey, StageState> {
  const { state, waitReason } = session.task;
  const order: StageKey[] = ['design', 'plan', 'dev', 'check', 'pr'];
  const at: StageKey = state === 'understanding' || state === 'queued' ? 'design' : !session.plan ? 'design'
    : state === 'running' ? 'dev' : state === 'verifying' ? 'check' : state === 'review' || state === 'done' ? 'pr'
    : waitReason === 'gate' ? 'dev' : 'plan';
  const index = order.indexOf(at);
  const result = {} as Record<StageKey, StageState>;
  order.forEach((key, i) => {
    result[key] = state === 'done' ? 'done' : i < index ? 'done' : i > index ? 'pending'
      : state === 'waiting' || state === 'review' ? 'wait' : 'run';
  });
  if (session.plan && result.plan === 'pending') result.plan = 'done';
  return result;
}

type Focus = { kind: 'overview' } | { kind: 'lane'; id: string } | { kind: 'diff' } | { kind: 'person'; id: string } | { kind: 'ctx'; id: 'plan' | 'request' };

export function TaskRight({ group, employees, collapsed, onToggle }: { group: Group; employees: V3Employee[]; collapsed: boolean; onToggle: () => void }) {
  const { session, items, refresh } = group;
  const [focus, setFocus] = useState<Focus>({ kind: 'overview' });
  const [hist, setHist] = useState<Focus[]>([]);
  const [busy, setBusy] = useState(false);
  const go = (next: Focus) => { setHist((h) => [...h, focus].slice(-10)); setFocus(next); if (collapsed) onToggle(); };
  useEffect(() => {
    const onFocus = (event: Event) => go((event as CustomEvent<Focus>).detail);
    window.addEventListener('sm-focus', onFocus);
    return () => window.removeEventListener('sm-focus', onFocus);
  });
  if (!session) return <section className={collapsed ? 'pane collapsed' : 'pane'}><div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button></div><div className="ph"><h3>任务</h3></div></section>;
  const stages = stagesOf(session);
  const order: StageKey[] = ['design', 'plan', 'dev', 'check', 'pr'];
  const pct = session.task.state === 'done' ? 1 : order.filter((key) => stages[key] === 'done').length / order.length + (order.some((key) => stages[key] === 'run') ? .1 : 0);
  const owner = employeeOf(employees, session.task.employeeId);
  const members = memberIds(session, employees).map((id) => employeeOf(employees, id)!).filter(Boolean);
  const gate = session.session.gates.find((item) => item.state === 'pending');
  const review = session.task.state === 'review' ? session.deliveries.find((item) => item.version === session.task.deliveryVersion) : undefined;
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); try { await fn(); refresh(); } finally { setBusy(false); } };
  const working = ['understanding', 'running', 'verifying'].includes(session.task.state);
  const need = gate ? { title: gate.summary.what, desc: `${gate.summary.why}${gate.summary.scope.length ? ' · ' + gate.summary.scope.join('、') : ''}`,
    acts: <><button type="button" className="btn ink sm" disabled={busy} onClick={() => void act(() => api.decideGate(session.task.id, gate.id, { expectedVersion: session.task.version, decision: 'approve' }))}>批准</button>
      <button type="button" className="btn sm" onClick={() => go({ kind: 'lane', id: session.task.id })}>看上下文</button></> }
    : review ? { title: `${session.mr ? `PR #${session.mr.iid}` : `成果 v${review.version}`} 等你审阅`, desc: changeSummary(session, review.version),
      acts: <><button type="button" className="btn ink sm" onClick={() => go({ kind: 'diff' })}>看改动</button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept' }))}>通过</button></> }
    : session.task.waitReason === 'question' ? { title: '有问题等你回答', desc: session.questions[0]?.prompt ?? '', acts: null } : null;
  const children = session.session.children ?? [];
  const lanes = children.length ? children.map((child) => ({ id: child.id, label: child.childKey, title: child.goal, state: child.state, waitReason: child.waitReason }))
    : [{ id: session.task.id, label: owner?.name ?? '执行', title: session.task.title, state: session.task.state, waitReason: session.task.waitReason }];
  const latest = [...session.timeline].reverse().find((event) => event.type === 'agent.action' || event.type === 'timeline.step')?.summary ?? '';
  const live = lanes.filter((lane) => ['understanding', 'running', 'verifying', 'waiting', 'queued'].includes(lane.state));
  const done = lanes.filter((lane) => lane.state === 'done');
  const title = focus.kind === 'overview' ? <h3>任务</h3> : <><button type="button" className="back" onClick={() => { setFocus(hist.at(-1) ?? { kind: 'overview' }); setHist((h) => h.slice(0, -1)); }}>{`‹ ${hist.length && hist.at(-1)!.kind !== 'overview' ? '返回' : '任务'}`}</button><h3 style={{ textAlign: 'right' }}>{focusLabel(focus, employees, lanes)}</h3></>;
  return (
    <section className={collapsed ? 'pane collapsed' : 'pane'}>
      <div className="rail"><button type="button" className="icon" title="展开" onClick={onToggle}>◫</button>
        <div className="rail-ring"><Ring pct={pct} size={30} /></div>{need && <span className="rail-badge" title="有事等你">1</span>}
        <div className="rail-stack">{members.map((employee) => <span key={employee.id} className={working && employee.id === owner?.id ? 'pulse' : ''}><EmpAv employee={employee} /></span>)}</div></div>
      <div className="ph">{title}<button type="button" className="icon" title="收起" onClick={onToggle}>⟩</button></div>
      <div className="pb">
        {focus.kind === 'overview' && <>
          <div className="sum"><Ring pct={Math.min(1, pct)} /><div className="grow"><div className="sum-t">{session.task.title}</div>
            <div className="sum-s">{session.task.state === 'done' ? '全部完成' : need ? '等你拍板后继续' : working ? '进行中' : '等待中'}</div></div>
            <div className="stack">{working && owner && <span className="pulse"><EmpAv employee={owner} /></span>}</div></div>
          <div className="stepper">{order.map((key, i) => <span key={key} style={{ display: 'contents' }}>{i > 0 && <i className="sep" />}
            <button type="button" className={'step ' + stages[key]} title={stageLabel[key]} onClick={() => key === 'pr' ? go({ kind: 'diff' }) : key === 'plan' ? go({ kind: 'ctx', id: 'plan' }) : go({ kind: 'lane', id: lanes[0]!.id })}>{stages[key] === 'done' ? '✓' : ''}{stageLabel[key]}</button></span>)}</div>
          {need && <><div className="grp-t">需要你</div><div className="need"><div className="need-h">{owner && <EmpAv employee={owner} />}<b>{need.title}</b></div><div className="need-d">{need.desc}</div>{need.acts && <div className="acts" style={{ marginTop: 8 }}>{need.acts}</div>}</div></>}
          {live.length > 0 && <><div className="grp-t">正在进行 <span>{live.length}</span></div>{live.map((lane) => (
            <div key={lane.id} className={'live' + (lane.waitReason === 'gate' ? ' blocked' : '')} onClick={() => go({ kind: 'lane', id: lane.id })}>
              <div className="live-h">{owner && <EmpAv employee={owner} />}<b className="mono">{lane.label}</b><span className="grow muted">{lane.title}</span>{lane.waitReason === 'gate' ? <span className="chip warn">等你</span> : <Typing />}</div>
              <div className="live-now">{latest}</div></div>))}</>}
          {done.length > 0 && <details className="done-g" open={!live.length}><summary className="grp-t">已完成 <span>{done.length}</span></summary>{done.map((lane) => (
            <div key={lane.id} className="done-i" onClick={() => go({ kind: 'lane', id: lane.id })}>{owner ? <EmpAv employee={owner} /> : null}<span className="grow">{lane.title}</span><span className="go">›</span></div>))}</details>}
          <div className="grp-t" style={{ marginTop: 22 }}>团队</div>
          <div className="team">{members.map((employee) => <button key={employee.id} type="button" className="mem" onClick={() => go({ kind: 'person', id: employee.id })}>
            <span className={working && employee.id === owner?.id ? 'pulse' : ''}><EmpAv employee={employee} lg /></span><span className="mem-n">{employee.name}</span>
            <span className={'mem-s' + (working && employee.id === owner?.id ? ' on' : '')}>{working && employee.id === owner?.id ? '工作中' : '待命'}</span></button>)}</div>
          <div className="grp-t" style={{ marginTop: 16 }}>共享上下文 <span>{session.plan ? 2 : 1}</span></div>
          <div className="ctx-chips"><button type="button" className="cchip" onClick={() => go({ kind: 'ctx', id: 'request' })}>需求<small>{`${items.filter((item) => item.actor.kind === 'user').length} 条`}</small></button>
            {session.plan && <button type="button" className="cchip" onClick={() => go({ kind: 'ctx', id: 'plan' })}>计划<small>v{session.plan.version}</small></button>}</div>
          <div className="tip">群里的成员都能读到这些；每个人的记忆和知识是独立的，点头像查看。</div>
        </>}
        {focus.kind === 'lane' && <LaneDetail session={session} laneId={focus.id} />}
        {focus.kind === 'diff' && <DiffDetail session={session} onAccept={review ? () => void act(() => api.decideDelivery(session.task.id, review.version, { expectedVersion: session.task.version, decision: 'accept' })) : undefined} />}
        {focus.kind === 'person' && employeeOf(employees, focus.id) && <Profile employee={employeeOf(employees, focus.id)!} drill />}
        {focus.kind === 'ctx' && <div className="doc">{focus.id === 'plan' && session.plan ? <><b>{`计划 v${session.plan.version}`}</b><ul>{session.plan.stages.map((stage, i) => <li key={i}>{stage.name}{stage.detail ? `：${stage.detail}` : ''}</li>)}</ul>
          {session.plan.acceptance.length > 0 && <><b>验收</b><ul>{session.plan.acceptance.map((item, i) => <li key={i}>{item}</li>)}</ul></>}</>
          : <><b>需求</b><ul>{items.filter((item) => item.actor.kind === 'user').map((item) => <li key={item.id}>{item.text}</li>)}</ul></>}</div>}
      </div>
    </section>
  );
}

function focusLabel(focus: Focus, employees: V3Employee[], lanes: Array<{ id: string; label: string }>): string {
  if (focus.kind === 'lane') return `${lanes.find((lane) => lane.id === focus.id)?.label ?? ''} 实况`;
  if (focus.kind === 'diff') return '改动';
  if (focus.kind === 'person') return employeeOf(employees, focus.id)?.name ?? '';
  if (focus.kind === 'ctx') return focus.id === 'plan' ? '计划' : '需求';
  return '任务';
}

function LaneDetail({ session, laneId }: { session: V3Session; laneId: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const sandbox = session.session.sandboxes.find((item) => item.purpose === 'work') ?? session.session.sandboxes[0];
  useEffect(() => {
    if (!sandbox || laneId !== session.task.id) return;
    void api.sandboxOutput(session.task.id, sandbox.id, 0).then((value) => setLines((value as { chunks: Array<{ text: string }> }).chunks.flatMap((chunk) => chunk.text.split('\n')).filter(Boolean).slice(-200))).catch(() => undefined);
  }, [laneId, sandbox?.id, session.task.version]);
  const steps = session.timeline.filter((event) => event.type === 'agent.action' || event.type === 'timeline.step').slice(-12);
  return <>
    <div className="term">{(lines.length ? lines : steps.map((event) => event.summary)).map((line, i, all) => <div key={i} className="tl"><span className="tm">{i < all.length - 1 ? '✓' : '›'}</span>{line}</div>)}
      {['running', 'understanding', 'verifying'].includes(session.task.state) && <span className="caret" />}</div>
  </>;
}

function DiffDetail({ session, onAccept }: { session: V3Session; onAccept?: (() => void) | undefined }) {
  const [seen, setSeen] = useState<Record<string, boolean>>({});
  const delivery = session.deliveries.find((item) => item.version === session.task.deliveryVersion) ?? session.deliveries.at(-1);
  const artifacts = delivery?.codingArtifacts;
  if (!artifacts || artifacts.status !== 'available') return <div className="empty">提交成果后可以在这里逐行审阅。</div>;
  const patch = artifacts.patch.status === 'available' ? parsePatch(artifacts.patch.text) : [];
  const tests = session.evidence?.tests ?? [];
  const add = artifacts.files.reduce((n, file) => n + (file.additions ?? 0), 0), del = artifacts.files.reduce((n, file) => n + (file.deletions ?? 0), 0);
  return <>
    <div className="pr-sum">{tests.length > 0 && <span className={'chip ' + (tests.every((test) => test.exitCode === 0) ? 'ok' : 'warn')}>{tests.filter((test) => test.exitCode === 0).length}/{tests.length} 测试通过</span>}
      <span className="muted">{`${artifacts.files.length} 个文件 +${add} −${del}`}</span><span className="grow" /><span className="tiny">{`已看 ${Object.values(seen).filter(Boolean).length}/${patch.length}`}</span></div>
    <div className="files">{patch.map((file) => <span key={file.path} className={'fchip' + (seen[file.path] ? ' seen' : '')}>{seen[file.path] ? '✓ ' : ''}{file.path.split('/').pop()} <small>{`+${file.additions}${file.deletions ? ` −${file.deletions}` : ''}`}</small></span>)}</div>
    {patch.map((file) => (
      <details key={file.path} className="dfile" open={!seen[file.path]}>
        <summary className="fh"><span className="grow">{file.path}</span><small>{`+${file.additions}${file.deletions ? ` −${file.deletions}` : ''}`}</small>
          <label className="seen-t" onClick={(event) => event.stopPropagation()}><input type="checkbox" checked={!!seen[file.path]} onChange={(event) => setSeen((s) => ({ ...s, [file.path]: event.target.checked }))} /> 已看</label></summary>
        {file.rows.filter((row) => row.kind !== 'hunk').map((row, i) => (
          <div key={i} className={'dl' + (row.kind === 'add' ? ' add' : row.kind === 'del' ? ' del' : '')}>
            <span className="n">{row.newLine ?? row.oldLine ?? ''}</span><span>{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</span><span>{row.text}</span></div>))}
      </details>))}
    {onAccept && <div className="acts"><button type="button" className="btn ink sm" onClick={onAccept}>通过</button></div>}
  </>;
}
