import { useId } from 'react';
import { RemediationMinutes, REMEDIATION_MAX_MINUTES, type GrowthFeedbackItem } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session } from '../types';
import './growth-feedback.css';

export type FeedbackDraft = { minutes: string; values: GrowthFeedbackItem[] };
export type FeedbackFields = { remediationMinutes?: number; memoryFeedback?: GrowthFeedbackItem[] };
export const emptyFeedback = (): FeedbackDraft => ({ minutes: '', values: [] });

function enabled(session: V3Session | undefined) {
  return Boolean(session?.p1Features && !session.p1Features.readOnlyPreview && session.p1Features.canDecideDelivery !== false);
}

function visibleValues(session: V3Session | undefined, draft: FeedbackDraft) {
  const options = session?.p1Features?.growth ? session.session.memories ?? [] : [];
  const values = options.map(({ id, revision }) => draft.values.find(item => item.memoryId === id && item.revision === revision)
    ?? { memoryId: id, revision, outcome: 'unknown' as const });
  return { options, values };
}

/** Missing time is distinct from an explicit zero. Only send revisions still visible at submission. */
export function feedbackFor(session: V3Session | undefined, draft: FeedbackDraft): FeedbackFields | null {
  if (!enabled(session)) return {};
  const raw = draft.minutes.trim();
  const remediationMinutes = raw ? Number(raw) : undefined;
  if (raw && (!/^\d+$/.test(raw) || !RemediationMinutes.safeParse(remediationMinutes).success)) return null;
  const { values } = visibleValues(session, draft);
  return { ...(remediationMinutes === undefined ? {} : { remediationMinutes }), ...(values.length ? { memoryFeedback: values } : {}) };
}

export function GrowthFeedback({ session, draft, disabled, onChange }: {
  session: V3Session | undefined;
  draft: FeedbackDraft;
  disabled: boolean;
  onChange: (draft: FeedbackDraft) => void;
}) {
  const hint = useId();
  if (!enabled(session)) return null;
  const { options, values } = visibleValues(session, draft);
  const invalid = feedbackFor(session, draft) === null;
  return <>
    <label className="remediation-time">
      <span>本次人工补救（分钟，可选）</span>
      <input type="text" inputMode="numeric" value={draft.minutes} disabled={disabled}
        aria-invalid={invalid} aria-describedby={invalid ? hint : undefined} placeholder="未记录"
        onChange={event => onChange({ ...draft, minutes: event.currentTarget.value })} />
    </label>
    {invalid && <div id={hint} role="alert" className="v3-tiny">请输入 0 至 {REMEDIATION_MAX_MINUTES} 的整数，未知请留空。</div>}
    {values.length > 0 && <fieldset className="growth-feedback" disabled={disabled}>
      <legend>退回原因与本次选入的经验有关吗？</legend>
      <div className="growth-feedback-items">
        {values.map((item, index) => <label key={item.memoryId + ':' + item.revision}>
          <span>{options[index]?.text}（修订 {item.revision}）</span>
          <select value={item.outcome} onChange={event => {
            const outcome = event.currentTarget.value as GrowthFeedbackItem['outcome'];
            onChange({ ...draft, values: values.map(other => other === item ? { ...item, outcome } : other) });
          }}>
            <option value="unknown">未判定</option>
            <option value="same_cause">确认同因</option>
            <option value="unrelated">明确无关</option>
          </select>
        </label>)}
      </div>
    </fieldset>}
  </>;
}
