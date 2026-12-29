import { Question } from './ChatComposer';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { GrowthDecisionReceipt, GrowthMemoryReview } from '@starmeta-ai/contracts/rd/browser';
import { decisionMessage } from '../employee/growth-history';
import { CloudSync } from '../employee/CloudSync';
import { rd, RdApiError } from '../http';
import { Dialog, useAction } from '../ui';
import { shellApi } from './api';

type Scope = {
  user: string;
  projects: readonly { id: string; name: string }[];
  manageableProjectIds: readonly string[];
  notify: (message: string) => void;
};
export const GrowthScope = createContext<Scope | undefined>(undefined);

interface ReviewProps {
  employeeId: string;
  projectId: string;
  memoryId: string;
  version?: number;
  revision?: number;
  sourceTaskId?: string;
  state: 'proposed' | 'active';
  disabled?: boolean | undefined;
  onChanged: () => void;
}

export function MemoryReview(props: ReviewProps) {
  const scope = useContext(GrowthScope);
  const project = scope?.projects.find(p => p.id === props.projectId);
  if (!scope || !project) return null;
  const { employeeId, memoryId, version, revision, sourceTaskId, state } = props;
  return <Review key={JSON.stringify([scope.user, project.id, employeeId, memoryId, version, revision, sourceTaskId, state])}
    {...props} projectName={project.name} user={scope.user} notify={scope.notify} />;
}

function Review({ user, projectName, projectId, employeeId, memoryId, version, revision, sourceTaskId, state, disabled, notify, onChanged }:
  ReviewProps & Pick<Scope, 'user' | 'notify'> & { projectName: string }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<GrowthMemoryReview>();
  const [problem, setProblem] = useState('');
  const { run, busy } = useAction();
  const active = useRef(false);
  const pending = state === 'proposed';
  useEffect(() => {
    if (!open) return;
    active.current = true;
    const controller = new AbortController();
    const params = new URLSearchParams({ projectId, employeeId });
    if (revision) params.set('revision', String(revision));
    // 时间线只有摘要，回放也没有决定权限。每次打开都按当前身份读取原文和可用操作。
    void rd<{ memory: unknown }>('/api/memories/' + encodeURIComponent(memoryId) + '/growth?' + params, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        const memory = GrowthMemoryReview.parse(result.memory);
        if (memory.currentActorId !== user || memory.id !== memoryId || memory.state !== state || (version !== undefined && memory.version !== version) ||
            memory.purgePending || !memory.text || (revision && memory.revision !== revision) ||
            (sourceTaskId && (memory.scope !== 'project' || memory.sourceTaskId !== sourceTaskId))) {
          setProblem('记忆或访问权限已变化，请刷新后重新核对。');
        } else setDetail(memory);
      })
      .catch(() => { if (!controller.signal.aborted) setProblem('暂时无法读取这条记忆，请刷新后重新核对。'); });
    return () => { active.current = false; controller.abort(); };
  }, [open, user, projectId, employeeId, memoryId, version, revision, sourceTaskId, state]);

  function close() {
    if (busy) return;
    setOpen(false);
    if (problem) onChanged();
  }
  function decide(action: 'confirm' | 'forget') {
    if (!detail || detail.requiresConflictReview || problem || (action === 'confirm' ? !pending || !detail.canConfirm : !detail.canForget)) return;
    void run(async () => {
      try {
        const receipt = GrowthDecisionReceipt.parse(await shellApi.memoryDecision(memoryId, { projectId, expectedVersion: detail.version, action }));
        if (receipt.id !== memoryId || receipt.version !== detail.version + 1 || receipt.revision !== detail.revision ||
            receipt.state !== (action === 'confirm' ? 'active' : 'forgotten')) throw Error();
        if (!active.current) return;
        notify(decisionMessage(action === 'confirm' ? '记忆已生效' : pending ? '已忽略这条建议' : '已遗忘这条记忆', receipt.agentkit));
        setOpen(false);
        onChanged();
      } catch (error) {
        if (!active.current) return;
        setProblem(error instanceof RdApiError && [401, 403, 404, 409].includes(error.status)
          ? '记忆或访问权限已变化，请刷新后重新核对。' : '无法确认保存结果，请刷新查看最新状态。');
      }
    });
  }

  return <>
    <button type="button" className="memory-open" aria-haspopup="dialog" disabled={disabled}
      onClick={() => { setProblem(''); setDetail(undefined); setOpen(true); }}>
      {pending ? sourceTaskId ? '查看建议' : '核对建议' : sourceTaskId ? '查看约定' : '管理记忆'}
    </button>
    {open && <div className="memory-review" onKeyDown={event => event.stopPropagation()}>
      <Dialog open title={pending ? '核对记忆建议' : '管理记忆'} onClose={close}>
        {problem ? <><p role="alert">{problem}</p>
          <div className="acts"><button type="button" className="btn" onClick={close}>刷新记录</button></div></>
          : !detail ? <p role="status">正在读取原文…</p> : <>
            <div className="memory-context">{projectName} · {detail.scope === 'project' ? '项目约定' : '员工记忆'} · 版本 {detail.revision}</div>
            <div className="memory-text">{detail.text && <Question text={detail.text}/>}</div>
            {detail.cloudSync && <CloudSync sync={detail.cloudSync} projectId={projectId} memoryId={memoryId}
              version={detail.version} revision={detail.revision} disabled={busy} />}
            {!detail.canConfirm && !detail.canForget ? <p>仅项目负责人和审批人可以处理这条记忆。</p>
              : detail.requiresConflictReview ? <p>这条建议与现有记忆冲突。请在员工档案的「记忆」页对照新旧内容，选择保留哪一条。</p> : <>
              <p>{pending ? '确认后，新任务可以使用这条记忆。' : '遗忘后，新任务将不再使用这条记忆。'}已启动的任务不受影响。</p>
              {!pending && <p>由这条记忆生成的专属技能也将退出新任务。</p>}
              <div className="acts">
                {detail.canForget === true && <button type="button" className={pending ? 'btn' : 'btn confirm-remove'}
                  disabled={busy} onClick={() => decide('forget')}>{pending ? '不采用' : '确认遗忘'}</button>}
                {pending && detail.canConfirm === true && <button type="button" className="btn ink" disabled={busy} onClick={() => decide('confirm')}>确认生效</button>}
              </div>
              {busy && <div role="status">正在保存…</div>}
            </>}
          </>}
      </Dialog>
    </div>}
  </>;
}
