import { ErrorCodes, GroupDelegationPlan, RdError } from '@starmeta-ai/contracts/rd';
import type { Store, TaskRow } from '../store';
import { materializeVerifiedInputs, VERIFIED_SANDBOX_PAIR } from '../verified-inputs';
import type { ControlPlaneDeps } from './deps';
import { projectSnapshot } from './shared';

const invalid = () => new RdError(ErrorCodes.conflict, '前置分路的独立验证记录缺失或已变化');

/** The single-user scheduler has no P1 child bindings. Only verified T7
 * predecessors in this exact root and project can supply a lane baseline. */
function predecessor(store: Store, root: TaskRow, key: string) {
  const row = store.database.get<{id:string; repo:string; sha:string; evidenceId:string}>(`
    SELECT t.id, t.workspace_path AS repo, e.commit_sha AS sha, e.id AS evidenceId
    FROM parallel_lanes l
    JOIN tasks t ON t.id=l.child_id AND t.parent_task_id=l.root_id AND t.project_id=?
      AND t.employee_id=l.owner_id AND t.revision_id=l.revision_id AND t.child_key=l.lane_key
      AND t.state='done' AND t.workspace_path IS NOT NULL
    JOIN run_events h ON h.task_id=t.id AND h.type='session.handed_to_parent'
    JOIN evidence e ON e.id=json_extract(h.payload_json,'$.evidenceId') AND e.task_id=t.id
      AND e.base_sha=t.base_sha AND e.delivery_version=t.delivery_version AND e.passed=1
    JOIN artifacts a ON a.task_id=t.id AND a.kind='coding_delivery' AND a.evidence_id=e.id
      AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha AND a.delivery_version=e.delivery_version
    JOIN run_events v ON v.task_id=t.id AND v.run_id=h.run_id AND v.type='verify.finished'
      AND json_extract(v.payload_json,'$.evidenceId')=e.id AND json_extract(v.payload_json,'$.sha')=e.commit_sha
      AND json_extract(v.payload_json,'$.passed')=1
    JOIN run_events q ON q.id=(SELECT MAX(id) FROM run_events WHERE task_id=t.id AND run_id=h.run_id
      AND id<v.id AND type IN ('verify.finished','sandbox.verified')) AND q.type='sandbox.verified'
      AND json_extract(q.payload_json,'$.passed')=1
    JOIN sandboxes s ON s.id=json_extract(q.payload_json,'$.sandboxId') AND s.task_id=t.id AND s.purpose='verify'
      AND s.state='released' AND s.released_at IS NOT NULL AND s.base_sha=t.base_sha
    WHERE l.root_id=? AND l.lane_key=? AND EXISTS
      (SELECT 1 FROM sandboxes w WHERE w.task_id=t.id AND w.purpose='work' AND ${VERIFIED_SANDBOX_PAIR})
    ORDER BY h.id DESC LIMIT 1`, root.project_id, root.id, key);
  if (!row || store.latestEvidence(row.id)?.id !== row.evidenceId) throw invalid();
  return row;
}

function prerequisites(deps: ControlPlaneDeps, task: TaskRow) {
  if (deps.state.p1Active || !task.parent_task_id) return;
  const store = deps.store;
  const plan = store.database.get<{proposal_json:string}>('SELECT proposal_json FROM parallel_plans WHERE root_id=?',task.parent_task_id);
  if (!plan) return;
  const root = store.mustTask(task.parent_task_id);
  const lane = GroupDelegationPlan.parse(JSON.parse(plan.proposal_json)).lanes.find(l=>l.key===task.child_key);
  if (!root.base_sha || root.project_id !== task.project_id || !lane || lane.ownerEmployeeId !== task.employee_id ||
    !store.database.get('SELECT 1 FROM parallel_lanes WHERE root_id=? AND child_id=? AND lane_key=? AND revision_id=?',
      root.id,task.id,lane.key,task.revision_id)) throw invalid();
  if (!lane.dependsOn.length) {
    if (task.base_sha !== root.base_sha) throw invalid();
    return;
  }
  const inputs = lane.dependsOn.map(key=>predecessor(store,root,key));
  const refs = inputs.map(({id,evidenceId,sha})=>({id,evidenceId,sha}));
  const frozen = store.artifacts(task.id).find(row=>row.kind==='parallel_inputs');
  if (frozen && (frozen.base_sha!==root.base_sha || frozen.sha256!==task.base_sha || frozen.data_json!==JSON.stringify(refs))) throw invalid();
  return { rootBase: root.base_sha, inputs, refs, frozen };
}

/** Pin before the first planning read. Replays must see the same exact inputs. */
export function freezeLaneInputs(deps: ControlPlaneDeps, task: TaskRow) {
  const binding = prerequisites(deps,task);
  if (!binding || binding.frozen) return task;
  if (task.base_sha!==binding.rootBase || task.state!=='understanding' || task.plan_version_id) throw invalid();
  const {sha} = materializeVerifiedInputs(deps.workspace,task.public_number,binding.rootBase,
    projectSnapshot(deps,task).repo_path,binding.inputs);
  return deps.store.atomic(()=>{
    deps.store.putArtifact({taskId:task.id,deliveryVersion:task.delivery_version || 1,kind:'parallel_inputs',
      path:'',sha256:sha,baseSha:binding.rootBase,data:binding.refs});
    return deps.store.patchTask(task.id,task.version,{base_sha:sha});
  });
}

export function laneInputRepository(deps: ControlPlaneDeps, task: TaskRow) {
  const binding = prerequisites(deps,task);
  if (!binding) return;
  if (!binding.frozen) throw invalid();
  return binding.inputs.length===1 ? binding.inputs[0]!.repo : deps.workspace.pathFor(task.public_number+'-inputs');
}
