import { ErrorCodes, RdError, requestHash, requestsScopeChange, type CallerContext, type TaskNoteBody, type TaskNoteReceipt } from '@starmeta-ai/contracts/rd';
import { assertVersion, idempotent } from '../control-plane/shared';
import type { Store } from '../store';
import type { ProjectAccess } from './ports';

// Notes share the task timeline. They never call the local plan-upgrade path or return an unfiltered session.
export async function recordTaskNote(store: Store, access: ProjectAccess, caller: CallerContext, taskId: string,
  body: TaskNoteBody, channel: 'web'|'wps', requestKey: string) {
  const task = store.mustTask(taskId);
  access.require(caller,'operate_task',{kind:'task',taskId,projectId:task.project_id});
  if (task.deleted_at || task.archived_at || task.group_dissolved_at || store.getSetting('kill_switch')===true)
    throw new RdError(ErrorCodes.forbidden,'任务群已关闭或暂停，无法补充。');
  const key = 'task-note:'+requestHash([caller.issuer,caller.subjectId,channel,taskId,requestKey]);
  // A WPS retry has the original message id, but may arrive after the task advanced.
  const digest = channel==='web' ? body : {text:body.text};
  const result = await idempotent<TaskNoteReceipt>({store},key,digest,async()=>{
    assertVersion(task,body.expectedVersion);
    const pending = channel==='wps' || requestsScopeChange(body.text);
    const recorded = pending ? 'pending_scope' as const : 'note' as const;
    store.database.tx(()=>{
      store.addInput(taskId, recorded, body.text);
      store.event({taskId,runId:store.listRuns(taskId).at(-1)?.id??null,type:'timeline.step',
        payload:{stage:recorded,summary:pending?'已收到变更建议，尚未修改计划':'已记录补充说明'}});
      store.audit('task.supplement',channel==='wps'?'WPS 群补充待核对':'任务群补充说明',{taskId});
    });
    return {status:200,body:{recorded,...(pending?{requires:'plan_upgrade' as const}:{})}};
  });
  return result.body;
}
