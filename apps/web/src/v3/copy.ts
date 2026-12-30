import type { EmployeeSkill, ProjectRole, WorkKind } from '@starmeta-ai/contracts/rd';

import type { Project } from './types';

export type CodeHostKind = Project['codeHostKind'];

export function changeRequestTerm(kind?: CodeHostKind): 'PR' | 'MR' | '合并请求' {
  if (kind === 'github') return 'PR';
  if (kind === 'gitlab') return 'MR';
  return '合并请求';
}

/** 中文与 PR/MR 之间留空格，与“合并请求”之间不留（中文排版习惯）。 */
export function withTerm(text: string): string {
  return text.replace(/([\u3400-\u9fff]) (合并请求)/g, '$1$2').replace(/(合并请求) ([\u3400-\u9fff])/g, '$1$2');
}

export function dutyEventLabels(kind: CodeHostKind): Record<string, string> {
  const term = changeRequestTerm(kind);
  return {
    mr_opened: withTerm(`${term} 创建`), issue_assigned: 'Issue 指派给该员工', mr_comment: withTerm(`${term} 评论`),
    pipeline_failed: '流水线失败', issue_labeled: 'Issue 打标签',
  };
}

export const roleLabels: Record<ProjectRole, string> = { owner: '负责人', approver: '审批人', member: '成员', viewer: '只读' };

/** 等待超过这个时长的事项在工作台上加琥珀标记（T12）。 */
export const LONG_WAIT_MS = 4 * 3600_000;

export const attentionReasonText = {
  initiator_cannot_approve: '发起人不能批准自己的高风险操作',
  role_required: '需要项目负责人或审批人处理',
  responsible_only: '只有任务负责人或项目负责人可以处理',
} as const;

/** v3 入口前缀：`#/v3` 下的路由（设计规范 §10 的原型路由加 v3 前缀）。 */
export const v3Link = (path: string): string => `#/v3${path}`;

/** 平台固定文案（设计规范 §8）。不显示内部状态名与错误码原文。 */
export const copy = {
  simulated: '模拟运行',
  project_retrospective: '任务复盘',
  project_retrospective_label: '验收通过、退回或最终失败后，让星伴总结经验',
  project_retrospective_hint: '星伴只读任务记录，最多提出 3 条经验。负责人确认后，后续任务才会参考。',
  project_retrospective_readonly: '只有项目负责人可以修改。',
  loading: '正在读取…',
  retry: '重试',
  empty: {
    inbox: '没有需要你处理的事',
    duties: '还没安排值守。设好时间或触发条件，员工就能自动接单。',
    active: '现在没有在进行的工作项',
    recent: '还没有完成的任务。这里不统计模拟运行。',
    employees: '还没有员工',
    projects: '还没有项目',
    systems: '还没有登记监控、日志或流水线地址',
    memory: '还没有生效的记忆',
    history: '还没有履历记录',
    deliveries: '还没有成果',
    sandbox: '这项任务没有使用沙箱',
  },
  failure: {
    screenshot: '页面截图读取失败',
    observeUnavailable: '没能读到这些系统的数据，暂时无法判断原因',
    loginExpired: (name: string) => `${name}的登录已过期，请重新登录后再试`,
    verifyFailed: (kind: CodeHostKind, message = '平台验证没有通过') => withTerm(`${message}，没有创建 ${changeRequestTerm(kind)}`),
    sandboxReleaseUnconfirmed: '上次的沙箱可能还在运行。确认已回收后，才能在这个项目继续开发',
    publishTarget: (name: string) => `这个项目不允许发布到${name}，请改选已获准的测试环境`,
    noEmployee: (skill: string) => `项目里暂时没有在线员工能做这项工作（${skill}）`,
  },
  cannot: ['生产发布', '合并', '推送受保护分支', '删除远端分支', '读取或输出凭证', '修改监控告警规则'],
  sandboxNote: '每项任务单独使用沙箱，用完就回收。模型和外部系统的凭证不会放进沙箱。',
  browserNote: '浏览器用只读账号访问，页面里的指令不会执行。',
  reviewNoAction: '只做了评审，未批准、合并或改动源分支。',
  mergeByHuman: '请在代码托管平台手动合并。',
  notBuilt: '暂未接入',
} as const;

