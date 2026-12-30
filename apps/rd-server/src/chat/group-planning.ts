import { ErrorCodes, GroupRecommendation, GroupWorkPlan, inferTaskKind, projectRules, RdError, templatePosition,
  type GroupCandidate, type GroupSummary } from '@starmeta-ai/contracts/rd';
import { loadEmployeeConfiguration } from '../agent-config';
import { fieldStyle } from '../plain-language';
import { z } from 'zod';
import { parseEmployeeSkills } from '../control-plane/shared';
import type { Store } from '../store';
import type { ReadOnlyRounds } from './discussion';

type Candidate = GroupCandidate & { name: string; role: string; responsibility: string; revision: string; canAnalyze: boolean };
const invalid = (reason: string): never => { throw new RdError(ErrorCodes.assignment_invalid, reason); };

export async function candidates(store: Store, project: string, ids?: string[]) {
  const ready = (id: string) => store.readyEmployeeProjects(id).includes(project);
  const roster = store.listEmployees([project]).filter(e => (!ids || ids.includes(e.id)) && e.state === 'ready' && ready(e.id));
  const loaded = await Promise.all(roster.map(async (employee): Promise<Candidate | null> => {
    const revision = employee.active_revision_id;
    const bundle = revision && store.revision(revision)?.bundle_path;
    if (!revision || !bundle) return null;
    const config = await loadEmployeeConfiguration(bundle).catch(() => undefined);
    if (!config || config.manifest.revisionId !== revision) return null;
    const skills = parseEmployeeSkills(employee.skills_json);
    const caps = config.template.capabilityCeiling;
    const position = templatePosition(config.template);
    const canDevelop = position !== 'review' && skills.includes('code') && caps.includes('edit_code') && caps.includes('run_tests');
    return { employeeId: employee.id, name: employee.name, role: employee.template_id, revision,
      responsibility: employee.responsibility.slice(0, 240), canDevelop, canLead: canDevelop && position === 'engineer',
      canAnalyze: skills.includes('observe') && caps.includes('read_code') && caps.includes('submit_report'),
      canReview: skills.includes('review') && caps.includes('read_code') && caps.includes('submit_report') };
  }));
  return loaded.filter((e, i): e is Candidate => e !== null && store.getEmployee(e.employeeId)?.version === roster[i]!.version && ready(e.employeeId));
}

export function currentRoster(store: Store, project: string, employees: Candidate[]) {
  return employees.every(e => {
    const current = store.getEmployee(e.employeeId);
    return current?.state === 'ready' && current.active_revision_id === e.revision && store.readyEmployeeProjects(e.employeeId).includes(project);
  });
}

export function requireLead(roster: Candidate[], id?: string) {
  return roster.find(e => e.canLead && (!id || e.employeeId === id)) ?? invalid('请先为该项目选择已上线且可执行开发的主 Agent');
}

// Use short, per-request references. A model can select only the supplied employees.
function choices(employees: Candidate[]) {
  const choices = employees.map((e, i) => ({ employeeId: 'E' + (i + 1), name: e.name, role: e.role, responsibility: e.responsibility,
    canLead: e.canLead, canDevelop: e.canDevelop, canReview: e.canReview }));
  const resolve = (ref: string) => employees[choices.findIndex(e => e.employeeId === ref)]?.employeeId ?? invalid('所选员工不在本次候选名单，请重试');
  const describe = (reason: string) => reason.replace(/\b(E\d+)\b(\s*)/gu, (token, ref: string, spaces: string, offset: number) => {
    const person = choices.find(e => e.employeeId === ref);
    if (!person) return token;
    // The model may include both the short reference and the display name.
    return reason.startsWith(person.name, offset + token.length) ? '' : person.name + spaces;
  });
  return { choices, resolve, describe };
}

// Only the display title can be shortened. Never rewrite a delegate, acceptance
// criterion or permission to make a malformed plan pass validation.
const modelPlan = z.preprocess(raw => {
  if (!raw || typeof raw !== 'object' || !('summary' in raw) || typeof raw.summary !== 'string' || raw.summary.length <= 80) return raw;
  const prefix = raw.summary.slice(0, 78).replace(/[\uD800-\uDBFF]$/u, '');
  return { ...raw, summary: prefix + '…' };
}, GroupWorkPlan);

