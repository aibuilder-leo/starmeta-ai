import { useRef, useState } from 'react';
import { chatApi } from '../chat/transport';
import { shellLink } from './route';
import { cardApi } from './TaskCard';

export function ContinueDevelopment({ projectId, taskId, taskNumber, deliveryVersion, evidenceId }: {
  projectId: string; taskId: string; taskNumber: string; deliveryVersion: number; evidenceId: string;
}) {
  const [open, setOpen] = useState(false);
  const [goal, setGoal] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const chatId = useRef<string | null>(null);

  async function draft() {
    if (!goal.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      chatId.current ??= (await chatApi.create(projectId)).id;
      await cardApi.continueFrom(chatId.current, goal.trim(), { taskId, deliveryVersion, evidenceId });
      location.hash = shellLink('/chat/' + encodeURIComponent(chatId.current));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '无法生成开发任务卡');
    } finally { setBusy(false); }
  }

  return <div className="brief-continuation">
    {open ? <form onSubmit={event => { event.preventDefault(); void draft(); }}>
      <p>开发基线 · {taskNumber} · v{deliveryVersion}</p>
      <label>下一步要开发什么
        <textarea rows={3} maxLength={4000} required value={goal} onChange={event => setGoal(event.target.value)} />
      </label>
      <div className="acts">
        <button className="btn ink" disabled={busy || !goal.trim()}>{busy ? '正在生成…' : '生成任务卡'}</button>
        <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>取消</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form> : <button type="button" className="btn" onClick={() => setOpen(true)}>基于此版本继续开发</button>}
  </div>;
}
