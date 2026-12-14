import type { ChatSummary } from '@starmeta-ai/contracts/rd/browser';
import { chatApi } from '../chat/transport';
import { RdApiError } from '../http';
import { Dialog, useAction } from '../ui';

export function DeleteChatDialog({ chat, employee, close, removed }: {
  chat: ChatSummary; employee: string | undefined; close: () => void; removed: (chat: ChatSummary) => void;
}) {
  const { run, busy, error } = useAction('删除失败，请重试');
  const confirm = () => void run(async () => {
    try { await chatApi.remove(chat.id); }
    catch (problem) {
      // Another tab may have removed this same conversation.
      if (!(problem instanceof RdApiError && problem.status === 404)) throw problem;
    }
  }, () => removed(chat));
  const time = new Date(chat.createdAt);
  return <div className="chat-removal" onKeyDown={event => event.stopPropagation()}>
    <Dialog open title={chat.employeeId ? '删除私聊记录' : '删除对话'} onClose={() => { if (!busy) close(); }}>
      <div className="removal-target">
        <strong>{employee ? '与' + employee + '的私聊' : chat.title}</strong>
        {Number.isFinite(time.getTime()) && <small>创建于 {time.toLocaleString('zh-CN', {hour12:false})}</small>}
      </div>
      <p>{chat.employeeId
        ? '这段私聊的消息将永久删除。员工和工作记录会保留。'
        : '这段对话和其中的任务草稿将永久删除。已发起的任务、群聊和交付记录会保留。'}</p>
      {error && <p role="alert">{error}</p>}
      <div className="acts">
        <button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="btn confirm-remove" disabled={busy} onClick={confirm}>{busy ? '正在删除…' : '永久删除'}</button>
      </div>
    </Dialog>
  </div>;
}