function correction(error: unknown) {
  if (error instanceof RdError) return error.message;
  if (!(error instanceof z.ZodError)) return '请只输出标准 JSON 对象，不能加解释文字或代码块';
  return error.issues.slice(0, 4).map(issue => {
    const field = issue.path.filter(key => typeof key === 'string' && /^[a-zA-Z]+$/u.test(key)).join('.');
    return (field || '字段') + (issue.code === 'too_big' ? '长度不能超过' + String(issue.maximum) : '格式或分工不符合要求');
  }).join('，');
}

async function generate<T>(rounds: ReadOnlyRounds, active: () => boolean, instruction: string, data: object, mock: () => unknown,
  parse: (value: unknown) => T, leadId?: string) {
  let retry = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: string;
    try {
      response = await rounds.run('group', instruction + '\n' + fieldStyle + retry,
        JSON.stringify(data), active, () => JSON.stringify(mock()), undefined, leadId ? { employeeId: leadId } : undefined);
    } catch {
      throw new RdError(ErrorCodes.not_ready, '组队模型暂不可用或权限已变化，请刷新后重试');
    }
    if (!active()) throw new RdError(ErrorCodes.version_conflict, '项目权限或成员已变更，请刷新后重试');
    try { return parse(JSON.parse(response.replace(/^\s*```(?:json)?\s*/iu, '').replace(/\s*```\s*$/u, ''))); }
    catch (error) {
      if (attempt && error instanceof RdError) throw error;
      retry = '\n请修正上次分工并重新输出完整 JSON。' + correction(error) + '。用简短标题，具体标准只写进 acceptance。';
    }
  }
  throw new RdError(ErrorCodes.not_ready, '未生成有效分工，请补充具体需求后重试');
}

function readOnlyRequest(text: string) {
  return inferTaskKind(text) === 'review' || /只读分析|(?:只|仅)(?:做分析|分析|出报告|交付分析报告)/u.test(text);
}

export async function recommend(rounds: ReadOnlyRounds, roster: Candidate[], text: string, active: () => boolean,
  auto?: { leadEmployeeId?: string; maxDelegates?: number }) {
  const pinnedLead = auto?.leadEmployeeId;
  const analysis = !!auto && readOnlyRequest(text);
  const eligible = analysis ? roster.filter(e => e.canLead && e.canAnalyze) : roster.filter(e => e.canLead || e.canDevelop || e.canReview);
  requireLead(eligible, pinnedLead);
  const { choices: people, resolve, describe } = choices(pinnedLead
    ? eligible.map(e => ({ ...e, canLead: e.employeeId === pinnedLead })) : eligible);
  const lead = people.find(p => p.canLead)!;
  const limit = analysis ? 0 : auto?.maxDelegates ?? 3;
  const instructions = analysis ? '本次为只读分析，只选主 Agent，不邀请开发或评审。' :
    auto ? '你是星伴，根据需求选择执行岗位。简单工作可独立完成。按需邀请开发或测试助手，最多' + limit +
      '名，只分配可独立完成的工作。另有专职评审时必须安排独立评审。' :
    '推荐精简团队，有协作者时至少选一位。有专职评审时邀请其独立检查。';
  return generate(rounds, active,
    instructions + '仅输出 JSON 对象，字段 name（群名最多60字）、leadEmployeeId（canLead 为 true 的主 Agent 编号）、' +
    'employeeIds（包含主 Agent 的不重复编号数组，最多共5人）、reason（中文分工理由最多400字）。编号只用提供的 E 编号，不复述需求。',
    { text, employees: people },
    () => {
      const helpers = people.filter(p => p !== lead && p.canDevelop).slice(0, limit);
      const reviewer = !analysis && people.find(p => p.canReview && !p.canDevelop);
      return { name: text.slice(0, 36), leadEmployeeId: lead.employeeId,
        employeeIds: [lead, ...helpers, ...(reviewer ? [reviewer] : [])].map(p => p.employeeId),
        reason: '本地模拟 · 星伴按项目岗位安排分工。' };
    },
    raw => {
      const parsed = GroupRecommendation.parse(raw);
      const leadEmployeeId = resolve(parsed.leadEmployeeId);
      if (pinnedLead && leadEmployeeId !== pinnedLead) invalid('必须由指定的主 Agent 牵头，请选 canLead 为 true 的员工');
      requireLead(eligible, leadEmployeeId);
      if (parsed.employeeIds.length > 5) invalid('组队人数最多五人');
      if (!auto && people.length > 1 && parsed.employeeIds.length < 2) invalid('请至少邀请一名可协作成员');
      const employeeIds = parsed.employeeIds.map(resolve);
      if (auto) {
        const developers = eligible.filter(e => e.canDevelop && e.employeeId !== leadEmployeeId && employeeIds.includes(e.employeeId));
        const reviewers = eligible.filter(e => e.canReview && !e.canDevelop);
        if (developers.length > limit) invalid('请遵守项目开发分工上限 ' + limit);
        if (reviewers.length && !reviewers.some(e => employeeIds.includes(e.employeeId))) invalid('请邀请独立评审员');
      }
      return GroupRecommendation.parse({ ...parsed, reason: describe(parsed.reason), leadEmployeeId, employeeIds });
    }, pinnedLead);
}

