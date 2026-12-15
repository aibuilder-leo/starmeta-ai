import { join } from 'node:path';
import { EmployeeSkillProposal, ErrorCodes, RdError, requestHash, type SkillDecision, type SkillReview } from '@starmeta-ai/contracts/rd';
import { compileEmployeeConfiguration, loadEmployeeConfiguration } from '../agent-config';
import type { ControlPlaneDeps } from './deps';
import { parseEmployeeSkills } from './shared';

function revision(deps: ControlPlaneDeps, id: string, ref: string | null) {
  const row = ref && deps.store.revision(ref);
  if (!row || row.employee_id !== id || !row.bundle_path) throw new RdError(ErrorCodes.not_ready, '配置版本不可用');
  return { ...row, bundle_path: row.bundle_path };
}

function previous(deps: ControlPlaneDeps, id: string, active: string) {
  return deps.store.database.get<{ previous_id: string }>("SELECT previous_id FROM employee_skill_decisions WHERE employee_id=? AND adopted_id=? AND action='adopt'", id, active);
}

// Skill adoption can be followed by capability or profile edits. Rebuild from the current frozen
// revision instead of rolling those edits back. Historical bundles and decisions remain immutable.
export async function prepareCleanEmployeeRevision(deps: ControlPlaneDeps, id: string) {
  const { store } = deps;
  if (!store.database.get("SELECT 1 FROM employee_skill_decisions WHERE employee_id=? AND action='adopt'", id)) return;
  const employee = store.mustEmployee(id);
  const active = revision(deps, id, employee.active_revision_id);
  const base = await loadEmployeeConfiguration(active.bundle_path);
  if (base.manifest.employeeId !== id || base.manifest.revisionId !== active.id || base.manifest.bundleHash !== active.files_sha256)
    throw new RdError(ErrorCodes.conflict, '配置完整性校验未通过');
  if (!base.skills.some(skill => skill.manifest.source === 'employee-private')) return;
  const revisionId = store.reserveRevision(id);
  const clean = await compileEmployeeConfiguration({
    employeeId: id, revisionId, baseBundlePath: base.bundlePath, omitPrivateSkills: true,
    ...base.employee, outputRoot: join(deps.workspace.dataDir, 'employee-configs'),
  });
  if (store.mustEmployee(id).version !== employee.version) throw new RdError(ErrorCodes.version_conflict, '员工配置已变化，请刷新');
  store.completeRevision(revisionId, { templateVersion: clean.manifest.templateVersion,
    bundlePath: clean.bundlePath, hash: clean.manifest.bundleHash, manifest: clean.manifest });
  // The caller commits active_revision_id together with the assignment, then updates the cache.
  return { revisionId, configuration: clean, activate: () => { deps.configurations.set(id, clean); } };
}

// Never propagate one project's notes into a shared employee's bundle.
export function skillReview(deps: ControlPlaneDeps, id: string, owner: (project: string) => string): SkillReview {
  const projects = deps.store.employeeProjects(id);
  if (projects.length !== 1 || !deps.store.activeEmployeeProjects(id).includes(projects[0]!))
    throw new RdError(ErrorCodes.not_found, '仅专属员工可将项目经验编入配置');
  owner(projects[0]!);
  const employee = deps.store.mustEmployee(id);
  const active = revision(deps, id, employee.active_revision_id);
  const proposals: EmployeeSkillProposal[] = [];
  const rows = deps.store.database.all<{ id: string; text: string; revision: number; task: string }>(
    "SELECT m.id,m.text,m.revision,t.id AS task FROM memories m JOIN tasks t ON t.id=m.source_session_id AND t.employee_id=m.scope_ref " +
    "WHERE m.scope='employee' AND m.scope_ref=? AND m.state='active' AND m.purge_pending=0 " +
    `AND ${deps.store.knowledge.employeeMemoryProjectFilter()} ` +
    "AND NOT EXISTS (SELECT 1 FROM employee_skill_decisions d WHERE d.employee_id=m.scope_ref AND d.proposal_id=m.id||':'||m.revision) " +
    "ORDER BY m.updated_at DESC LIMIT 20", id, projects[0]!);
  for (const row of rows) {
    const proposal = EmployeeSkillProposal.safeParse({ id: row.id + ':' + row.revision, title: row.text.slice(0,60),
      rationale: '来自已生效的任务经验。采纳后作为员工专属技能，供新任务参考。', evidence: row.task,
      skillDraft: { skillId: 'learned-' + requestHash([row.id,row.revision]).slice(-24), entrypoint: row.text, requiredCapabilities: [] } });
    if (proposal.success) proposals.push(proposal.data);
  }
  return { version: employee.version, revision: active.rev, proposals, canRollback: Boolean(previous(deps,id,active.id)) };
}

