import { EmployeeRevisionManifest, ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { CompiledEmployeeConfiguration } from '../agent-config';
import { canReadEmployeeProject, trustedMemorySourceFilter } from '../knowledge-access';
import { privateSkillId } from '../private-skill-lineage';
import type { Store } from '../store';

export function privateSkillProject(store: Store, employeeId: string) {
  const projects = store.employeeProjects(employeeId);
  const project = projects[0];
  if (projects.length === 1 && project && store.mustEmployee(employeeId).state === 'ready' &&
      store.readyEmployeeProjects(employeeId).includes(project) && canReadEmployeeProject(store.database, employeeId, project)) return project;
}

/** Review and execution use the same exact revision, assignment and source policy. */
export function privateSkillSourceQuery(store: Store) {
  return `FROM memories m JOIN tasks t ON t.id=m.source_session_id AND t.employee_id=m.scope_ref
    JOIN memory_revisions r ON r.memory_id=m.id AND r.revision=m.revision AND r.scope=m.scope AND r.scope_ref=m.scope_ref AND r.text=m.text
    LEFT JOIN employee_skill_decisions d ON d.employee_id=m.scope_ref AND d.proposal_id=m.id||':'||m.revision
    WHERE m.scope='employee' AND m.scope_ref=? AND m.state='active' AND m.purge_pending=0
      AND ${store.knowledge.employeeMemoryProjectFilter()} AND ${trustedMemorySourceFilter(store.database)}`;
}

/** V1 bundles already pin the adopting revision in sourceRevision. A filename alone is never sufficient proof. */
function approved(store: Store, employeeId: string, projectId?: string) {
  const project = privateSkillProject(store, employeeId);
  const eligible = new Map<string, string>();
  if (!project || (projectId && projectId !== project)) return eligible;
  const rows = store.database.all<{ id: string; revision: number; adopted_id: string }>(
    `SELECT m.id,m.revision,d.adopted_id ${privateSkillSourceQuery(store)} AND d.action='adopt' AND d.adopted_id IS NOT NULL`,
    employeeId, project);
  for (const row of rows) eligible.set(privateSkillId(row.id, row.revision), row.adopted_id);
  return eligible;
}

export function inactivePrivateSkills(store: Store, config: CompiledEmployeeConfiguration, projectId?: string) {
  const derived = config.skills.filter(skill => skill.manifest.source === 'employee-private');
  const inactive = new Set<string>();
  if (!derived.length) return inactive;
  const eligible = approved(store, config.manifest.employeeId, projectId);
  for (const { manifest } of derived) {
    if (!manifest.sourceRevision || eligible.get(manifest.skillId) !== manifest.sourceRevision) inactive.add(manifest.skillId);
  }
  return inactive;
}

export function assertCurrentPrivateSkills(store: Store, config: CompiledEmployeeConfiguration, projectId: string) {
  if (inactivePrivateSkills(store, config, projectId).size)
    throw new RdError(ErrorCodes.version_conflict, '技能来源已变化，请重新创建任务或刷新配置');
}

/** Synchronous review is available even before the bundle cache is warmed on restart. */
export function inactivePrivateSkillCount(store: Store, employeeId: string, manifestJson: string | null) {
  if (!manifestJson) return 0;
  const manifest = EmployeeRevisionManifest.parse(JSON.parse(manifestJson));
  const eligible = approved(store, employeeId);
  return manifest.files.filter(({ relativePath }) => {
    const match = /^skills\/(learned-[a-f0-9]{24})\/SKILL\.md$/.exec(relativePath);
    return match && !eligible.has(match[1]!);
  }).length;
}
