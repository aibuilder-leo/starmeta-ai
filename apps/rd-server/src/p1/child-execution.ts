import { ChildSessionRequest, ErrorCodes, RdError, requestHash, validateChildSessions } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { git, gitOk } from '../git';
import type { Store, TaskRow } from '../store';
import type { Workspace } from '../workspace';

const legacyChildReason = '旧版子任务缺少企业执行记录，请核对后重新派发父任务';

export function migrateP1ChildExecutions(db: Db, isBound: (db: Db, taskId: string, runId: string) => boolean): void {
  db.exec(`CREATE TABLE IF NOT EXISTS p1_child_executions (
    child_run_id TEXT PRIMARY KEY REFERENCES runs(id), child_task_id TEXT NOT NULL REFERENCES tasks(id),
    root_task_id TEXT NOT NULL REFERENCES tasks(id), original_root_run_id TEXT NOT NULL REFERENCES runs(id),
    root_run_id TEXT NOT NULL REFERENCES runs(id), root_epoch INTEGER NOT NULL, child_epoch INTEGER NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id), employee_id TEXT NOT NULL REFERENCES employees(id),
    revision_id TEXT NOT NULL, root_base TEXT NOT NULL, child_key TEXT NOT NULL, scope_json TEXT NOT NULL,
    dependencies_json TEXT NOT NULL, seed_sha TEXT, seed_repo TEXT, seed_inputs TEXT,
    UNIQUE(child_task_id,child_epoch)
  );
  CREATE INDEX IF NOT EXISTS p1_child_root ON p1_child_executions(root_task_id,root_run_id,child_key);`);
  // Old enterprise task trees predate bound child runs. Keep their evidence visible and
  // explain why a queued child will not start on the company scheduler.
  const queued = db.all<{ childId: string; parentId: string; runId: string }>(`
    SELECT DISTINCT c.id AS childId,p.id AS parentId,r.id AS runId
    FROM tasks c JOIN tasks p ON p.id=c.parent_task_id AND p.project_id=c.project_id
    JOIN run_events created ON created.task_id=p.id AND created.type='children.created'
    JOIN runs r ON r.id=created.run_id AND r.task_id=p.id
    JOIN run_events plan ON plan.task_id=p.id AND plan.run_id=r.id AND plan.type='plan.published'
    JOIN plan_versions v ON v.id=json_extract(plan.payload_json,'$.planId') AND v.task_id=p.id
    WHERE c.state='queued' AND c.root_task_id=p.id AND c.source_kind='parent'
      AND EXISTS (SELECT 1 FROM json_each(v.extras_json,'$.children') spec WHERE json_extract(spec.value,'$.childKey')=c.child_key)
      AND NOT EXISTS (SELECT 1 FROM p1_child_executions b WHERE b.child_task_id=c.id)`);
  for (const task of queued) {
    if (isBound(db, task.parentId, task.runId)) {
      db.run('UPDATE tasks SET queue_reason=? WHERE id=?', legacyChildReason, task.childId);
    }
  }
}

interface Binding {
  child_run_id: string; child_task_id: string; root_task_id: string; root_run_id: string;
  root_epoch: number; child_epoch: number; project_id: string; root_base: string;
  child_key: string; dependencies_json: string; seed_sha: string | null; seed_inputs: string | null;
}

function hasBindings(db: Db): boolean {
  return Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_child_executions'"));
}

