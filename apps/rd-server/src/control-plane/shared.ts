import { loadEmployeeConfiguration, type CompiledEmployeeConfiguration } from '../agent-config';
import {
  EmployeeSkill, EnvironmentDefinition, AgentCapability, KnowledgeBinding, type Budget,
} from '@starmeta-ai/contracts/rd';
import type { ReviewProjectSnapshot } from '../review-target';
import type { EmployeeRow, ProjectRow, TaskRow } from '../store';
import type { ControlPlaneDeps } from './deps';

export function projectKnowledge(settingsJson: string): KnowledgeBinding | null {
  try {
    const raw = (JSON.parse(settingsJson) as { knowledge?: unknown }).knowledge;
    const parsed = KnowledgeBinding.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function budgetOf(task: TaskRow): Budget & { maxModelCostMilli?: number } {
  return JSON.parse(task.budget_json) as Budget & { maxModelCostMilli?: number };
}

/** `external_ops.result_json` 中的发布核对记录（只在 waiting/publish 期间存在）。 */
export interface PublishReconcileRecord {
  operation: string;
  reconcile: { attempts: number; nextAt: string | null; lastCheckedAt: string | null; autoExhausted: boolean };
}

export function publishReconcileRecord(resultJson: string | null): PublishReconcileRecord {
  try {
    const parsed = resultJson ? JSON.parse(resultJson) as { operation?: unknown; reconcile?: Partial<PublishReconcileRecord['reconcile']> } : {};
    const reconcile = parsed.reconcile ?? {};
    return {
      operation: typeof parsed.operation === 'string' ? parsed.operation : 'publish',
      reconcile: {
        attempts: typeof reconcile.attempts === 'number' && Number.isFinite(reconcile.attempts) ? reconcile.attempts : 0,
        nextAt: typeof reconcile.nextAt === 'string' ? reconcile.nextAt : null,
        lastCheckedAt: typeof reconcile.lastCheckedAt === 'string' ? reconcile.lastCheckedAt : null,
        autoExhausted: reconcile.autoExhausted === true,
      },
    };
  } catch { return { operation: 'publish', reconcile: { attempts: 0, nextAt: null, lastCheckedAt: null, autoExhausted: false } }; }
}

export function caps(ready: boolean, projectBound: boolean) {
  const code = ready && projectBound ? 'ready' : 'missing';
  return { readCode: ready ? 'ready' : 'missing', editCode: code, runTests: code, deliverMr: code };
}

/** 员工能力范围（v3）；空值或无法解析时按 v2 的“整模板上限”处理，避免意外扩权或崩溃。 */
export function parseEmployeeSkills(skillsJson: string | null | undefined): EmployeeSkill[] {
  if (!skillsJson) return [];
  try {
    const parsed: unknown = JSON.parse(skillsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is EmployeeSkill => typeof value === 'string' && EmployeeSkill.safeParse(value).success);
  } catch {
    return [];
  }
}

export function projectSnapshot(deps: ControlPlaneDeps, task: TaskRow): ReviewProjectSnapshot {
  return task.project_snapshot_json ? JSON.parse(task.project_snapshot_json) as ReviewProjectSnapshot : deps.store.mustProject(task.project_id);
}

export async function configuration(deps: ControlPlaneDeps, employee: EmployeeRow): Promise<CompiledEmployeeConfiguration | null> {
  const revision = employee.active_revision_id ? deps.store.revision(employee.active_revision_id) : undefined;
  if (!revision?.bundle_path) return null;
  const loaded = await loadEmployeeConfiguration(revision.bundle_path);
  deps.configurations.set(employee.id, loaded);
  return loaded;
}

/**
 * Model readiness must match the fields `modelConfigFromEnv` requires (base URL + model name).
 * An API key is optional: routes without authentication are still usable. Never infer readiness
 * from key presence alone, and share this predicate across setup and employee readiness checks.
 */
export function modelRouteConfigured(deps: ControlPlaneDeps): boolean {
  return deps.view.model?.baseConfigured === true && Boolean(deps.view.model.name);
}

export function environment(deps: ControlPlaneDeps): EnvironmentDefinition {
  return EnvironmentDefinition.parse(deps.store.getSetting('environment_local') ?? { schemaVersion: 1, environmentId: 'env_local', version: 1,
    executor: 'local', profileVersion: '1.0.0', modelRouteRef: 'default', capabilities: [...AgentCapability.options], dependencyPolicy: 'approved_commands', protectedPaths: ['.git/**'] });
}

export function reviewCommentsOpKey(taskId: string, deliveryVersion: number): string {
  return `review_comments:${taskId}:v${deliveryVersion}`;
}

export function sandboxEgress(project: ProjectRow): string[] {
  const settings = JSON.parse(project.settings_json) as { egress?: unknown };
  return Array.isArray(settings.egress) ? settings.egress.filter((value): value is string => typeof value === 'string') : [];
}

export function killSwitch(deps: ControlPlaneDeps): boolean {
  return deps.store.getSetting('kill_switch') === true;
}
