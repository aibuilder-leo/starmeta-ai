import { useRef, useState } from 'react';
import { NewProjectDialog } from '../project/NewProjectDialog';
import type { useProjectRegistration } from '../project/useProjectRegistration';
import { Button, Dialog } from '../ui';
import './project-entry.css';

const request = [
  '请帮我在 SkyCoder 接入以下项目。',
  '仓库地址（不含凭证）',
  '基线分支',
  '首任负责人',
].join('\n');

export default function ProjectEntry({ registration, onClose, onCreated, notify }: {
  registration: ReturnType<typeof useProjectRegistration>;
  onClose: () => void;
  onCreated: (id: string) => void;
  notify: (message: string) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(request);
      setFeedback('已复制，请补全信息后交给平台管理员。');
    } catch {
      field.current?.focus();
      field.current?.select();
      setFeedback('已选中模板，请使用系统的复制功能。');
    }
  };
  return <div className="project-entry">
    {registration.open ? <NewProjectDialog {...registration.props} onClose={onClose} onCreated={onCreated} notify={notify} /> :
      <Dialog open title="怎样接入新项目" onClose={onClose}>
        <p className="access-note">当前账号没有项目登记权限。请由平台管理员接入仓库，并指定首任负责人。</p>
        <ol className="connect-steps">
          <li><strong>准备仓库信息</strong><p>提供仓库地址、基线分支和首任负责人。请勿在消息中发送密码、令牌或带凭证的链接。</p></li>
          <li><strong>由平台管理员登记</strong><p>管理员可登记已有检出，或使用已配置的 HTTPS 入口授权远端仓库。Ezone 仅支持检出，尚未接入评审发布。</p></li>
          <li><strong>负责人确认开发条件</strong><p>确认允许云端检出，配置必需的验证命令，再绑定一名在线员工。</p></li>
        </ol>
        <details><summary>查看接入申请模板</summary>
          <textarea ref={field} aria-label="接入申请模板" readOnly rows={4} value={request} />
          <Button onClick={() => void copy()}>复制模板</Button>
          <p role="status">{feedback}</p>
        </details>
        <div className="v3-dialog-actions"><Button kind="primary" onClick={onClose}>知道了</Button></div>
      </Dialog>}
  </div>;
}