export function p1ChildBinding(db: Db, taskId: string, runId: string) {
  if (!hasBindings(db)) return;
  return db.get<{ parentTaskId: string; parentRunId: string; epoch: number }>(`
    SELECT b.root_task_id AS parentTaskId,b.root_run_id AS parentRunId,b.child_epoch AS epoch
    FROM p1_child_executions b
    JOIN tasks c ON c.id=b.child_task_id AND c.project_id=b.project_id AND c.employee_id=b.employee_id
      AND c.revision_id=b.revision_id AND c.parent_task_id=b.root_task_id AND c.root_task_id=b.root_task_id
      AND c.child_key=b.child_key AND c.child_scope_json=b.scope_json
      AND c.base_sha=COALESCE(b.seed_sha,b.root_base) AND c.work_kind='code'
      AND json_extract(c.runtime_binding_json,'$.workspaceBackend')='sandbox'
    JOIN tasks p ON p.id=b.root_task_id AND p.parent_task_id IS NULL AND p.project_id=b.project_id
      AND p.base_sha=b.root_base AND ((p.employee_id=b.employee_id AND p.revision_id=b.revision_id)
        OR EXISTS (SELECT 1 FROM parallel_lanes l JOIN parallel_plans pp ON pp.root_id=l.root_id
          JOIN session_team_selection selected ON selected.root_id=l.root_id AND selected.employee_id=l.owner_id
          JOIN team_members m ON m.root_task_id=l.root_id AND m.employee_id=l.owner_id AND m.member_task_id=l.child_id AND m.state!='left'
          JOIN employee_projects ep ON ep.employee_id=l.owner_id AND ep.project_id=p.project_id
          JOIN plan_versions v ON v.task_id=p.id AND v.plan_hash=pp.plan_hash
          JOIN run_events e ON e.task_id=p.id AND e.run_id=b.original_root_run_id AND e.type='plan.published'
            AND json_extract(e.payload_json,'$.planId')=v.id
          JOIN json_each(v.extras_json,'$.parallel.lanes') lane ON json_extract(lane.value,'$.key')=l.lane_key
          WHERE l.root_id=p.id AND l.child_id=c.id AND l.owner_id=c.employee_id AND l.revision_id=c.revision_id
            AND l.lane_key=c.child_key AND json_extract(lane.value,'$.ownerEmployeeId')=c.employee_id
            AND json_extract(lane.value,'$.writeScopes')=b.scope_json
            AND EXISTS (SELECT 1 FROM run_events init WHERE init.task_id=p.id AND init.type='p1.start.spec'
              AND json_extract(init.payload_json,'$.employeeId')=p.employee_id AND json_extract(init.payload_json,'$.revisionId')=p.revision_id)))
      AND p.initiator_user_id IS NOT NULL AND c.initiator_user_id=p.initiator_user_id
    JOIN runs cr ON cr.id=b.child_run_id AND cr.task_id=c.id
    JOIN runs pr ON pr.id=b.root_run_id AND pr.task_id=p.id
    WHERE b.child_task_id=? AND b.child_run_id=?
      AND EXISTS (SELECT 1 FROM run_events e JOIN plan_versions plan
        ON plan.id=json_extract(e.payload_json,'$.planId') AND plan.task_id=b.root_task_id
        AND plan.plan_hash=json_extract(e.payload_json,'$.planHash'), json_each(plan.extras_json,'$.children') spec
        WHERE e.task_id=b.root_task_id AND e.run_id=b.original_root_run_id AND e.type='plan.published'
          AND json_extract(spec.value,'$.childKey')=c.child_key AND json_extract(spec.value,'$.goal')=c.goal
          AND json_extract(spec.value,'$.allowedPaths')=b.scope_json
          AND json_extract(spec.value,'$.dependsOn')=b.dependencies_json)`, taskId, runId);
}

