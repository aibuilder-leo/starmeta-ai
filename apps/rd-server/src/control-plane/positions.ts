import { z } from 'zod';
import { AgentCapability, ErrorCodes, RdError, RepositoryPath, pathPatternWithin, matchGlob } from '@starmeta-ai/contracts/rd';
import type { CompiledEmployeeConfiguration } from '../agent-config';
import { changedRepositoryPaths, gitOk } from '../git';
import type { Store, TaskRow } from '../store';

const Policy = z.strictObject({ position: z.enum(['test','review','repair']), writablePaths: z.array(RepositoryPath).nullable(), ceiling: z.array(AgentCapability) });
type Policy = z.infer<typeof Policy>;

/** Materialize the policy from the verified bundle in the task-creation transaction. This lets a synchronous gate
 * decision check the frozen revision in its original SQLite transaction, including after process restart. */
export function freezePosition(store: Store, taskId: string, config: CompiledEmployeeConfiguration, repairPaths?: string[]) {
  const { template, manifest } = config;
  let policy: Policy;
  if (repairPaths) {
    if (template.position === 'test' || template.position === 'review' || template.writablePaths)
      throw new RdError(ErrorCodes.unauthorized_action, '自动修复需要开发岗位');
    policy = { position:'repair', writablePaths:repairPaths, ceiling:['read_code','edit_code','run_tests'] };
  } else if (template.position === 'test' || template.position === 'review') {
    policy = { position: template.position, writablePaths: template.writablePaths ?? null, ceiling: template.capabilityCeiling };
  } else return;
  store.database.run('INSERT INTO task_positions VALUES(?,?,?,?)', taskId, manifest.revisionId, manifest.bundleHash, JSON.stringify(policy));
}

export function taskPosition(store: Store, task: TaskRow): Policy | undefined {
  const row = store.database.get<{revision_id: string; bundle_hash: string; policy_json: string}>('SELECT * FROM task_positions WHERE task_id=?', task.id);
  if (!row) {
    const employee = store.mustEmployee(task.employee_id);
    if ((task.source_kind === 'task_card' && JSON.parse(task.source_ref_json).intakeRef?.repairPaths) ||
        employee.template_id === 'test-engineer' || (employee.template_id === 'review-engineer' && task.revision_id &&
        store.database.get<{ template_version: string }>('SELECT template_version FROM employee_revisions WHERE id=?', task.revision_id)?.template_version === '1.1.0'))
      throw new RdError(ErrorCodes.unauthorized_action, '缺少冻结的岗位权限');
    return;
  }
  const binding = JSON.parse(task.runtime_binding_json ?? 'null') as { bundleHash: string; revisionId: string } | null;
  if (binding?.bundleHash !== row.bundle_hash || binding.revisionId !== row.revision_id || task.revision_id !== row.revision_id)
    throw new RdError(ErrorCodes.unauthorized_action, '岗位授权与冻结修订不一致');
  return Policy.parse(JSON.parse(row.policy_json));
}

export function assertPositionPaths(role: (Pick<Policy,'writablePaths'> & Partial<Pick<Policy,'position'>>) | undefined, paths: readonly string[]) {
  if (role?.writablePaths && paths.some(path => !pathPatternWithin(path, role.writablePaths!)))
    throw new RdError(ErrorCodes.unauthorized_action, role.position === 'repair' ? '写入路径超出自动修复授权范围' : '岗位只允许写入测试路径');
}

export function checkPositionCandidate(patterns: readonly string[] | undefined, repo: string, home: string, base: string, candidate?: string) {
  if (!patterns) return;
  const sha = candidate ?? gitOk(repo, ['rev-parse','HEAD'], home);
  const changes = changedRepositoryPaths(repo, home, base, sha);
  if (changes.some(path => !patterns.some(pattern => matchGlob(path, pattern))))
    throw new RdError(ErrorCodes.unauthorized_action, '候选包含岗位授权范围以外的文件');
}
