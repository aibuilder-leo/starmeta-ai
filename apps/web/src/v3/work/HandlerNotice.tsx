import { api } from '../api';
import { attentionReasonText, roleLabels } from '../copy';
import type { AttentionHandling } from '../types';
import { InlineError, useAction, useNow, waitText } from '../ui';

/** 当前用户不能处理时：写明等谁、为什么不是你、等了多久，可提醒处理人（T14）。 */
export function HandlerNotice({ taskId, handling, canRemind, notify }: {
  taskId: string; handling: AttentionHandling | undefined; canRemind: boolean; notify: (message: string) => void;
}) {
  const now = useNow();
  const { run, busy, error, clear } = useAction('提醒失败');
  if (!handling) return null;
  const byRole = new Map<string, string[]>();
  for (const handler of handling.handlers) byRole.set(roleLabels[handler.role], [...(byRole.get(roleLabels[handler.role]) ?? []), handler.displayName || '未命名成员']);
  const who = [...byRole].map(([role, names]) => `${names.join('、')}（${role}）`).join('、');
  const remind = () => run(async () => {
    const result = await api.remindAttention(taskId);
    notify(result.deduplicated ? '30 分钟内已提醒过，暂不重复发送' : result.recipients ? `已提醒 ${result.recipients} 人` : '处理人还没有绑定 WPS 收件身份');
  });
  return <div className="v3-handler-notice" data-testid="handler-notice">
    <p>{who ? `等${who}处理` : '项目里暂时没有能处理这件事的人，请项目负责人添加审批人'}
      {handling.reason && <span className="v3-muted"> · {attentionReasonText[handling.reason]}</span>}
      <span className="v3-muted"> · {waitText(handling.since, now)}</span></p>
    {canRemind && who && <button type="button" className="v3-btn v3-btn-default" disabled={busy} onClick={() => void remind()}>提醒他们</button>}
    <InlineError message={error} onRetry={busy ? undefined : () => void remind()} onDismiss={clear} />
  </div>;
}
