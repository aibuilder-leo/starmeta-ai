import { useState } from 'react';
import { api } from '../api';
import type { V3Session } from '../types';
import { Button } from '../ui';

export function InputBox({ session, refresh, notify }: { session: V3Session; refresh: () => void; notify: (message: string) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      await api.message(session.task.id, { expectedVersion: session.task.version, text: text.trim() });
      setText('');
      notify('已补充要求；下一个检查点生效');
      refresh();
    } catch (error) { notify(error instanceof Error ? error.message : '发送失败'); }
    finally { setBusy(false); }
  };
  return (
    <div className="v3-input">
      <textarea value={text} rows={2} placeholder="补充要求或返工意见；⌘/Ctrl + Enter 发送" onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void submit(); } }} />
      <Button kind="primary" onClick={() => void submit()} disabled={!text.trim() || busy}>发送</Button>
    </div>
  );
}
