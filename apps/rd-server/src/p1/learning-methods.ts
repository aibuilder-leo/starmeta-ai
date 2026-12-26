import type { GrowthLearningDraft, GrowthLearningEvidence } from '@starmeta-ai/contracts/rd';
import type { LearningIssue } from './learning-sources';

type Scenario = {
  when: string; avoid: string; halt: string; action: string; proof: string; positive: string; negative: string; regression: string;
};

const excerpt = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trim();

// The issue label and task name remain quoted evidence. No task command, tool request or new permission is generated.
function scenario(issue: LearningIssue): Scenario {
  const example = excerpt(issue.example, 62);
  const topic = excerpt(issue.subject, 82);
  const context = topic + ' ' + example;
  if (/(重复|重传|幂等|去重|重放|二次提交)/u.test(context) && /(导入|提交|写入|创建|落库|新增)/u.test(context)) {
    const object = /订单|交易单/u.test(context) ? '订单' : '业务记录';
    return {
      when: `修改${object}的批量写入或重试流程，且业务明确要求重复提交不新增`,
      avoid: '只改样式、帮助或导出时跳过。允许重复创建或唯一性范围不清时先核实规则',
      halt: `若重复提交产生多份${object}、覆盖原有字段或导致合法新记录被拒绝`,
      action: '核对唯一键和隔离范围，依次提交有效输入、相同输入、不同的有效输入',
      proof: '比对最终记录和关键字段。重放不新增，合法新数据仍可正常写入',
      positive: `网络中断后重发原表格，库中出现两份${object}。修复后再提交另一份新表格`,
      negative: `只调整${object}列表表头样式，保留现有提交行为`,
      regression: `两条${object}内容相似但唯一键不同，在同一批次首次提交，两条都应保留`,
    };
  }
  if (/(纯空白|全空格|空输入|空字符串|空值|null 值|非空|边界输入)/iu.test(context)) {
    return {
      when: '涉及字段清理、必填校验或默认值处理，且需要区分空白和合法输入',
      avoid: '只修改字段标签或排版时跳过。是否允许空值不明确时先核实约定',
      halt: '若纯空白绕过必填校验，或合法值被误拒或截断',
      action: '分别构造空值、纯空白、前后有空白的有效值，核实每类输入的约定结果',
      proof: '对照实际返回值和保存结果，验证合法输入未被误拒或截断',
      positive: '复制一串制表符作为输入，再用带前后空格的有效文本提交，检查清理结果',
      negative: '只调整必填字段的提示颜色，不涉及校验或数据转换',
      regression: '提交中间含有空格的合法名称，核对保存结果不会误删内部空格',
    };
  }
  if (/(跨项目|跨租户|撤权|越权|成员可见|权限校验|只读限制)/u.test(context)) {
    return {
      when: '修改与身份、成员关系或项目归属相关的访问判定',
      avoid: '只修改权限说明的展示时跳过。缺少隔离测试身份时先报告阻塞',
      halt: '若出现越权、撤权后仍能读取数据，或有权成员的操作被误拒',
      action: '在授权夹具内用有权、无权和撤权后的测试身份分别核对同一操作',
      proof: '允许的操作成功，拒绝的操作不返回受限数据，也不产生写入或其他副作用',
      positive: '撤销一名合成项目成员的访问资格，检查原会话和新会话的资源可见性',
      negative: '只修正文档里对项目角色的拼写，保持权限策略不变',
      regression: '撤销一名成员后，另一名仍有权限的成员继续在原项目履行职责',
    };
  }
  if (/(兼容|破坏性变更|旧客户端|老版本|未保留旧字段)/u.test(context) && /(接口|字段|报文|契约|参数|响应|API)/iu.test(context)) {
    return {
      when: '调整接口字段、必填项、类型或默认值，且需要兼容已发布的调用方',
      avoid: '只改接口说明排版时跳过。尚未确定支持的版本范围时先向负责人核实',
      halt: '若仍受支持的旧版调用方失效，或兼容处理掩盖了非法输入',
      action: '对照已发布的请求与响应，分别准备旧版未传新字段、新版完整输入和非法类型',
      proof: '比对新旧调用方的实际结果和错误返回，旧格式继续可用，非法输入仍被拒绝',
      positive: '接口新增字段后，旧版调用方仍按原约定提交，请核查缺省行为和返回格式',
      negative: '只为接口文档补充目录与导航，不改变请求或响应',
      regression: '新版本已显式提交合法字段，确认不会被兼容逻辑覆盖为默认值',
    };
  }
  if (/(并发|竞态|覆盖更新|丢失更新|写冲突|乐观锁|过期版本)/u.test(context)) {
    return {
      when: '修改版本校验或共享数据的写入顺序，且多个调用方可能同时更新同一对象',
      avoid: '只改变只读展示时跳过。冲突处理策略未定义时先核实，禁止在真实数据上制造竞争',
      halt: '若旧版本覆盖已生效的改动，或不同对象的合法更新发生无关冲突',
      action: '在隔离夹具准备同一版本的两次更新，按相反顺序完成，再比较最新状态和返回结果',
      proof: '检查最终值、版本号和冲突提示，确认过期写入没有无声覆盖已生效的记录',
      positive: '两人从同一版本编辑同一条测试记录，后提交的是旧页面上的改动',
      negative: '只调整记录详情的显示顺序，保留原有写入流程',
      regression: '两人同时更新不同测试记录，合法更新均能生效，不发生无关冲突',
    };
  }
  if (/(超时重试|重试上限|失败重试|断点续|恢复执行|重试间隔)/u.test(context)) {
    return {
      when: '修改超时、重试、停止或恢复流程，且任务有可核对的重试边界',
      avoid: '只更新提示文案时跳过。未获授权时不得对真实服务制造故障',
      halt: '若达到重试上限仍在派发、主动停止无效，或恢复后重复执行副作用',
      action: '在隔离夹具分别模拟短暂失败后恢复、持续失败和用户主动停止',
      proof: '核对尝试次数、终态和副作用，确保恢复可继续、持续失败有上限、停止后不再派发',
      positive: '测试服务第一次超时第二次成功，另一路持续超时，检查两种最终结果',
      negative: '只替换重试提示框的图标，保留后台调度逻辑',
      regression: '任务首次尝试即成功，等待重试间隔后核对执行次数仍为一次',
    };
  }
  return {
    when: `任务的验收条件涉及「${topic}」且已核对实际影响范围`,
    avoid: '目标只有说明或外观调整、未触及相应行为时跳过。业务口径不清时先确认',
    halt: `若「${topic}」的原有正常对照不再通过，或缺少可独立核实的结果`,
    action: `从「${example}」提取复现条件，改变一项输入或前置状态，再补一个原本正确的对照`,
    proof: `用独立结果核对「${topic}」，保留触发问题与正常对照各自的版本和预期结果`,
    positive: `围绕「${topic}」换一组符合相同约束的输入，检查「${example}」能否满足验收条件`,
    negative: `仅修正「${example}」帮助页中的一处错字，不改动相关行为`,
    regression: `取「${example}」里原本可验收的一组正常输入，检查修正「${topic}」后能否继续满足原有约定`,
  };
}

