/** 审计动作的中文名；未登记的动作显示原值，悬停可见。 */
export const auditActionLabel: Record<string, string> = {
  'task.create': '派活', 'task.accept': '验收通过', 'task.rework': '退回返工', 'task.retry': '重试', 'task.resume': '继续',
  'task.pause': '暂停工作项', 'task.cancel': '结束工作项', 'task.confirm': '确认', 'task.work_kind': '改正类型', 'task.assign': '调整负责人',
  'task.verify_failed': '平台验证未通过', 'gate.decide': '处理闸门', 'gate.budget_stop': '预算停止', 'question.answer': '回答问题',
  'review.published': '发布评审意见', 'release.triggered': '触发非生产发布', 'publish.conflict': '发布冲突',
  'employee.create': '创建员工', 'employee.state': '员工状态', 'p1.employee_state': '员工状态（企业）', 'employee.skills': '能力范围',
  'kill_switch': '紧急停用', 'p1.kill_switch': '紧急停用（企业）', 'gate_policy.update': '闸门策略',
  'project.created': '接入项目', 'project.cloud': '云端运行', 'project.cloud_upload_ack': '确认代码检出', 'project.knowledge': '知识库绑定',
  'project.system.create': '登记系统', 'project.system.update': '修改系统', 'project.system.delete': '删除系统', 'project.deploy_targets': '发布环境清单',
  'member.claim': '登记负责人', 'memory.create': '新增记忆', 'memory.correct': '修正记忆', 'memory.purge': '清除记忆', 'memory.propose': '提议经验',
  'knowledge.retrieved': '知识检索', 'verify.runner': '验证执行单元', 'trigger.create': '新建职责', 'trigger.update': '修改职责', 'trigger.state': '职责启停',
  'trigger.auto_pause': '职责自动暂停', 'trigger.scheduler_error': '定时规则失败', 'proposal.accept': '采纳提议', 'proposal.reject': '不采纳提议',
  'backup.daily': '每日备份', 'backup.failed': '备份失败', 'backup.mirror_failed': '异地备份失败',
};

/** 常用筛选项：按出现频率与排查价值排序。 */
export const auditFilterActions = ['task.create', 'gate.decide', 'task.accept', 'task.rework', 'task.cancel', 'question.answer', 'employee.state',
  'p1.employee_state', 'kill_switch', 'p1.kill_switch', 'project.cloud_upload_ack', 'member.claim', 'backup.daily', 'backup.failed', 'backup.mirror_failed'];

const stateWords: Record<string, string> = {
  ready: '在线', paused: '已暂停', disabled: '已停用', offline: '离线', needs_setup: '未就绪', creating: '创建中', stopped: '已停止',
};
const knowledgeWords: Record<string, string> = { ready: '已检索', empty: '无命中', not_configured: '未配置知识库', disabled: '已关闭', unavailable: '知识库不可用' };

/** 旧记录里的内部状态值换成中文；新记录由服务端直接写中文。 */
export function auditSummaryText(summary: string): string {
  return summary.replace(/ → ([a-z_]+)$/, (match, state: string) => stateWords[state] ? `（${stateWords[state]}）` : match)
    .replace(/^员工状态 ([a-z_]+)$/, (match, state: string) => stateWords[state] ? `员工状态改为${stateWords[state]}` : match)
    .replace(/（([a-z_]+)，(\d+) 段）$/, (match, status: string, count: string) => knowledgeWords[status] ? `（${knowledgeWords[status]}，${count} 段）` : match);
}