export function bindP1Child(db: Db, parent: TaskRow, runId: string, child: TaskRow, childRunId: string, spec: ChildSessionRequest): void {
  const { changes } = db.run(`UPDATE tasks SET (created_by_user_id,responsible_user_id,initiator_user_id)=
    (SELECT created_by_user_id,responsible_user_id,initiator_user_id FROM tasks WHERE id=? AND project_id=?)
    WHERE id=? AND parent_task_id=? AND project_id=? AND initiator_user_id IS NULL`,
    parent.id, parent.project_id, child.id, parent.id, parent.project_id);
  if (!changes || !parent.base_sha) throw new RdError(ErrorCodes.fenced, '子会话缺少派活授权');
  db.run(`INSERT INTO p1_child_executions
    (child_run_id,child_task_id,root_task_id,original_root_run_id,root_run_id,root_epoch,child_epoch,
     project_id,employee_id,revision_id,root_base,child_key,scope_json,dependencies_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, childRunId, child.id, parent.id, runId, runId, parent.lease_epoch, child.lease_epoch,
    parent.project_id, child.employee_id, child.revision_id, parent.base_sha, spec.childKey, JSON.stringify(spec.allowedPaths), JSON.stringify(spec.dependsOn));
  if (!p1ChildBinding(db, child.id, childRunId)) throw new RdError(ErrorCodes.fenced, '子会话与派活规格不一致');
}

export function bindP1ChildRetry(db: Db, taskId: string, priorRunId: string, newRunId: string, epoch: number): void {
  if (!p1ChildBinding(db, taskId, priorRunId)) throw new RdError(ErrorCodes.fenced, '旧子会话缺少可验证的授权');
  db.run(`INSERT INTO p1_child_executions
    SELECT ?,child_task_id,root_task_id,original_root_run_id,root_run_id,root_epoch,?,project_id,employee_id,
      revision_id,root_base,child_key,scope_json,dependencies_json,seed_sha,seed_repo,seed_inputs
    FROM p1_child_executions WHERE child_task_id=? AND child_run_id=?`, newRunId, epoch, taskId, priorRunId);
}

export function rebindP1ChildParent(db: Db, taskId: string, priorRunId: string, newRunId: string, epoch: number): void {
  if (!hasBindings(db)) return;
  db.run(`UPDATE p1_child_executions SET root_run_id=?,root_epoch=? WHERE root_task_id=? AND root_run_id=?
    AND EXISTS (SELECT 1 FROM runs WHERE id=? AND task_id=?)`, newRunId, epoch, taskId, priorRunId, newRunId, taskId);
}

export function p1ChildSource(db: Db, task: TaskRow): string | undefined {
  if (!task.parent_task_id || !hasBindings(db)) return;
  return db.get<{ repo: string }>(`SELECT seed_repo AS repo FROM p1_child_executions
    WHERE child_task_id=? AND child_epoch=? AND seed_sha=?`, task.id, task.lease_epoch, task.base_sha)?.repo;
}

export function registeredChildTasks(db: Db): string[] {
  if (!hasBindings(db)) return [];
  return db.all<{ id: string }>(`SELECT t.id FROM p1_child_executions b JOIN tasks t ON t.id=b.child_task_id
    JOIN tasks p ON p.id=b.root_task_id AND p.lease_epoch=b.root_epoch
    JOIN runs r ON r.id=b.child_run_id AND r.task_id=t.id AND r.ended_at IS NULL
    WHERE (t.state='queued' OR (
      t.state='understanding' AND r.trigger='start' AND t.selected_runner='local' AND b.seed_sha=t.base_sha
      AND t.plan_version_id IS NULL AND t.lease_owner='queued'
      AND EXISTS (SELECT 1 FROM projects pr WHERE pr.id=t.project_id AND pr.write_lock_holder_task_id=p.id)
      AND EXISTS (SELECT 1 FROM workflow_nodes n WHERE n.instance_id=r.workflow_instance_id AND n.type='understand' AND n.status='active')
      AND NOT EXISTS (SELECT 1 FROM attempts WHERE run_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM sandboxes WHERE task_id=t.id)
      AND NOT EXISTS (SELECT 1 FROM gates WHERE session_id=t.id)
      AND NOT EXISTS (SELECT 1 FROM external_ops WHERE task_id=t.id)))
      AND NOT EXISTS (SELECT 1 FROM runs newer WHERE newer.task_id=t.id AND newer.seq>r.seq)
      AND t.lease_epoch=b.child_epoch AND t.stopping=0 AND p.stopping=0
      AND p.state IN ('understanding','running') ORDER BY t.created_at,t.public_number`).map(row => row.id);
}

/** Adopt only an entire untouched tree captured by the v11 migration. Previously dispatched
 * local work has no enterprise receipts and remains available exclusively for inspection. */
export function adoptP1ChildTrees(store: Store, authorize: (parent: TaskRow, runId: string) => void): void {
  const db = store.database;
  if (!hasBindings(db)) return;
  const parents = db.all<{ id: string }>(`SELECT DISTINCT p.id FROM tasks c JOIN tasks p ON p.id=c.parent_task_id
    WHERE c.queue_reason=? AND c.state='queued' AND p.state IN ('running','understanding') AND p.stopping=0`, legacyChildReason);
  for (const { id } of parents) {
    try {
      db.tx(() => {
        const parent = store.mustTask(id);
        const rootRun = store.openRun(id);
        authorize(parent, rootRun.id);
        if (!parent.plan_version_id || parent.parent_task_id) return;
        const plan = store.mustPlan(parent.plan_version_id);
        const requests = ChildSessionRequest.array().parse(JSON.parse(plan.extras_json).children);
        validateChildSessions({ allowedPaths: JSON.parse(plan.allowed_paths_json), depth: 0, isChild: false }, requests);
        const children = store.children(id);
        const count = db.get(`SELECT 1 FROM run_events WHERE task_id=? AND run_id=?
          AND type='children.created' AND json_extract(payload_json,'$.count')=?`, id, rootRun.id, requests.length);
        if (!count || children.length !== requests.length) return;
        for (const spec of requests) {
          const child = children.find(row => row.child_key === spec.childKey);
          if (!child || child.queue_reason !== legacyChildReason || child.base_sha !== parent.base_sha ||
            child.root_task_id !== parent.id || child.project_id !== parent.project_id || child.revision_id !== parent.revision_id ||
            child.employee_id !== parent.employee_id || child.goal !== spec.goal || child.source_kind !== 'parent' ||
            child.child_scope_json !== JSON.stringify(spec.allowedPaths) || child.project_snapshot_json !== parent.project_snapshot_json ||
            JSON.parse(child.source_ref_json).dependsOn !== JSON.stringify(spec.dependsOn) ||
            child.request_id !== 'child:' + parent.id + ':' + spec.childKey || child.request_hash !== requestHash({
              goal: spec.goal, employeeId: parent.employee_id, projectId: parent.project_id, taskKind: parent.task_kind, requestId: child.request_id,
            })) throw new Error('legacy_child_unconfirmed');
          const childRun = db.get<{ id: string }>(`SELECT r.id FROM runs r JOIN tasks t ON t.id=r.task_id JOIN tasks p ON p.id=t.parent_task_id
            WHERE t.id=? AND t.state='queued' AND t.stopping=0 AND t.lease_epoch=1 AND t.lease_owner IS NULL
            AND t.created_by_user_id IS NULL AND t.responsible_user_id IS NULL AND t.initiator_user_id IS NULL
            AND t.workspace_path IS NULL AND t.home_path IS NULL AND t.plan_version_id IS NULL AND t.delivery_version=0
            AND json_extract(t.runtime_binding_json,'$.workspaceBackend')='local'
            AND json_remove(t.runtime_binding_json,'$.workspaceBackend')=json_remove(p.runtime_binding_json,'$.workspaceBackend')
            AND r.seq=1 AND r.trigger='start' AND r.status='running' AND r.ended_at IS NULL
            AND NOT EXISTS(SELECT 1 FROM runs WHERE task_id=t.id AND id<>r.id)
            AND NOT EXISTS(SELECT 1 FROM attempts WHERE task_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM sandboxes WHERE task_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM external_ops WHERE task_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM evidence WHERE task_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM artifacts WHERE task_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM gates WHERE session_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM human_requests WHERE task_id=t.id)
            AND NOT EXISTS(SELECT 1 FROM run_events WHERE task_id=t.id AND type NOT IN
                ('session.assigned','run.opened','timeline.step','session.queued'))`, child.id);
          if (!childRun) throw new Error('legacy_child_started');
          db.run(`UPDATE tasks SET runtime_binding_json=json_set(runtime_binding_json,'$.workspaceBackend','sandbox'),
            runner_pref='local',trace_id=?,queue_reason=NULL WHERE id=?`, parent.trace_id, child.id);
          bindP1Child(db, parent, rootRun.id, child, childRun.id, spec);
          store.event({ taskId: child.id, runId: childRun.id, type: 'p1.child.adopted', payload: { summary: '已核对原始派活并登记沙箱执行' } });
        }
      });
    } catch {
      // The transaction restores every child to its original state if any check fails.
      continue;
    }
  }
}

interface Proof { sha: string; repo: string }
function childProof(db: Db, binding: Binding, key: string): Proof | undefined {
  // A trusted dependency is a handed-off coding artifact tested by another, released sandbox.
  const proof = db.get<Proof & { taskId: string; runId: string }>(`
    SELECT e.commit_sha AS sha,t.workspace_path AS repo,t.id AS taskId,b.child_run_id AS runId
    FROM p1_child_executions b
    JOIN tasks t ON t.id=b.child_task_id AND t.state='done' AND t.lease_epoch=b.child_epoch
      AND t.parent_task_id=b.root_task_id AND t.project_id=b.project_id AND t.base_sha=b.seed_sha
    JOIN run_events h ON h.task_id=t.id AND h.run_id=b.child_run_id AND h.type='session.handed_to_parent'
    JOIN evidence e ON e.id=json_extract(h.payload_json,'$.evidenceId') AND e.task_id=t.id
      AND e.base_sha=t.base_sha AND e.passed=1
    JOIN artifacts a ON a.task_id=t.id AND a.kind='coding_delivery' AND a.evidence_id=e.id AND a.sha256=e.commit_sha
    JOIN run_events v ON v.task_id=t.id AND v.run_id=b.child_run_id AND v.type='verify.finished'
      AND json_extract(v.payload_json,'$.evidenceId')=e.id AND json_extract(v.payload_json,'$.sha')=e.commit_sha
      AND json_extract(v.payload_json,'$.passed')=1
    JOIN run_events q ON q.id=(SELECT MAX(id) FROM run_events WHERE task_id=t.id AND run_id=b.child_run_id
      AND id<v.id AND type IN ('verify.finished','sandbox.verified')) AND q.type='sandbox.verified'
      AND json_extract(q.payload_json,'$.passed')=1
    JOIN sandboxes s ON s.id=json_extract(q.payload_json,'$.sandboxId') AND s.task_id=t.id AND s.purpose='verify'
      AND s.state='released' AND s.released_at IS NOT NULL AND s.base_sha=t.base_sha
    WHERE b.root_task_id=? AND b.root_run_id=? AND b.child_key=? AND t.workspace_path IS NOT NULL
      AND EXISTS (SELECT 1 FROM sandboxes w WHERE w.task_id=t.id AND w.purpose='work' AND w.provider=s.provider AND w.id<>s.id)
    ORDER BY h.id DESC LIMIT 1`, binding.root_task_id, binding.root_run_id, key);
  if (!proof || !p1ChildBinding(db, proof.taskId, proof.runId)) return;
  return { sha: proof.sha, repo: proof.repo };
}

export function childReady(db: Db, task: TaskRow, runId: string, workspace: Workspace, repo: string): string | undefined {
  if (!p1ChildBinding(db, task.id, runId)) return '子会话缺少已授权的执行记录';
  const binding = db.get<Binding>('SELECT * FROM p1_child_executions WHERE child_run_id=?', runId)!;
  const deps = JSON.parse(binding.dependencies_json) as string[];
  const inputs: Array<Proof & { childKey: string }> = [];
  for (const key of deps) {
    const proof = childProof(db, binding, key);
    if (!proof) {
      const sibling = db.get<{ state: string }>('SELECT state FROM tasks WHERE parent_task_id=? AND child_key=?', binding.root_task_id, key);
      return sibling && ['failed', 'stopped', 'cancelled', 'done'].includes(sibling.state)
        ? '前置子任务 ' + key + ' 缺少已验证的交付，请处理后继续' : '等待前置子任务 ' + key + ' 完成交付';
    }
    inputs.push({ ...proof, childKey: key });
  }
  const frozenInputs = JSON.stringify(inputs.map(input => ({ childKey: input.childKey, commitSha: input.sha })));
  if (binding.seed_sha) {
    if (binding.seed_inputs !== frozenInputs) throw new RdError(ErrorCodes.conflict, '前置子任务的候选已变化');
    return;
  }
  let sha = binding.root_base;
  if (inputs.length === 1) {
    sha = inputs[0]!.sha;
    repo = inputs[0]!.repo;
  }
  if (inputs.length > 1) {
    // A private platform clone contains only the fixed base and verified prerequisites.
    const place = workspace.prepare({ repoPath: repo, publicNumber: task.public_number + '-inputs', branch: 'inputs', baseSha: sha });
    for (const input of inputs) {
      gitOk(place.cwd, ['fetch', '--no-tags', '--', input.repo, input.sha], place.home);
      if (gitOk(place.cwd, ['rev-parse', 'FETCH_HEAD^{commit}'], place.home) !== input.sha) throw new Error('child_input_changed');
      if (git(place.cwd, ['merge', '--no-edit', '--ff', input.sha], place.home).status !== 0) {
        git(place.cwd, ['merge', '--abort'], place.home);
        throw new RdError(ErrorCodes.conflict, '前置子任务的候选无法合并');
      }
    }
    sha = gitOk(place.cwd, ['rev-parse', 'HEAD'], place.home);
    repo = place.cwd;
  }
  db.tx(() => {
    const seed = db.run('UPDATE p1_child_executions SET seed_sha=?,seed_repo=?,seed_inputs=? WHERE child_run_id=? AND seed_sha IS NULL',
      sha, repo, frozenInputs, runId);
    const current = db.run("UPDATE tasks SET base_sha=? WHERE id=? AND lease_epoch=? AND state='queued'", sha, task.id, task.lease_epoch);
    if (seed.changes !== 1 || current.changes !== 1) throw new RdError(ErrorCodes.fenced, '子任务执行已变化');
  });
}

export function p1IntegrationProof(db: Db, child: TaskRow, rootRun: string): Proof | undefined {
  const binding = db.get<Binding>('SELECT * FROM p1_child_executions WHERE child_task_id=? AND child_epoch=? AND root_run_id=?',
    child.id, child.lease_epoch, rootRun);
  return binding ? childProof(db, binding, binding.child_key) : undefined;
}