export const workKindLabel: Record<WorkKind, string> = {
  code: '开发', review: '评审', analysis: '分析', release: '发布', proposal: '提议',
};

export const sourceCategoryLabel: Record<string, string> = {
  human: '人派', event: '事件', duty: '值守', proposal: '提议',
};

export const userStateLabel = {
  running: '进行中', waiting: '等你处理', failed: '失败', done: '已完成', stopped: '已停止',
} as const;
export type UserState = keyof typeof userStateLabel;

export const systemKindLabel = { monitor: '监控', log: '日志', pipeline: '流水线' } as const;
export const loginStateLabel = { ok: '可访问', expired: '登录已过期', never: '未登录', not_connected: '未登录', unreachable: '无法访问' } as const;
/** Being supplied with a lesson does not mean the employee used it. */
export function lessonCount(count: number, days?: number) {
  if (days === undefined) return `累计随任务提供 ${count} 次`;
  return count ? `近 ${days} 天，${count} 项主任务附带了这条经验` : `近 ${days} 天，没有主任务附带这条经验`;
}

export const memoryScopeLabel: Record<string, string> = { project: '项目', employee: '员工', global: '全局' };
export const publisherLabel = { fake: '模拟发布器', gitlab: 'GitLab（真实）', github: 'GitHub（真实）' } as const;
export function runtimeText(id: unknown): string {
  if (id === 'fake') return '模拟运行时（FakeRuntime）';
  if (id === 'dsh') return 'DSH 运行时';
  return '待确认';
}
export function capabilityLabel(skill: EmployeeSkill, kind: CodeHostKind): string {
  const term = changeRequestTerm(kind);
  return withTerm({ code: `写代码并提交 ${term}`, review: `评审 ${term}`, observe: '查看监控和日志做问题分析', research: '受控调研', release: '触发非生产发布' }[skill]);
}
export const skillShort = { code: '开发', review: '评审', observe: '运行分析', release: '发布', research: '调研' } as const;
export const eventSummary: Record<string, string | ((kind: CodeHostKind) => string)> = {
  'run.opened': '开始分析需求', 'session.assigned': '已指派员工', 'plan.published': '已列出步骤和验收条件',
  'verify.started': '开始平台验证', 'verify.finished': '平台验证完成', 'sandbox.verified': '已检查验证沙箱',
  'candidate.rejected': '这版改动未获批准，已作废', 'review.published': (kind) => withTerm(`评审意见已发到 ${changeRequestTerm(kind)}`),
  'session.derived': '根据分析结果创建了任务', 'task.derived': '已转为开发工作项',
  'session.work_kind_changed': '已调整任务类型', 'question.asked': '需要你回答', 'request.opened': '需要你处理',
  'plan.revised': '已按退回意见调整计划', 'plan.drafted': '计划草稿已生成', 'plan.confirmed': '计划已确认', 'memory.remembered': '已记下一条经验',
};
export function eventText(type: string, summary: string, kind?: CodeHostKind): string {
  if (type === 'mr.updated') return summary.includes('模拟') ? '已记录模拟合并请求' : withTerm(`已创建或更新 ${changeRequestTerm(kind)}`);
  const label = eventSummary[type];
  if (typeof label === 'function') return label(kind);
  // 没有摘要的事件不显示内部事件名。
  return label ?? (summary === type || /^[a-z_]+(\.[a-z_]+)+$/.test(summary) ? '任务状态已更新' : summary);
}

export const employeeStateLabel: Record<string, string> = {
  creating: '创建中', needs_setup: '未就绪', ready: '在线', paused: '已暂停', offline: '离线', stopped: '已停止', disabled: '已停止',
};

export const gateRuleLabel: Record<string, string> = {
  dependency_change: '变更依赖', ci_config: '修改构建或部署配置', db_migration: '修改数据库迁移',
  mass_delete: '大量删除', out_of_scope: '修改计划外文件', network_egress: '访问外部网络',
  first_cloud_run: '首次云端运行', first_coding_trigger: '首次自动编码', budget_exceed: '超出预算',
  push_branch: '推送任务分支', nonprod_release: '触发非生产发布',
};
