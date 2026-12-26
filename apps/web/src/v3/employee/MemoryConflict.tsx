import { useRef, useState } from 'react';
import { GrowthDecisionReceipt, type GrowthConflict, type GrowthMemoryDecision } from '@starmeta-ai/contracts/rd/browser';
import { post, RdApiError } from '../http';
import { decisionMessage } from './growth-history';
import './growth-learning.css';

interface Props {
  projectId: string;
  memoryId: string;
  version: number;
  conflict: GrowthConflict;
  onChanged: () => void;
  notify?: ((message: string) => void) | undefined;
  disabled?: boolean | undefined;
}

export function MemoryConflict({ projectId, memoryId, version, conflict, onChanged, notify, disabled }: Props) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function choose(choice: 'replace' | 'keep') {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true);
    setError('');
    const body: GrowthMemoryDecision = { projectId, expectedVersion: version, action: 'resolve_conflict', choice,
      previousMemoryId: conflict.id, previousVersion: conflict.version };
    try {
      const result = GrowthDecisionReceipt.parse(await post('/api/memories/' + encodeURIComponent(memoryId) + '/growth/decision', body));
      const message = choice === 'keep' ? '已保留原来的经验' : decisionMessage('已采用新经验', result.agentkit);
      notify?.(result.replaced?.agentkit ? message + '。' + decisionMessage('旧经验已失效', result.replaced.agentkit) : message);
      onChanged();
    } catch (problem) {
      const stale = problem instanceof RdApiError && [401, 403, 404, 409].includes(problem.status);
      const message = stale ? '权限或经验已变化，请重新核对。' : '处理结果尚未确认，请重试。';
      setError(message);
      if (stale) { notify?.(message); onChanged(); }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <section className="need growth-conflict" aria-label="记忆冲突">
    <strong>记忆冲突，需要你确认</strong>
    <p>原来：{conflict.text}</p>
    <p>新建议：{conflict.candidateText}</p>
    <p className="gl-muted">{conflict.canReplace
      ? '采用新建议后，旧经验及依赖它的专属技能将退出新任务。'
      : '两条经验的适用范围不同。可保留原有经验，也可先核对其适用范围。'}</p>
    <div className="gl-actions">
      {conflict.canReplace && <button type="button" className="gl-primary" disabled={busy || disabled} onClick={() => void choose('replace')}>用新的</button>}
      <button type="button" disabled={busy || disabled} onClick={() => void choose('keep')}>保留原来的</button>
    </div>
    {error && <p role="alert">{error}</p>}
  </section>;
}
