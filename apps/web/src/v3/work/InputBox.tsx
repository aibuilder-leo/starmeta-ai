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
      const receipt = await api.message(session.task.id, { expectedVersion: session.task.version, text: text.trim() });
      setText('');
      notify(receipt.requires === 'plan_upgrade' ? '已记录变更建议，尚未修改计划。' : '已记为备注，仅供群内查看。');
      refresh();
    });
  };
  return (
    <div className="v3-input">
      <textarea value={text} rows={2} placeholder="添加任务备注，⌘/Ctrl + Enter 发送" onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void submit(); } }} />
      <Button kind="primary" onClick={() => void submit()} disabled={!text.trim() || busy}>发送</Button>
      <InlineError message={error} onRetry={text.trim() && !busy ? submit : undefined} onDismiss={clear} />
    </div>
  );
}