function version(row: GrowthLearningEvidence) {
  const delivery = row.deliveryVersion ? '第 ' + row.deliveryVersion + ' 版' : '记录';
  return row.commitSha ? delivery + '（' + row.commitSha.slice(0, 10) + '）' : delivery;
}

function diagnosis(issue: LearningIssue) {
  const source = excerpt(issue.evidence[0]!.taskPublicNumber, 28);
  const focus = issue.signal === 'false_pass' ? '核对已验收交付遗漏了哪项验证'
    : issue.signal === 'verification' ? '定位失败的验收项和对应的受控测试'
      : issue.signal === 'review' ? '逐项核实相同退回意见是否指向同一原因' : '核对已标记复发的规则与漏做的步骤';
  const recovery = issue.evidence.find(row => row.kind === 'passed' || row.kind === 'accepted');
  const failure = recovery && issue.evidence.find(row => row.taskId === recovery.taskId && row.kind !== recovery.kind);
  const compare = recovery && failure
    ? `再核对 ${excerpt(recovery.taskPublicNumber, 28)} 从 ${version(failure)} 到 ${version(recovery)} 的差异，保留原失败依据`
    : '先核实触发条件与验收标准，不能由单条记录推断改进有效';
  return `从工作项 ${source} 开始，${focus}。${compare}`;
}

