import { z } from 'zod';
import type { EmployeeTemplate } from './configuration';
import { hasTestIntent } from './workitem';
import { AgentCapability } from './configuration';
import { requiredSkillOf } from './workitem';
import type { WorkKind } from './workitem';
import type { TaskKind } from './schemas';
import { RunnerPreference } from './session';
import type { EmployeeState } from './states';

export const EmployeeColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const EmployeeSkill = z.enum(['code', 'review', 'observe', 'release', 'research']);
export type EmployeeSkill = z.infer<typeof EmployeeSkill>;

/** 能力范围 → 权限上限。read_code 始终包含。 */
export const SKILL_CAPABILITIES: Record<EmployeeSkill, AgentCapability[]> = {
  code: ['edit_code', 'run_tests', 'publish_branch', 'create_mr'],
  review: ['submit_report', 'comment_mr'],
  observe: ['submit_report', 'observe_systems'],
  release: ['trigger_pipeline'],
  research: ['web_research'],
};

/**
 * 自动指派时用来判断“能否接这类工作项”的代表能力。评审用 `comment_mr` 与只读分析区分开；
 * v2 的 `taskKind` 入参仍按原来的 `submit_report` / `edit_code` 判断。
 */
export const CAPABILITY_FOR_SKILL: Record<EmployeeSkill, AgentCapability> = {
  code: 'edit_code',
  review: 'comment_mr',
  observe: 'observe_systems',
  release: 'trigger_pipeline',
  research: 'web_research',
};

export function templateSkills(template: Pick<EmployeeTemplate, 'capabilityCeiling'>): EmployeeSkill[] {
  return EmployeeSkill.options.filter(skill => template.capabilityCeiling.includes(CAPABILITY_FOR_SKILL[skill]));
}
export function templatePosition(template: Pick<EmployeeTemplate,'position'>) { return template.position ?? 'engineer'; }

export function capabilitiesOf(skills: readonly EmployeeSkill[]): AgentCapability[] {
  const granted = new Set<AgentCapability>(['read_code']);
  for (const skill of skills) for (const capability of SKILL_CAPABILITIES[skill]) granted.add(capability);
  return AgentCapability.options.filter((capability) => granted.has(capability));
}

const SKILL_LABELS: Record<EmployeeSkill, string> = { code: '开发', review: '评审', observe: '运行分析', release: '发布', research: '受控调研' };

/** 侧栏分工标签（PRD FR-3.9）：一项显示简称，两项用“·”连接，三项及以上显示“综合”。 */
export function skillLabel(skills: readonly EmployeeSkill[]): string {
  const labels = EmployeeSkill.options.filter((skill) => skills.includes(skill)).map((skill) => SKILL_LABELS[skill]);
  if (labels.length === 0) return '未设定';
  return labels.length >= 3 ? '综合' : labels.join('·');
}

const uniqueSkills = (skills: readonly EmployeeSkill[]): boolean => new Set(skills).size === skills.length;
const uniqueProjectIds = (projectIds: readonly string[]): boolean => new Set(projectIds).size === projectIds.length;

export const CreateEmployeeV2Body = z.object({
  requestId: z.string().min(1), name: z.string().trim().min(1).max(40).refine((name) => !name.includes('@')),
  templateId: z.string().min(1), templateVersion: z.string().min(1).optional(),
  projectIds: z.array(z.string().min(1)).min(1).max(100),
  environmentId: z.string().min(1).optional(), defaultRunner: RunnerPreference.default('auto'),
  color: EmployeeColor.optional(), bio: z.string().max(200).optional(),
}).strict().refine((value) => new Set(value.projectIds).size === value.projectIds.length, { path: ['projectIds'], message: 'Project IDs must be unique' });
export type CreateEmployeeV2Body = z.infer<typeof CreateEmployeeV2Body>;

/** v3：员工直接设定职责文字与能力范围；岗位模板只作为上限，不再要求选模板。 */
export const CreateEmployeeV3Body = z.object({
  requestId: z.string().min(1),
  templateId: z.string().min(1).max(120).optional(),
  templateVersion: z.string().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(40).refine((name) => !name.includes('@')),
  responsibility: z.string().trim().max(200).default(''),
  skills: z.array(EmployeeSkill).min(1).refine(uniqueSkills, { path: ['skills'], message: 'Skills must be unique' }),
  projectIds: z.array(z.string().min(1)).max(100).refine(uniqueProjectIds, { path: ['projectIds'], message: 'Project IDs must be unique' }).default([]),
}).strict();
export type CreateEmployeeV3Body = z.infer<typeof CreateEmployeeV3Body>;

export const EmployeeProjectChange = z.strictObject({ expectedVersion: z.number().int().positive() });
export type EmployeeProjectChange = z.infer<typeof EmployeeProjectChange>;
export const EmployeeAccess = z.object({
  ownership: z.enum(['mine', 'shared', 'legacy']),
  canManage: z.boolean(),
  canChat: z.boolean(),
  projectReadiness: z.array(z.object({
    projectId: z.string().min(1),
    status: z.enum(['ready', 'needs_setup', 'suspended']),
    message: z.string(),
  })),
});
export type EmployeeAccess = z.infer<typeof EmployeeAccess>;