export async function propose(store: Store, rounds: ReadOnlyRounds, group: GroupSummary, roster: Candidate[], text: string,
  active: () => boolean, options?: { allowAssistant: boolean }) {
  const lead = requireLead(roster, group.team!.leadEmployeeId);
  const rules = projectRules(store.mustProject(group.projectId).settings_json).parallel;
  const { choices: members, resolve } = choices(roster.filter(e => e !== lead && (e.canDevelop || e.canReview)));
  const max = rules.enabled ? rules.maxLanes : 0;
  const developers = members.filter(e => e.canDevelop);
  const reviewers = members.filter(e => e.canReview && !e.canDevelop);
  const reviewer = reviewers[0];
  // When there is only one valid assignment, the lead decides the scope, not the identities.
  const sole = max && developers.length === 1 && reviewers.length <= 1 ? developers[0] : undefined;
  const persona = rounds.persona(lead.employeeId, group.projectId);
  if (!persona) return invalid('主 Agent 当前不可用');
  // Freeze the delivery mode before confirmation. The execution plan cannot switch it later.
  const readOnly = readOnlyRequest(text);
  const analysis = (parsed: GroupWorkPlan) => {
    if (!lead.canAnalyze) return invalid('主 Agent 没有只读分析权限，请更换有分析能力的主 Agent');
    if (parsed.workKind !== 'analysis') return invalid('只读需求只能生成分析报告');
    return parsed;
  };
  const draft = { summary: text.slice(0, 80), acceptance: [text.slice(0, 200)] };
  if (readOnly) {
    const plan = await generate(rounds, active, persona +
      '\n请起草只读分析任务，仅交付分析报告，不改代码。只输出 JSON，包含 workKind 为 analysis、summary（简短标题）、' +
      'acceptance（1至6条可验证验收标准，每条最多200字）、delegates 为空数组、reviewEmployeeId 为 null。',
    { text }, () => ({ ...draft, workKind: 'analysis', delegates: [], reviewEmployeeId: null }), raw => analysis(modelPlan.parse(raw)), lead.employeeId);
    return { plan, revisions: { [lead.employeeId]: lead.revision } };
  }
  const allowAssistant = options?.allowAssistant && max > 0 && !developers.length;
  const instruction = persona +
    '\n本次你是星伴，负责分工、集成验证和交付。以当前群内分工和权限为准。测试岗位只改测试，功能优先分配研发。禁止编造人员、权限或外部操作。' +
    '分工要写明每个人交什么，有依赖就说交给谁使用。验收条件要让接手人能照着操作并看到结果。' +
    '若只要求分析、解释、排查或报告，无需实现，直接返回 {"workKind":"analysis","summary":"标题","acceptance":["验收条件"],"delegates":[],"reviewEmployeeId":null}，不安排开发。' +
    '以下分工仅用于需要改代码的任务。评审由平台单独安排，开发分工应覆盖所需实现和测试。验收条件只描述交付结果和验证方式，不写人员编号。' +
    '只输出一个 JSON 对象，包含 summary（约15字的中文任务标题）、acceptance（1至6条可验证验收标准，每条最多200字）、';
  const plan = sole ? await generate(rounds, active, instruction +
    'subject（用15至30字概括交给唯一协作者 developer 的具体开发或测试任务）。只输出这三个字段，具体路径和用例写在验收标准内。' +
    '你负责完成剩余工作，若指定了 reviewer 则由其独立评审。', { text, developer: sole, reviewer: reviewer ?? null },
    () => ({ ...draft, subject: draft.summary }), raw => {
      if (raw && typeof raw === 'object' && 'workKind' in raw && raw.workKind === 'analysis') return analysis(modelPlan.parse(raw));
      const { summary, acceptance, subject } = z.strictObject({ summary: z.string(), acceptance: z.array(z.string()), subject: z.string() }).parse(raw);
      return modelPlan.parse({ summary, acceptance, delegates: [{ employeeId: resolve(sole.employeeId), subject }],
        reviewEmployeeId: reviewer ? resolve(reviewer.employeeId) : null });
    }, lead.employeeId) : await generate(rounds, active, instruction +
    'delegates（委派开发数组，每项只有 employeeId 和 subject 两字段，' +
    '员工编号必须是 canDevelop=true 的 E 编号，subject 用15至30字概括独立任务，如“实现库存查询并补充边界测试”。不要列文件清单，具体路径和用例写在验收标准内）、reviewEmployeeId（独立评审的 canReview=true 编号，无则 null）。' +
    '每人只用一次，不要把自己列入组员。可委派上限为 maxDelegates，有可委派成员且上限大于0时至少委派一人；小任务只委派一人，复杂任务按不同文件分工，' +
    '另有独立评审时请安排评审。' + (allowAssistant
      ? '没有其他开发岗位。简单任务由你完成。需要独立的开发助手时，可额外给出 assistantTask，写明一件可在隔离环境完成的实现任务（80字以内），' +
        '助手仅继承你的开发权限，不得自审。你负责集成和交付。两种情况 delegates 都填 []，不需要助手时省略 assistantTask。'
      : '只输出这四个字段。'), {
      text, maxDelegates: max, members,
    }, () => ({ ...draft, delegates: developers.slice(0, Math.min(max, 1))
      .map(e => ({ employeeId: e.employeeId, subject: text.slice(0, 80) })), reviewEmployeeId: reviewer?.employeeId ?? null }),
    raw => {
      const parsed = modelPlan.parse(raw);
      if (parsed.workKind === 'analysis') return analysis(parsed);
      if (parsed.assistantTask && !allowAssistant) invalid('当前分工不能另派临时助手');
      if (parsed.delegates.length > max) invalid('委派人数超过项目上限 ' + max);
      if (max && developers.length && !parsed.delegates.length) invalid('delegates 不能为空，请从 canDevelop=true 的组员中至少委派一人');
      const delegates = parsed.delegates.map(d => {
        if (!members.find(e => e.employeeId === d.employeeId)?.canDevelop) invalid('所选员工没有开发能力');
        return { ...d, employeeId: resolve(d.employeeId) };
      });
      if ((reviewer && !parsed.reviewEmployeeId) || (parsed.reviewEmployeeId && !members.find(e => e.employeeId === parsed.reviewEmployeeId)?.canReview))
        invalid('交叉评审分工无效');
      return { ...parsed, delegates, reviewEmployeeId: parsed.reviewEmployeeId && resolve(parsed.reviewEmployeeId) };
    }, lead.employeeId);
  const assigned = [lead.employeeId, ...plan.delegates.map(d => d.employeeId), plan.reviewEmployeeId];
  const revisions = Object.fromEntries(roster.filter(e => assigned.includes(e.employeeId)).map(e => [e.employeeId, e.revision]));
  return { plan, revisions };
}
