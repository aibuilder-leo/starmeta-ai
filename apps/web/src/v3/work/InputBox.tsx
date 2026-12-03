import { useState } from 'react';
import { api } from '../api';
import type { V3Session } from '../types';
import { Button, InlineError, useAction } from '../ui';

export function InputBox({ session, refresh, notify }: { session: V3Session; refresh: () => void; notify: (message: string) => void }) {
  const [text, setText] = useState('');
  const { run, busy, error, clear } = useAction('发送失败');
  const submit = async () => {
    if (!text.trim() || busy) return;
    await run(async () => {
      await api.message(session.task.id, { expectedVersion: session.task.version, text: text.trim() });
      setText('');
      notify('已补充要求；下一个检查点生效');
      refresh();
    });
  };
  return (
    <div className="v3-input">
      <textarea value={text} rows={2} placeholder="补充要求或返工意见；⌘/Ctrl + Enter 发送" onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void submit(); } }} />
      <Button kind="primary" onClick={() => void submit()} disabled={!text.trim() || busy}>发送</Button>
      <InlineError message={error} onRetry={text.trim() && !busy ? submit : undefined} onDismiss={clear} />
    </div>
  );
}
