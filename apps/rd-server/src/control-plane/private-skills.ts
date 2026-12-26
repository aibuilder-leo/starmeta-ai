import { join } from 'node:path';
import { EmployeeSkillProposal, ErrorCodes, RdError, type SkillDecision, type SkillReview } from '@starmeta-ai/contracts/rd';
import { compileEmployeeConfiguration, loadEmployeeConfiguration, type CompiledEmployeeConfiguration } from '../agent-config';
import type { EmployeeRow } from '../store';
import { canReadEmployeeProject } from '../knowledge-access';
import type { ControlPlaneDeps } from './deps';
import { privateSkillId } from '../private-skill-lineage';
import { assertCurrentPrivateSkills, inactivePrivateSkillCount, inactivePrivateSkills,
  privateSkillProject, privateSkillSourceQuery } from './private-skill-sources';
import { parseEmployeeSkills } from './shared';

function revision(deps: ControlPlaneDeps, id: string, ref: string | null) {
  const row = ref && deps.store.revision(ref);
  if (!row || row.employee_id !== id || !row.bundle_path) throw new RdError(ErrorCodes.not_ready, '配置版本不可用');
  return { ...row, bundle_path: row.bundle_path };
}

type Approval = { previous_id: string; adopted_id: string };

function previous(deps: ControlPlaneDeps, id: string, active: string): Approval | undefined {
  const db = deps.store.database;
  const direct = db.get<Approval>("SELECT previous_id,adopted_id FROM employee_skill_decisions WHERE employee_id=? AND adopted_id=? AND action='adopt'", id, active);
  if (direct || !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='employee_skill_derivations'")) return direct;
  return db.get<Approval>(`SELECT d.previous_id,d.adopted_id FROM employee_skill_derivations s
    JOIN employee_skill_decisions d ON d.adopted_id=s.adopted_id AND d.action='adopt'
    JOIN employee_revisions r ON r.id=s.revision_id AND r.employee_id=d.employee_id
    WHERE d.employee_id=? AND s.revision_id=?`, id, active);
}

/** Carry only the newest surviving approval. A manual or unmarked revision ends the rollback chain. */
function preserveRollback(deps: ControlPlaneDeps, from: string, configuration: CompiledEmployeeConfiguration) {
  const retained = new Set(configuration.skills.filter(item => item.manifest.source === 'employee-private')
    .map(item => item.manifest.sourceRevision));
  if (!retained.size) return;
  const { employeeId, revisionId } = configuration.manifest;
  const visited = new Set<string>();
  let cursor = from;
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const approval = previous(deps, employeeId, cursor);
    if (!approval) return;
    if (retained.has(approval.adopted_id)) {
      deps.store.database.run('INSERT INTO employee_skill_derivations(revision_id,adopted_id) VALUES (?,?)', revisionId, approval.adopted_id);
      return;
    }
    cursor = approval.previous_id;
  }
  throw new RdError(ErrorCodes.conflict, '员工技能采纳记录异常');
}