function position(templateId: string, issue: LearningIssue, s: Scenario) {
  const topic = excerpt(issue.subject, 72);
  if (templateId === 'architect' || issue.workKind === 'proposal') {
    return {
      steps: [`只读核对固定基线中的入口、数据约定和依赖边界，定位与「${topic}」相关的设计缺口`,
        `在方案中列明迁移、兼容和回滚条件，并建议验收方检查以下情形。${s.action}`],
      check: '每项建议都引用固定基线和影响范围，未执行的验证明确标为建议',
      exercise: '只读设计一份含迁移与回滚条件的方案',
    };
  }
  if (templateId === 'review-engineer' || issue.workKind === 'review') {
    return {
      steps: [`只读核对固定评审版本是否有以下验证依据。${s.action}`,
        '检查候选与回执是否一致，标出能复核的文件位置，列明证据缺口，不能自行补造验证结果'],
      check: '给出与候选提交对应的证据引用和独立审查结论', exercise: '审阅固定候选，指出遗漏的证据和位置',
    };
  }
  if (templateId === 'test-engineer') {
    return {
      steps: [s.action, '仅修改测试文件，使用项目已登记的测试，对照有缺陷与正常的实现，记录漏报与误报'],
      check: '已知缺陷能被发现，健康版本没有误报', exercise: '编写能识别缺陷的隔离用例',
    };
  }
  if (issue.workKind === 'code' && (templateId === 'fullstack-engineer' || templateId === 'backend-engineer')) {
    return {
      steps: [s.action, '仅在授权范围内对照基线与实际候选的行为。无法复现时标明阻塞，不把假设当成修复'],
      check: '保留基线、候选提交、执行回执和实际结果', exercise: '在隔离环境复现问题并核对候选',
    };
  }
  return {
    steps: [`仅依据已授权的材料梳理「${topic}」的已知事实与反例`, '列出待核实的信息、可能影响和可供负责人复核的证据'],
    check: '结论可追溯到可见材料，明确区分推断与事实，不自行执行操作', exercise: '根据给定材料提出可核查的建议',
  };
}

/** A proposal is scoped to one role. Developers, testers and reviewers need different observable outcomes. */
export function buildLearningDraft(templateId: string, issue: LearningIssue): GrowthLearningDraft {
  const s = scenario(issue);
  const role = position(templateId, issue, s);
  const control = issue.evidence.find(row => row.kind === 'control');
  const regression = control ? `参考正常工作项 ${excerpt(control.taskPublicNumber, 28)} 的通过依据，` : '';
  const stopWhen = `${s.halt}，立即停止推进该候选。若达到批准的时间或调用上限，或连续两轮未改善，也应停止并记录原因供负责人复核。`;
  return {
    method: { trigger: s.when, exclude: s.avoid, stopWhen, steps: [diagnosis(issue), ...role.steps], checks: [s.proof, role.check] },
    cases: [
      { kind: 'positive', goal: `${role.exercise}。${s.positive}`, expected: `${s.proof}。${role.check}` },
      { kind: 'negative', goal: s.negative, expected: '跳过此项专项检查，仍须完成原任务的必需验证和审批' },
      { kind: 'regression', goal: `回归练习，${regression}${s.regression}`, expected: `与基线比对，正常行为保持不变。${role.check}` },
    ],
  };
}