export async function decideSkill(deps: ControlPlaneDeps, id: string, input: SkillDecision, owner: (project: string) => string) {
  const { store } = deps;
  const validate = () => {
    const review = skillReview(deps, id, owner);
    if (review.version !== input.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已经变更，请刷新');
    if (input.action === 'rollback') {
      if (!review.canRollback) throw new RdError(ErrorCodes.conflict, '当前修订不支持回退');
      return;
    }
    const proposal = review.proposals.find(item => item.id === input.proposalId);
    if (!proposal) throw new RdError(ErrorCodes.conflict, '提议已处理或来源已变更');
    return proposal;
  };
  const proposal = validate();
  const employee = store.mustEmployee(id);
  const active = revision(deps, id, employee.active_revision_id);
  const source = input.action === 'rollback' ? revision(deps, id, previous(deps,id,active.id)!.previous_id) : active;
  const base = await loadEmployeeConfiguration(source.bundle_path);
  if (base.manifest.employeeId !== id || base.manifest.revisionId !== source.id || base.manifest.bundleHash !== source.files_sha256)
    throw new RdError(ErrorCodes.conflict, '配置完整性校验未通过');
  const target = input.action !== 'adopt' ? base : await compileEmployeeConfiguration({ employeeId: id, revisionId: store.reserveRevision(id),
    baseBundlePath: base.bundlePath, approvedSkill: proposal!.skillDraft, name: employee.name, scopeText: employee.scope_text,
    responsibility: employee.responsibility, skills: parseEmployeeSkills(employee.skills_json), outputRoot: join(deps.workspace.dataDir, 'employee-configs') });
  const manifest = target.manifest;
  store.database.tx(() => {
    if (JSON.stringify(validate()) !== JSON.stringify(proposal)) throw new RdError(ErrorCodes.version_conflict, '提议内容已变化');
    const actor = owner(store.employeeProjects(id)[0]!);
    if (input.action === 'adopt') store.completeRevision(manifest.revisionId, { templateVersion: manifest.templateVersion,
      bundlePath: target.bundlePath, hash: manifest.bundleHash, manifest });
    if (input.action === 'rollback') {
      store.database.run("UPDATE employee_skill_decisions SET action='rollback' WHERE adopted_id=? AND employee_id=?", active.id, id);
    } else {
      store.database.run('INSERT INTO employee_skill_decisions VALUES(?,?,?,?,?,?,?)', id, input.proposalId, active.id,
        input.action === 'adopt' ? manifest.revisionId : null, input.action, actor, new Date().toISOString());
    }
    if (input.action !== 'ignore') store.patchEmployee(id, input.expectedVersion, { active_revision_id: manifest.revisionId });
    store.audit(input.action === 'adopt' ? 'employee.skill_adopted' : 'employee.skill_' + input.action, '员工技能决定 ' + manifest.revisionId, { employeeId: id });
  });
  if (input.action !== 'ignore') deps.configurations.set(id,target);
  return skillReview(deps,id,owner);
}
