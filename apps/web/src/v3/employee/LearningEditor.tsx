import { useState } from 'react';
import { GrowthLearningDraft, type GrowthLearningCase } from '@starmeta-ai/contracts/rd/browser';

interface Props {
  draft: GrowthLearningDraft;
  busy: boolean;
  save: (draft: GrowthLearningDraft) => void;
  cancel: () => void;
}

const lines = (text: string) => text.split(/\r?\n/).map(value => value.trim()).filter(Boolean);

export function LearningEditor({ draft, busy, save, cancel }: Props) {
  const [method, setMethod] = useState(() => ({
    trigger: draft.method.trigger, exclude: draft.method.exclude, stopWhen: draft.method.stopWhen,
    steps: draft.method.steps.join('\n'), checks: draft.method.checks.join('\n'),
  }));
  const [cases, setCases] = useState(draft.cases);
  const [error, setError] = useState('');
  function change(index: number, patch: Partial<GrowthLearningCase>) {
    setCases(previous => previous.map((entry, i) => i === index ? { ...entry, ...patch } : entry));
  }
  function submit() {
    const checked = GrowthLearningDraft.safeParse({ method: { ...method, steps: lines(method.steps), checks: lines(method.checks) }, cases });
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const message = issue?.code === 'custom' ? issue.message : issue?.path[0] === 'cases'
        ? '请填写每道练习的任务和预期结果，每项最多 300 字。'
        : '请填全工作方法。步骤和检查项各写 1 至 6 行，每行最多 200 字。';
      setError(message);
      return;
    }
    setError('');
    save(checked.data);
  }
  return <form className="gl-editor" aria-label="编辑工作方法与练习" onSubmit={event => { event.preventDefault(); if (!busy) submit(); }}>
    <p className="gl-muted">每次只改一个做法。保存后回到草稿，需要重新确认。</p>
    {([['trigger', '适用条件'], ['exclude', '排除条件'], ['stopWhen', '停止条件'], ['steps', '操作步骤'], ['checks', '检查项']] as const).map(([key, title]) => {
      const multiple = key === 'steps' || key === 'checks';
      return <label key={key}>{title}{multiple && <small>每行一项，最多 6 项</small>}
        <textarea aria-label={title} disabled={busy} value={method[key]} rows={multiple ? 4 : 2} maxLength={multiple ? 1210 : 300}
          onChange={event => setMethod({ ...method, [key]: event.target.value })} />
      </label>;
    })}
    <p className="gl-muted">保留至少一道适用题和一道排除题。练习只保存任务和判定标准，不会启动执行。</p>
    {cases.map((entry, index) => <fieldset key={index} disabled={busy}>
      <legend>练习 {index + 1}</legend>
      <div className="gl-line">
        <select aria-label={'练习 ' + (index + 1) + ' 类型'} value={entry.kind}
          onChange={event => change(index, { kind: event.target.value as GrowthLearningCase['kind'] })}>
          <option value="positive">适用题</option>
          <option value="negative">排除题</option>
          <option value="regression">回归题</option>
        </select>
        <button type="button" disabled={cases.length <= 2} aria-label={'删除练习 ' + (index + 1)}
          onClick={() => setCases(cases.filter((_, i) => i !== index))}>删除</button>
      </div>
      <label>任务<textarea value={entry.goal} rows={2} maxLength={300} onChange={event => change(index, { goal: event.target.value })} /></label>
      <label>预期结果<textarea value={entry.expected} rows={2} maxLength={300} onChange={event => change(index, { expected: event.target.value })} /></label>
    </fieldset>)}
    <button type="button" disabled={busy || cases.length >= 8}
      onClick={() => setCases([...cases, { kind: 'positive', goal: '', expected: '' }])}>添加练习（{cases.length}/8）</button>
    {error && <p role="alert">{error}</p>}
    <div className="gl-actions">
      <button type="submit" className="gl-primary" disabled={busy}>保存草稿</button>
      <button type="button" onClick={cancel} disabled={busy}>取消</button>
    </div>
  </form>;
}
