import type { Evidence, Delivery } from '../studio/types';
import { checkpointLabels, formatDateTime } from '../v2/common';
import type { KnowledgeView, SessionView } from '../v2/types';
import { eventKind, eventText, planPhaseText, statusOf, testLabels } from './status';

const activityLabels: Record<string, string> = {
  'timeline.step': '进展', 'run.opened': '开始', 'session.queued': '排队', 'session.dispatched': '派发',
  'session.assigned': '分配', 'task.updated': '状态', 'request.opened': '待处理', 'attempt.lost': '中断',
  'runner.lost': '中断', 'runner.connection_lost': '中断', 'plan.drafted': '计划', 'verify.started': '验证',
  'children.created': '子会话', 'children.updated': '子会话', 'children.integrated': '子会话',
};
const reasonLabels: Record<string, string> = {
  single_process_command_required: '只支持单进程命令，没有测试结论',
  sandbox_policy_denied: '隔离策略拒绝执行，没有测试结论',
};

export function reasonLabel(reason?: string): string {
  if (!reason) return '';
  return reasonLabels[reason] ?? reason;
}

/**
 * Per-step progress is only derived when the session is finished (done/review).
 * `checkpoint.stageIndex` counts internal nodes (prepare=1, execute=2), not the
 * plan stage index, so a running session shows "not started" rather than a guess.
 */
export function planStepStates(view: SessionView): Array<'done' | 'doing' | 'wait' | 'fail' | 'todo'> {
  const stages = view.plan?.stages ?? [];
  if (['done', 'review'].includes(view.task.state)) return stages.map(() => 'done');
  return stages.map(() => 'todo');
}

const knowledgeReasons: Record<string, string> = {
  timeout: '检索超时', unauthorized: '知识库未授权', not_found: '知识库不存在',
  invalid_response: '知识库响应无效', upstream: '知识库服务不可用', not_configured: '服务端未配置知识库连接',
};

/** Show what the session actually retrieved; never call a retrieved document verified evidence. */
export function KnowledgeReferences({ knowledge }: { knowledge?: KnowledgeView | null }) {
  if (!knowledge) return null;
  if (knowledge.status !== 'ready') {
    const text = knowledge.status === 'not_configured' ? '未绑定知识库'
      : knowledge.status === 'disabled' ? '知识库已停用'
        : knowledge.status === 'empty' ? '知识库本次没有命中'
          : knowledgeReasons[knowledge.reason ?? 'upstream'] ?? '知识库不可用';
    return <div className="lt-kn-empty" role="status">本次未使用知识库 · {text}</div>;
  }
  return <details className="lt-kn">
    <summary>已参考 {knowledge.hits.length} 段知识</summary>
    <p className="lt-hint">内容来自外部知识库，仅作参考；不是代码证据，也不代表验收通过。</p>
    <ul className="lt-kn-list">{knowledge.hits.map((hit) => <li key={`${hit.documentId}:${hit.chunkId}`}>
      <div className="lt-kn-src"><strong>{hit.title}</strong>
        <span className="lt-hint">{hit.sourceUri ?? hit.documentId}{hit.locator ? ` · ${hit.locator}` : ''}</span>
      </div>
      <div className="lt-kn-text">{hit.text}</div>
    </li>)}</ul>
  </details>;
}

export function StepList({ view }: { view: SessionView }) {
  const stages = view.plan?.stages ?? [];
  const states = planStepStates(view);
  return <ul className="lt-steps">{stages.map((stage, index) => <li key={index} className={states[index] === 'todo' ? 'todo' : ''}>
    <span className={`lt-ck ${states[index]}`} />
    <span className="lt-grow">{stage.name}{stage.detail && <span className="lt-hint" style={{ display: 'block' }}>{stage.detail}</span>}</span>
  </li>)}</ul>;
}

function VerifyCard({ evidence }: { evidence: Evidence }) {
  const unverified = evidence.checks.filter((check) => check.result === 'unverified');
  return <div className="lt-inl">
    <div className="lt-tt">验证 · 平台在 <code>{evidence.commitSha.slice(0, 7)}</code> 上实际运行</div>
    {evidence.tests.map((test, index) => <div className="lt-vr" key={`test-${index}`}>
      <span className={`lt-dot ${test.status === 'pass' ? 'ok' : test.status === 'fail' ? 'err' : 'warn'}`} />
      <span className="lt-c lt-grow lt-ell">{test.cmd}</span>
      <span>{test.status ? testLabels[test.status] ?? test.status : '状态未记录'}</span>
      {test.reason && <span className="lt-chip">{reasonLabel(test.reason)}</span>}
    </div>)}
    {unverified.map((check, index) => <div className="lt-vr" key={`check-${index}`}>
      <span className="lt-dot warn" /><span className="lt-grow">未验证：{check.text}</span>
      {check.basis && <span className="lt-chip">{check.basis}</span>}
    </div>)}
  </div>;
}

