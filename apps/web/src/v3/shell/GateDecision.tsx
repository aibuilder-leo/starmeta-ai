import { useRef, useState } from 'react';
import { oidcMode } from '../../rd-transport';
import { attentionReasonText, gateRuleLabel } from '../copy';
import type { GateView, V3Session } from '../types';
import { WorkspaceIcon } from './WorkspaceIcon';
import './gate-decision.css';

export function canApproveGate(session: V3Session, gate: GateView) {
  if (session.handling?.actionableByMe === false || session.p1Features?.readOnlyPreview) return false;
  return session.p1Features ? session.p1Features.approvableGateIds?.includes(gate.id) === true : !oidcMode;
}

export function pendingGate(session: V3Session) {
  if (session.task.state !== 'waiting' || session.task.waitReason !== 'gate') return;
  const pending = session.session.gates.filter(gate => gate.state === 'pending');
  return pending.find(gate => canApproveGate(session, gate)) ?? pending[0];
}

export function focusGate(thread: HTMLElement | null) {
  const panel = thread?.querySelector<HTMLElement>('.gate-decision');
  if (!panel) return;
  // Closing the narrow-screen sheet restores its trigger's focus first.
  requestAnimationFrame(() => {
    if (!panel.isConnected) return;
    panel.focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'start' });
  });
}

function reason({ summary, ruleId }: GateView) {
  if (summary.why && !['匹配规则', 'matched rule'].includes(summary.why)) return summary.why;
  const ids = summary.ruleIds.length ? summary.ruleIds : [ruleId];
  const rules = ids.map(id => gateRuleLabel[id] ?? id).join('、') || summary.what;
  return '命中项目的「' + rules + '」规则，需要人工确认。';
}

export function gateScope({ action, summary }: GateView) {
  if (action?.kind === 'budget') return [{ wall_ms: '执行时长', model_cost: '模型费用', retries: '重试次数' }[action.dimension]];
  if (summary.scope.length) return summary.scope;
  switch (action?.kind) {
    case 'network': return [action.host];
    case 'dependency': return action.changes.map(({ name, from, to }) =>
      from && to ? name + ' ' + from + ' → ' + to : name + (from || to ? '@' + (from || to) : ''));
    case 'cloud_run': return [action.projectId];
    case 'trigger_enable': return [action.triggerId + ' · v' + action.triggerVersion];
    default: return [];
  }
}

function impactOf({ action, summary }: GateView) {
  const extend = summary.ruleIds.includes('out_of_scope') ? '将上述路径加入当前计划的允许范围。' : '';
  switch (action?.kind) {
    case 'budget': {
      if (action.dimension === 'retries') return '当前不支持追加重试次数。';
      const limit = action.limit + (action.dimension === 'wall_ms' ? ' 毫秒' : ' 毫');
      return '预算校验通过后，上限调整为 ' + limit + '。';
    }
    case 'release': return '允许为提交 ' + action.sha + ' 触发非生产发布。';
    case 'delete_paths': return extend + '允许删除所列路径的内容，涉及 ' + action.deletedLines + ' 行。';
    case 'write_paths': return extend + '允许在上述范围写入文件。';
    case 'dependency': return '允许变更上述 ' + action.manager + ' 依赖。';
    case 'network': return '允许访问上述主机。';
    case 'push': return '允许推送该任务分支。';
    default: return '允许执行本次申请的操作。';
  }
}

type Decide = (decision: 'approve' | 'reject', note?: string) => void;

function GateActions({ busy, decide }: { busy: boolean; decide: Decide }) {
  const [note, setNote] = useState<string>();
  const reject = useRef<HTMLButtonElement>(null);
  const cancel = () => {
    setNote(undefined);
    requestAnimationFrame(() => reject.current?.focus());
  };
  if (note === undefined) return <div className="gate-buttons">
    <button type="button" className="btn" ref={reject} disabled={busy} onClick={() => setNote('')}>拒绝并说明…</button>
    <button type="button" className="btn gate-accept" disabled={busy} onClick={() => decide('approve')}>批准本次变更</button>
  </div>;
  return <div className="gate-rejection" onFocus={event => event.currentTarget.scrollIntoView({ block: 'nearest' })}>
    <label>拒绝理由
      <textarea autoFocus placeholder="说明需要调整的内容" maxLength={2000} rows={3} value={note} disabled={busy}
        onChange={event => setNote(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) cancel(); }} />
    </label>
    <div className="gate-buttons">
      <button type="button" className="btn" disabled={busy} onClick={cancel}>取消</button>
      <button type="button" className="btn gate-reject" disabled={busy || !note.trim()} onClick={() => decide('reject', note.trim())}>确认拒绝</button>
    </div>
  </div>;
}

export function GateDecision({ gate, session, busy, submitted, decide }: {
  gate: GateView; session: V3Session; busy: boolean; submitted: boolean; decide: Decide;
}) {
  const canApprove = canApproveGate(session, gate);
  const scope = gateScope(gate);
  const whyWaiting = session.p1Features?.readOnlyPreview ? '只读预览，无法处理审批。'
    : session.handling?.reason ? attentionReasonText[session.handling.reason] : '等待同项目审批人处理。';
  return <section className="gate-decision" aria-label="操作审批" tabIndex={-1}>
    <div className="gate-heading">
      <WorkspaceIcon name="shield" size={21}/>
      <h2>是否允许{gate.summary.what}？</h2>
      <span>{submitted ? '已提交' : canApprove ? '等你审批' : '等待审批'}</span>
    </div>
    <dl>
      {session.plan && !session.session.taskCard?.buildTaskId && <>
        <dt>当前计划</dt>
        <dd><button type="button" className="gate-plan" onClick={() =>
          window.dispatchEvent(new CustomEvent('sm-focus', { detail: { kind: 'ctx', id: 'plan' } }))}>
          查看计划 v{session.plan.version}<WorkspaceIcon name="chevron" size={14}/>
        </button></dd>
      </>}
      <dt>影响范围</dt>
      <dd className="gate-scope">{scope.length ? scope.map((entry, index) =>
        <code key={index}>{['write_paths', 'delete_paths'].includes(gate.action?.kind) && <WorkspaceIcon name="note" size={16}/>}<bdi>{entry}</bdi></code>) : '未提供范围'}</dd>
      <dt>审批原因</dt><dd>{reason(gate)}</dd>
      <dt>批准后</dt><dd>{impactOf(gate)}</dd>
    </dl>
    <div className="gate-footer">
      {!submitted && <span>{gate.summary.consequence || '未批准前不会执行该操作'}</span>}
      {submitted ? <span>正在更新任务…</span> : canApprove
        ? <GateActions key={session.task.version} busy={busy} decide={decide} />
        : <strong>{whyWaiting}</strong>}
    </div>
  </section>;
}
