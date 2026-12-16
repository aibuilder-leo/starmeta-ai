import { useState } from 'react';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import type { Project } from '../types';
import { Button, Dialog, useAction } from '../ui';

export function ProjectKnowledge({ project, canManage, onSaved, shell }: {
  project: Project; canManage: boolean; onSaved: () => void; shell?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const { knowledge, knowledgeAccess: access } = project;
  const available = !oidcMode || !!(access?.configured && access.knowledgeBaseId);
  const bound = !!knowledge || !!access?.revoked;
  const hint = access?.revoked ? '原知识库授权已撤回，检索已停止。'
    : !access?.knowledgeBaseId ? '平台尚未为本项目授权知识库。'
    : !access.configured ? '知识库检索服务尚未配置。' : '';
  return <>
    <div className={shell ? 'ctx-chips' : 'v3-hstack'}>
      <span className={shell ? 'cchip' : 'v3-tiny'}>{project.name} 代码库</span>
      {knowledge && <span className={shell ? 'cchip' : 'v3-tiny'} style={{ overflowWrap: 'anywhere' }}>
        {knowledge.knowledgeBaseId} · {knowledge.enabled ? '已启用' : '已停用'}
      </span>}
      {canManage && (available || bound) && <button type="button" className={shell ? 'cchip' : 'v3-btn v3-btn-default'}
        onClick={() => setEditing(true)}>{bound ? '管理接入' : '＋ 接入'}</button>}
    </div>
    {canManage && oidcMode && hint && <p className={shell ? 'tip' : 'v3-tiny'}>{hint}</p>}
    {editing && canManage && (available || bound) && <KnowledgeBindingEditor
      key={JSON.stringify([project.id, project.version, access])} project={project} available={available}
      onClose={() => setEditing(false)} onSaved={() => { setEditing(false); onSaved(); }} />}
  </>;
}

function KnowledgeBindingEditor({ project, available, onClose, onSaved }: {
  project: Project; available: boolean; onClose: () => void; onSaved: () => void;
}) {
  const { knowledge, knowledgeAccess: access } = project;
  const [identifier, setIdentifier] = useState((oidcMode ? access?.knowledgeBaseId : knowledge?.knowledgeBaseId) ?? '');
  const [acknowledged, setAcknowledged] = useState(false);
  const action = useAction('保存知识库绑定失败');
  const save = (target: string | null, enabled: boolean) => void action.run(async () => {
    await api.updateProjectKnowledge(project.id, { expectedVersion: project.version, knowledgeBaseId: target, enabled,
      ...(enabled && acknowledged ? { acknowledgeExternalContent: true } : {}) });
    onSaved();
  });
  const canEnable = available && (!oidcMode || !knowledge?.enabled);
  return <Dialog open title="项目知识库" onClose={onClose}>
    <div className="v3-form">
      <p>项目「{project.name}」的任务会使用同一个知识库。停用或解绑后，新任务不再检索，已保存的原始证据会保留。</p>
      {canEnable && <>
        <label>知识库 ID<input value={identifier} maxLength={200} readOnly={oidcMode}
          onChange={e => { setIdentifier(e.target.value); setAcknowledged(false); }} /></label>
        <label className="v3-check"><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} />
          我同意将项目名、任务类型和任务目标发送给知识库服务。检索到的片段会提供给模型，并保存在项目任务中。</label>
      </>}
      <div className="v3-dialog-actions" style={{ flexWrap: 'wrap' }}>
        {canEnable && <Button kind="primary" disabled={action.busy || !identifier.trim() || !acknowledged}
          onClick={() => save(identifier.trim(), true)}>启用接入</Button>}
        {knowledge?.enabled && <Button disabled={action.busy} onClick={() => save(knowledge.knowledgeBaseId, false)}>停用接入</Button>}
        {(knowledge || access?.revoked) && <Button danger disabled={action.busy} onClick={() => save(null, false)}>解除绑定</Button>}
      </div>
      {action.error && <p className="v3-error" role="alert">{action.error}</p>}
    </div>
  </Dialog>;
}