/** Avatar initial: first character of the employee name, or "全" when the name is missing (F6). */
export function avatarText(name?: string): string {
  const trimmed = (name ?? '').trim();
  return trimmed ? Array.from(trimmed)[0]! : '全';
}

type Block =
  | { kind: 'user'; key: string; text: string; pending?: boolean }
  | { kind: 'agent'; key: string; text: string }
  | { kind: 'activity'; key: string; lines: Array<{ label: string; text: string }> }
  | { kind: 'checkpoint'; key: string; label: string; at: string; count: number }
  | { kind: 'plan'; key: string }
  | { kind: 'verify'; key: string; evidence: Evidence }
  | { kind: 'delivery'; key: string; delivery: Delivery };

function deliveryText(view: SessionView, delivery: Delivery): string {
  if (delivery.kind === 'report') return `已交付报告 v${delivery.version}。`;
  const evidence = delivery.evidence ?? null;
  const files = delivery.codingArtifacts?.totals?.files ?? delivery.codingArtifacts?.files.length ?? 0;
  const passed = evidence?.tests.filter((test) => test.status === 'pass').length ?? 0;
  const unverified = evidence?.checks.filter((check) => check.result === 'unverified').length ?? 0;
  return `已交付 v${delivery.version}：${files} 个文件，${passed} 项验证通过，${unverified} 项未验证。`;
}

