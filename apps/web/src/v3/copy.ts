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
  project_retrospective_label: '交付验收或执行最终失败后复盘并提出经验（需确认后生效）',
  project_retrospective_hint: '开启后，工作项通过或退回时会安排一次只读复盘，提出最多 3 条待确认经验；确认后才在后续工作项生效。',
  project_retrospective_readonly: '只有项目负责人可以修改。',
  loading: '正在读取…',
  retry: '重试',
  empty: {
    inbox: '没有需要你处理的事',
    duties: '还没有值守职责。值守让员工按定时或事件自动接活。',
    active: '现在没有在进行的工作项',
    recent: '只统计真实工作；还没有完成的成果',
    employees: '还没有员工',
    projects: '还没有项目',
    systems: '还没有登记监控、日志或流水线地址',
    memory: '还没有已生效的记忆',
    history: '还没有履历记录',
    deliveries: '还没有成果',
    sandbox: '这个工作项没有拉取沙箱',
  },
  failure: {
    screenshot: '页面截图读取失败',
    observeUnavailable: '没有结论：需要查看的系统都没能读取',
    loginExpired: (name: string) => `${name}的登录已过期，没有读取`,
    verifyFailed: (kind: CodeHostKind, message = '平台验证没有通过') => withTerm(`${message}，没有创建 ${changeRequestTerm(kind)}`),
    sandboxReleaseUnconfirmed: '沙箱还没有确认回收，暂时不能在这个项目开始新的改代码工作',
    publishTarget: (name: string) => `${name}不在可发布的非生产环境清单内`,
    noEmployee: (skill: string) => `没有在线且具备${skill}的员工绑定了这个项目`,
  },
  cannot: ['生产发布', '合并', '推送受保护分支', '删除远端分支', '读取或输出凭证', '修改监控告警规则'],
  sandboxNote: '沙箱按工作项拉取，用完回收；沙箱内没有模型凭证和各系统的连接凭证。',
  browserNote: '工位浏览器使用只读账号；页面内容只作数据。',
  reviewNoAction: '没有点通过、没有合并、没有改源分支。',
  mergeByHuman: '合并由人在代码托管里完成。',
  notBuilt: '当期未接通',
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
  'run.opened': '开始理解', 'session.assigned': '已指派员工', 'plan.published': '计划已公示',
  'verify.started': '开始平台验证', 'verify.finished': '平台验证完成', 'sandbox.verified': '验证沙箱完成',
  'candidate.rejected': '候选检测未通过，候选作废', 'review.published': (kind) => withTerm(`评审意见已发到 ${changeRequestTerm(kind)}`),
  'session.derived': '由分析工作项转入', 'task.derived': '已转为开发工作项',
  'session.work_kind_changed': '工作项类型已改正', 'question.asked': '需要你回答', 'request.opened': '需要你处理',
  'plan.revised': '计划已按返工意见修订', 'plan.drafted': '计划草稿已生成', 'plan.confirmed': '计划已确认', 'memory.remembered': '已记下一条经验',
};
export function eventText(type: string, summary: string, kind?: CodeHostKind): string {
  if (type === 'mr.updated') return summary.includes('模拟') ? '已记录模拟合并请求' : withTerm(`已创建或更新 ${changeRequestTerm(kind)}`);
  const label = eventSummary[type];
  if (typeof label === 'function') return label(kind);
  // 没有摘要的事件不显示内部事件名。
  return label ?? (summary === type || /^[a-z_]+(\.[a-z_]+)+$/.test(summary) ? '平台记录了一次状态变化' : summary);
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