export const OnboardingRequest = z.strictObject({ projectId: z.string().min(1).max(160), requestId: z.uuid() });
export const ONBOARDING_GOAL = '上岗体检：只读检查项目结构和约定，列出可核对的测试证据及缺口。不运行命令、不改文件。';
/** Only the fixed onboarding report accepts either skill. Normal analysis and design retain their own requirements. */
export const ONBOARDING_SKILLS: readonly EmployeeSkill[] = ['review', 'observe'];

export const UpdateEmployeeSkillsBody = z.object({
  expectedVersion: z.number().int().positive(),
  skills: z.array(EmployeeSkill).min(1).refine(uniqueSkills, { path: ['skills'], message: 'Skills must be unique' }),
}).strict();
export type UpdateEmployeeSkillsBody = z.infer<typeof UpdateEmployeeSkillsBody>;

const boundary = (char: string | undefined): boolean => char === undefined || /[\s\p{P}\p{S}]/u.test(char);
export function parseMention(goal: string, names: string[]): { name: string; goalWithoutMention: string } | null {
  const matches: { name: string; index: number }[] = [];
  for (const name of names) {
    if (!name) continue;
    const token = `@${name}`;
    let index = goal.indexOf(token);
    while (index !== -1) {
      if (boundary(index === 0 ? undefined : goal[index - 1]) && boundary(goal[index + token.length])) matches.push({ name, index });
      index = goal.indexOf(token, index + 1);
    }
  }
  matches.sort((a, b) => b.name.length - a.name.length || a.index - b.index);
  const match = matches[0];
  return match ? { name: match.name, goalWithoutMention: (goal.slice(0, match.index) + goal.slice(match.index + match.name.length + 1)).trim() } : null;
}
type Assignee = { id: string; name: string; state: EmployeeState; projectIds: string[]; capabilityCeiling: AgentCapability[]; position?: 'engineer' | 'test' | 'review' };
/**
 * v3 按 `workKind` 判断能力（未给时保持 v2 的 `taskKind` 行为）；并列时取进行中
 * 工作项最少的，再按名字和 id 稳定排序。
 */
export function resolveAssignee(input: {
  goal: string; intentText?: string; explicitEmployeeId?: string; projectId: string; taskKind: TaskKind;
  codeOnlyAnalysis?: boolean; workKind?: WorkKind; activeCount?: (employeeId: string) => number; employees: Assignee[];
}): { ok: true; employeeId: string; via: 'explicit' | 'mention' | 'auto'; reassignedFrom?: string; reassignReason?: 'not_bound' | 'kind_mismatch' | 'not_ready' } |
  { ok: false; reason: 'no_eligible_employee' | 'unknown_employee' } {
  const reason = (employee: Assignee): 'not_ready' | 'not_bound' | 'kind_mismatch' | null => {
    if (employee.state !== 'ready') return 'not_ready';
    if (!employee.projectIds.includes(input.projectId)) return 'not_bound';
    if (input.workKind === 'analysis' && input.codeOnlyAnalysis) {
      return employee.capabilityCeiling.includes('read_code') && employee.capabilityCeiling.includes('submit_report') ? null : 'kind_mismatch';
    }
    const requiredCapability = input.workKind === undefined
      ? input.taskKind === 'review' ? 'submit_report' : 'edit_code'
      : CAPABILITY_FOR_SKILL[requiredSkillOf(input.workKind)];
    if (!employee.capabilityCeiling.includes(requiredCapability)) return 'kind_mismatch';
    return null;
  };
  const activeCount = (employee: Assignee): number => input.workKind === undefined ? 0 : input.activeCount?.(employee.id) ?? 0;
  const mention = input.explicitEmployeeId ? null : parseMention(input.goal, input.employees.map((employee) => employee.name));
  const requested = input.explicitEmployeeId ? input.employees.find((employee) => employee.id === input.explicitEmployeeId)
    : mention ? input.employees.find((employee) => employee.name === mention.name) : undefined;
  if (input.explicitEmployeeId && !requested) return { ok: false, reason: 'unknown_employee' };
  if (requested && !reason(requested)) return { ok: true, employeeId: requested.id, via: input.explicitEmployeeId ? 'explicit' : 'mention' };
  const coding = input.workKind === 'code' || (!input.workKind && input.taskKind === 'coding');
  const testing = coding && hasTestIntent(input.intentText ?? input.goal);
  const preferred = (e: Assignee) => Number((testing && e.position === 'test') || (input.workKind === 'review' && e.position === 'review'));
  const eligible = input.employees.filter(employee => !reason(employee) && (!coding || testing || employee.position !== 'test'))
    .sort((a, b) => preferred(b) - preferred(a) || activeCount(a) - activeCount(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))[0];
  if (!eligible) return { ok: false, reason: 'no_eligible_employee' };
  const reassignReason = requested ? reason(requested) : null;
  return requested && reassignReason
    ? { ok: true, employeeId: eligible.id, via: 'auto', reassignedFrom: requested.id, reassignReason }
    : { ok: true, employeeId: eligible.id, via: 'auto' };
}