export function Flow({ view, openPanel }: { view: SessionView; openPanel: (tab: 'plan' | 'changes', version?: number) => void }) {
  const avatar = avatarText(view.task.employeeName);
  const deliveries = [...(view.deliveries ?? [])].sort((a, b) => a.version - b.version);
  const deliveryOf = (version?: number) => version === undefined ? undefined : deliveries.find((delivery) => delivery.version === version);
  const currentEvidence = (view.deliveries?.find((delivery) => delivery.version === view.task.deliveryVersion)?.evidence ?? view.evidence) ?? null;
  const entries = [
    ...view.timeline.map((event) => ({ kind: 'event' as const, at: event.at, event })),
    ...view.session.checkpoints.map((checkpoint) => ({ kind: 'checkpoint' as const, at: checkpoint.createdAt, checkpoint })),
    ...(view.notes ?? []).filter((note) => note.kind === 'note' || note.kind === 'pending_scope')
      .map((note) => ({ kind: 'note' as const, at: note.createdAt ?? '', note })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const blocks: Block[] = [{ kind: 'user', key: 'goal', text: view.task.goal }];
  let planInserted = false;
  let verifyInserted = false;
  let activity: Extract<Block, { kind: 'activity' }> | null = null;
  const flush = () => { if (activity) { blocks.push(activity); activity = null; } };
  const placedDeliveries = new Set<number>();
  // F4: each version's verification card uses that version's own evidence, followed by its
  // delivery message and the rework comment that rejected it; never backfill with current evidence.
  const pushDelivery = (delivery: Delivery) => {
    if (placedDeliveries.has(delivery.version)) return;
    placedDeliveries.add(delivery.version);
    blocks.push({ kind: 'delivery', key: `delivery-${delivery.version}`, delivery });
    if (delivery.reworkComment) blocks.push({ kind: 'user', key: `rework-${delivery.version}`, text: delivery.reworkComment });
  };
  // Y1-5: a version's delivery message closes its publication. The platform records the publication
  // events (公示 / 发布确认 / MR) and the gate that released them before the delivery artifact exists,
  // so the message is deferred past them and lands before the next rework comment. A checkpoint does
  // not end the publication window (it may be written between the gate and the publish attempt).
  const publicationEvents = new Set([
    'gate.opened', 'gate.decided', 'gate.published', 'publish.confirmed', 'publish.unknown',
    'publish.conflict', 'publish.auto_reconcile_exhausted', 'mr.updated',
  ]);
  let pendingDelivery: Delivery | null = null;
  const flushDelivery = () => {
    if (!pendingDelivery) return;
    pushDelivery(pendingDelivery);
    pendingDelivery = null;
  };
  for (const entry of entries) {
    if (entry.kind === 'note') {
      flushDelivery();
      flush();
      blocks.push({ kind: 'user', key: `note-${entry.note.id}`, text: entry.note.text, pending: entry.note.kind === 'pending_scope' });
      continue;
    }
    if (entry.kind === 'checkpoint') {
      flush();
      const label = checkpointLabels[entry.checkpoint.kind] ?? entry.checkpoint.kind;
      const previous = blocks.at(-1);
      // Merge consecutive checkpoints with the same label into one entry with a count.
      if (previous?.kind === 'checkpoint' && previous.label === label) {
        previous.count += 1;
        previous.at = entry.checkpoint.createdAt;
      } else {
        blocks.push({ kind: 'checkpoint', key: `cp-${entry.checkpoint.seq}`, label, at: entry.checkpoint.createdAt, count: 1 });
      }
      continue;
    }
    const { type, summary } = entry.event;
    if (type === 'verify.finished') {
      flushDelivery();
      flush();
      const delivery = deliveryOf(entry.event.deliveryVersion);
      const evidence = delivery?.evidence ?? null;
      if (delivery && evidence) {
        blocks.push({ kind: 'verify', key: `verify-${entry.event.eventId}`, evidence });
        verifyInserted = true;
        pendingDelivery = delivery;
      } else if (delivery) {
        pendingDelivery = delivery;
      }
      continue;
    }
    const kind = eventKind(type);
    if (kind === 'hidden') continue;
    if (kind === 'activity') {
      flushDelivery();
      if (!activity) activity = { kind: 'activity', key: `act-${entry.event.eventId}`, lines: [] };
      activity.lines.push({ label: activityLabels[type] ?? type.split('.')[0] ?? '', text: eventText(type, summary) });
      continue;
    }
    if (!publicationEvents.has(type)) flushDelivery();
    flush();
    blocks.push({ kind: 'agent', key: `event-${entry.event.eventId}`, text: eventText(type, summary) });
    if (type === 'plan.published' && view.plan && !planInserted) {
      blocks.push({ kind: 'plan', key: 'plan' });
      planInserted = true;
    }
  }
  flushDelivery();
  flush();
  if (view.plan && !planInserted) blocks.push({ kind: 'plan', key: 'plan' });
  if (currentEvidence && !verifyInserted) blocks.push({ kind: 'verify', key: 'verify', evidence: currentEvidence });
  for (const delivery of deliveries) pushDelivery(delivery);
  const last = blocks.at(-1);
  return <div className="lt-stream-in">
    {!!view.session.children?.length && <p className="lt-hint">此会话包含并行子任务，当前界面不展示。</p>}
    {blocks.map((block) => {
      if (block.kind === 'user') return <div className="lt-blk lt-u" key={block.key}><div>{block.text}{block.pending && <div className="lt-hint">范围调整尚未纳入执行</div>}</div></div>;
      if (block.kind === 'agent') return <div className="lt-blk" key={block.key}>
        <div className="lt-by"><span className="lt-eav" aria-hidden="true">{avatar}</span>{view.task.employeeName ?? '全栈研发'}</div>
        <div className="lt-a">{block.text}</div>
      </div>;
      if (block.kind === 'activity') {
        const live = last === block && statusOf(view.task.state, view.task.waitReason).status === 'running';
        return <div className="lt-blk" key={block.key}><details className="lt-act">
          <summary className={live ? 'lt-live' : ''}>已执行 {block.lines.length} 步</summary>
          <div className="lt-act-b">{block.lines.map((line, index) => <div key={index}><span className="lt-k">{line.label}</span>{line.text}</div>)}</div>
        </details></div>;
      }
      if (block.kind === 'checkpoint') return <div className="lt-cp" key={block.key}>检查点 · {block.label}{block.count > 1 ? `（${block.count} 次）` : ''} · {formatDateTime(block.at)}</div>;
      if (block.kind === 'plan') return <div className="lt-blk" key={block.key}><div className="lt-inl">
        <div className="lt-tt">计划 · 已公示，不需要确认{planPhaseText(view.plan?.progress) && <span className="lt-chip">{planPhaseText(view.plan?.progress)}</span>}</div><StepList view={view} />
        <KnowledgeReferences knowledge={view.session.knowledge} />
      </div></div>;
      if (block.kind === 'verify') return <div className="lt-blk" key={block.key}><VerifyCard evidence={block.evidence} /></div>;
      return <div className="lt-blk" key={block.key}>
        <div className="lt-by"><span className="lt-eav" aria-hidden="true">{avatar}</span>{view.task.employeeName ?? '全栈研发'}</div>
        <div className="lt-a">{deliveryText(view, block.delivery)}</div>
        <div style={{ marginTop: 6 }}><button className="lt-btn" onClick={() => openPanel('changes', block.delivery.version)}>
          {block.delivery.kind === 'report' ? '看报告' : '看变更'}
        </button></div>
      </div>;
    })}
  </div>;
}
