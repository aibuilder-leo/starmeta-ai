import { acceptanceMappingIssues, type AcceptanceCheck } from '@starmeta-ai/contracts/rd';

const issueText: Record<'text_not_in_acceptance' | 'required_without_command' | 'unknown_command', string> = {
  text_not_in_acceptance: 'text 未逐字复制 acceptance 中的任何一项',
  required_without_command: 'required:true 但没有映射任何命令',
  unknown_command: 'commandIds 含平台未配置的命令',
};

/** Y1-2: when no command is configured, `required:true` cannot be satisfied at all. */
const COMMAND_RULE = '规则：acceptanceChecks[].text 必须逐字复制 acceptance 中对应的一项（不能改写、合并或新写）；required:true 的映射必须至少列出一个平台已配置的命令 id。请修正后重新提交计划。';
const NO_COMMAND_RULE = '规则：acceptanceChecks[].text 必须逐字复制 acceptance 中对应的一项（不能改写、合并或新写）。当前没有平台已配置的命令：请去掉该映射，或改为 required:false，由人工核对。';

/**
 * Actionable message for acceptance-mapping problems (OQ-RD12 / X4 fix). Returned to
 * the model through the tool error channel so it can correct the plan in the same turn;
 * the control-plane uses the same message for API-side rejections.
 */
export function acceptanceMappingProblem(
  acceptance: readonly string[],
  checks: readonly AcceptanceCheck[] | undefined,
  knownCommandIds?: readonly string[],
): string | null {
  const issues = acceptanceMappingIssues(acceptance, checks, knownCommandIds);
  if (!issues.length) return null;
  const detail = issues.slice(0, 8).map((issue) =>
    `acceptanceChecks[${issue.index}]（${issue.text.slice(0, 80)}）：${issueText[issue.kind]}${issue.commandId ? `（${issue.commandId}）` : ''}`).join('；');
  const more = issues.length > 8 ? `；另有 ${issues.length - 8} 项` : '';
  // Y1-2: a project/review with zero platform commands can never satisfy `required:true`.
  // Do not tell the model to list a configured command it cannot obtain; ask it to drop the
  // mapping or mark it required:false for human review instead of rejecting in a loop.
  const rule = knownCommandIds !== undefined && knownCommandIds.length === 0 ? NO_COMMAND_RULE : COMMAND_RULE;
  return `计划验收项与命令映射不一致：${detail}${more}。${rule}`;
}
