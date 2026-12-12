import { useId, useRef, useState } from 'react';
import {
  TASK_CARD_CRITERION_LENGTH, TASK_CARD_MAX_CRITERIA, TaskCardAcceptance, type TaskCard,
} from '@starmeta-ai/contracts/rd/browser';
import './card-acceptance.css';

type EditProps = {
  initial: TaskCard;
  stale: boolean;
  busy: boolean;
  onCancel: () => void;
  onSave: (criteria: string[], diffOnly?: boolean) => void;
};

export function CardAcceptance({ initial, stale, busy, onCancel, onSave }: EditProps) {
  const labelId = useId();
  const [rows, setRows] = useState(() => (initial.acceptance.length ? initial.acceptance : ['']).map((text, id) => ({ id, text })));
  const nextId = useRef(rows.length);
  const [diffOnly, setDiffOnly] = useState(Boolean(initial.diffOnly));
  const form = useRef<HTMLFormElement>(null);
  const focus = (index: number) => requestAnimationFrame(() => form.current?.querySelectorAll('textarea')[index]?.focus());
  const parsed = TaskCardAcceptance.safeParse(rows.map(r => r.text));
  const valid = parsed.success && rows.every(r => r.text.length <= TASK_CARD_CRITERION_LENGTH);
  const code = initial.workType !== 'analysis';
  return <form className="card-criteria" aria-labelledby={labelId} ref={form} onSubmit={event => {
    event.preventDefault();
    if (!busy && !stale && valid && parsed.success) onSave(parsed.data, code ? diffOnly : undefined);
  }}>
    <div className="criteria-heading"><strong id={labelId}>验收条件</strong><span>逐条核对，最多 {TASK_CARD_MAX_CRITERIA} 条</span></div>
    {rows.map(({ id, text }, i) => {
      const empty = !text.trim();
      const over = text.length > TASK_CARD_CRITERION_LENGTH;
      const hint = labelId + '-hint-' + id;
      return <div className="criterion" key={id}>
        <span className="criterion-index" aria-hidden="true">{i + 1}</span>
        <textarea rows={2} value={text} autoFocus={i === 0} aria-label={'验收条件 ' + (i + 1)} aria-describedby={hint}
          aria-invalid={over || empty} disabled={busy} placeholder="写明验证方法和预期结果" onChange={event => {
            const value = event.target.value;
            setRows(rows.map(r => r.id === id ? { id, text: value } : r));
          }} />
        <div className="criterion-tools">
          <span id={hint} className={over ? 'too-long' : ''}>{empty ? '请填写验收条件' : (over ? '已超出 ' : '') + text.length + ' / ' + TASK_CARD_CRITERION_LENGTH}</span>
          {rows.length > 1 && <button type="button" disabled={busy} aria-label={'删除验收条件 ' + (i + 1)} onClick={() => {
            setRows(rows.filter(r => r.id !== id)); focus(Math.min(i, rows.length - 2));
          }}>删除</button>}
        </div>
      </div>;
    })}
    <button className="btn sm" type="button" disabled={busy || rows.length >= TASK_CARD_MAX_CRITERIA} onClick={() => {
      setRows([...rows, { id: nextId.current++, text: '' }]); focus(rows.length);
    }}>＋ 添加条件</button>
    {code && <label className="diff-only">
      <input type="checkbox" checked={diffOnly} disabled={busy} onChange={event => setDiffOnly(event.target.checked)} />
      <span><strong>仅交付代码差异</strong><small>不推送分支，不创建合并请求。启动后无法放宽。</small></span>
    </label>}
    {stale && <div role="alert">任务卡已更新。请复制要保留的内容，取消后重新核对。</div>}
    <div className="acts"><button type="submit" className="btn ink" disabled={busy || stale || !valid}>{busy ? '保存中…' : '保存验收'}</button>
      <button type="button" className="btn" disabled={busy} onClick={onCancel}>取消</button></div>
  </form>;
}