/** Bind new work to a real immutable bundle. Editing the in-memory prompt alone would leave the original file in the sandbox. */
export async function prepareTaskSkills(deps: ControlPlaneDeps, employee: EmployeeRow, projectId: string,
  configuration: CompiledEmployeeConfiguration) {
  const { store } = deps;
  const active = revision(deps, employee.id, employee.active_revision_id);
  const manifest = configuration.manifest;
  if (manifest.employeeId !== employee.id || manifest.revisionId !== active.id || manifest.bundleHash !== active.files_sha256)
    throw new RdError(ErrorCodes.conflict, '配置完整性校验未通过');
  const inactive = inactivePrivateSkills(store, configuration, projectId);
  if (!inactive.size) return { employee, configuration };

  const revisionId = store.reserveRevision(employee.id);
  const clean = await compileEmployeeConfiguration({
    employeeId: employee.id, revisionId, ...configuration.employee, baseBundlePath: configuration.bundlePath,
    omitPrivateSkills: inactive, outputRoot: join(deps.workspace.dataDir, 'employee-configs'),
  });
  const updated = store.atomic(() => {
    const current = store.mustEmployee(employee.id);
    if (current.version !== employee.version || current.active_revision_id !== active.id ||
        !store.readyEmployeeProjects(employee.id).includes(projectId) || !canReadEmployeeProject(store.database, employee.id, projectId))
      throw new RdError(ErrorCodes.version_conflict, '员工配置或授权已变化，请重新选择');
    const stale = inactivePrivateSkills(store, configuration, projectId);
    if (inactive.size !== stale.size || [...inactive].some(id => !stale.has(id)))
      throw new RdError(ErrorCodes.version_conflict, '技能来源已变化，请重试');
    store.completeRevision(revisionId, { templateVersion: clean.manifest.templateVersion,
      bundlePath: clean.bundlePath, hash: clean.manifest.bundleHash, manifest: clean.manifest });
    assertCurrentPrivateSkills(store, clean, projectId);
    preserveRollback(deps, active.id, clean);
    const result = store.patchEmployee(employee.id, employee.version, { active_revision_id: revisionId });
    store.audit('employee.skill_retired', `移除 ${inactive.size} 项来源失效的员工技能，配置修订 ${revisionId}`, { employeeId: employee.id });
    return result;
  });
  deps.configurations.set(employee.id, clean);
  return { employee: updated, configuration: clean };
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
  const projectId = privateSkillProject(deps.store, id);
  if (!projectId)
    throw new RdError(ErrorCodes.not_found, '仅专属员工可将项目经验编入配置');
  owner(projectId);
  const employee = deps.store.mustEmployee(id);
  const active = revision(deps, id, employee.active_revision_id);
  const proposals: EmployeeSkillProposal[] = [];
  const rows = deps.store.database.all<{ id: string; text: string; revision: number; task: string }>(
    `SELECT m.id,m.text,m.revision,t.id AS task ${privateSkillSourceQuery(deps.store)}
      AND d.proposal_id IS NULL ORDER BY m.updated_at DESC LIMIT 20`, id, projectId);
  for (const row of rows) {
    const proposal = EmployeeSkillProposal.safeParse({ id: row.id + ':' + row.revision, title: row.text.slice(0,60),
      rationale: '来自已生效的任务经验。采纳后作为员工专属技能，供新任务参考。', evidence: row.task,
      sourceMemory: { projectId, memoryId: row.id, revision: row.revision },
      skillDraft: { skillId: privateSkillId(row.id, row.revision), entrypoint: row.text, requiredCapabilities: [] } });
    if (proposal.success) proposals.push(proposal.data);
  }
  return { version: employee.version, revision: active.rev, proposals, canRollback: Boolean(previous(deps,id,active.id)),
    inactiveCount: inactivePrivateSkillCount(deps.store, id, active.manifest_json) };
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
  const approval = input.action === 'rollback' ? previous(deps, id, active.id) : undefined;
  // Rebuild filtered revisions from the current bundle to preserve its permissions and prior exclusions.
  const derived = approval && approval.adopted_id !== active.id;
  const source = approval && !derived ? revision(deps, id, approval.previous_id) : active;
  const base = await loadEmployeeConfiguration(source.bundle_path);
  if (base.manifest.employeeId !== id || base.manifest.revisionId !== source.id || base.manifest.bundleHash !== source.files_sha256)
    throw new RdError(ErrorCodes.conflict, '配置完整性校验未通过');
  const omitPrivateSkills = inactivePrivateSkills(store, base);
  if (derived) {
    const retained = base.skills.filter(item => item.manifest.source === 'employee-private' && item.manifest.sourceRevision === approval.adopted_id);
    if (retained.length !== 1) throw new RdError(ErrorCodes.conflict, '技能与采纳记录不符，请刷新配置');
    omitPrivateSkills.add(retained[0]!.manifest.skillId);
  }
  // The previous adoption may itself have been revoked since this decision. Never revive it on rollback.
  const compile = input.action === 'adopt' || (input.action === 'rollback' && omitPrivateSkills.size > 0);
  const target = compile ? await compileEmployeeConfiguration({ employeeId: id, revisionId: store.reserveRevision(id),
    baseBundlePath: base.bundlePath, omitPrivateSkills, outputRoot: join(deps.workspace.dataDir, 'employee-configs'),
    ...(input.action === 'adopt' ? { approvedSkill: proposal!.skillDraft, name: employee.name, scopeText: employee.scope_text,
      responsibility: employee.responsibility, skills: parseEmployeeSkills(employee.skills_json) } : base.employee) }) : base;
  const manifest = target.manifest;
  store.database.tx(() => {
    if (JSON.stringify(validate()) !== JSON.stringify(proposal)) throw new RdError(ErrorCodes.version_conflict, '提议内容已变化');
    const actor = owner(store.employeeProjects(id)[0]!);
    if (compile) store.completeRevision(manifest.revisionId, { templateVersion: manifest.templateVersion,
      bundlePath: target.bundlePath, hash: manifest.bundleHash, manifest });
    if (input.action === 'rollback') {
      const latest = previous(deps, id, active.id);
      if (!approval || latest?.adopted_id !== approval.adopted_id || latest.previous_id !== approval.previous_id)
        throw new RdError(ErrorCodes.version_conflict, '技能采纳记录已变化，请刷新');
      store.database.run("UPDATE employee_skill_decisions SET action='rollback' WHERE adopted_id=? AND employee_id=?", approval.adopted_id, id);
      if (compile) preserveRollback(deps, approval.previous_id, target);
    } else {
      store.database.run('INSERT INTO employee_skill_decisions VALUES(?,?,?,?,?,?,?)', id, input.proposalId, active.id,
        input.action === 'adopt' ? manifest.revisionId : null, input.action, actor, new Date().toISOString());
    }
    if (input.action !== 'ignore') {
      assertCurrentPrivateSkills(store, target, store.employeeProjects(id)[0]!);
      store.patchEmployee(id, input.expectedVersion, { active_revision_id: manifest.revisionId });
    }
    store.audit(input.action === 'adopt' ? 'employee.skill_adopted' : 'employee.skill_' + input.action, '员工技能决定 ' + manifest.revisionId, { employeeId: id });
  });
  if (input.action !== 'ignore') deps.configurations.set(id,target);
  return skillReview(deps,id,owner);
}
