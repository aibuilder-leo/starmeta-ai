import { ErrorCodes, RdError, requestHash, type CallerContext, type GrowthLearningProposal, type TrialPolicy } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { P1Growth } from './growth';
import { canUseGrowth, growthTerms, TRUSTED_MEMORY_SOURCE } from './growth-support';
import type { ProjectAccess } from './ports';
import { decision, type Question, type Rule } from './trial-selector';

export type TrialTarget = { projectId: string; employeeId: string; proposalId: string; expectedVersion: number };
export const fingerprint = (value: unknown) => requestHash(value).replace(/^sha256:/, '');
export const changed = () => new RdError(ErrorCodes.version_conflict, '试验、提案或来源已变化，请重新核对');
export const normalizeCase = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');

// These concepts only link terms that also occurred in this proposal's public examples.
// A category alone never selects a rule. Rare, literal evidence carries more information.
const concepts = [
  /(?:批量|表格|文件|导入|上传|重传|导出|csv|xlsx?|excel|spreadsheet|upload|import)/u,
  /(?:重传|重发|再传|重试|重放|重入|重复|两份|多份|相同|同一|二次|两次|幂等|去重|retry|duplicat|idempoten|replay)/u,
  /(?:订单|交易单|销售单|order)/u,
  /(?:落库|写入|保存|新增|入库|创建|提交|insert|persist|write)/u,
  /(?:只读|不改|禁止改|不涉及|不要修改|无需修改|保持原|保留现有|read.only)/u,
  /(?:样式|排版|配色|换色|颜色|字号|按钮|图标|外观|皮肤|css|theme|style)/u,
  /(?:文档|说明|帮助|手册|readme|docs)/u,
  /(?:导出|下载|export|download)/u,
  /(?:纯空|空值|空白|空格|制表符|空串|空字符|trim|blank|null|whitespace)/u,
  /(?:撤权|停用|离职|退出项目|移出|取消授权|revoke|deactivat)/u,
  /(?:超时|断网|中断|断线|timeout|disconnect)/u,
  /(?:隔离|跨租户|跨项目|越权|泄漏|泄露|unauthori|isolation)/u,
];
function features(raw: string, literal = false) {
  const text = raw.normalize('NFKC').toLowerCase().slice(0, 1200);
  const terms = growthTerms(text).slice(0, 120);
  if (!literal) concepts.forEach((pattern, i) => { if (pattern.test(text)) terms.push('#' + i); });
  return terms;
}

/** Generate both policies before the verifier looks up the private checks. This type cannot carry answers. */
export function compilePolicy(trigger: string, exclude: string, cases: readonly { goal: string; kind: 'positive' | 'negative' }[]) {
  const positive = new Set(features(trigger));
  const negative = new Set(features(exclude));
  for (const example of cases) {
    const bag = example.kind === 'positive' ? positive : negative;
    for (const key of features(example.goal)) bag.add(key);
  }
  const keys = [...new Set([...positive, ...negative])].sort();
  const index = new Map(keys.map((token, i) => [token, i]));
  const encode = (terms: string[]) => terms.flatMap(t => index.has(t) ? [index.get(t)!] : []);
  const rule: Rule = {
    trigger: encode(features(trigger, true)),
    include: encode([...positive].filter(k => !negative.has(k))),
    exclude: encode([...negative].filter(k => !positive.has(k))),
    weights: keys.map(key => key.startsWith('#') ? 2 : 1),
  };
  return { rule, transform: (goal: string) => encode(features(goal)), dictionary: fingerprint(keys) };
}

type Ref = { memoryId: string; revision: number };
export function develop(db: Db, access: ProjectAccess, caller: CallerContext, target: TrialTarget,
  item: GrowthLearningProposal, ref: Ref | undefined, now: () => string, program: string) {
  const { projectId, employeeId } = target;
  if (!canUseGrowth(db, projectId, employeeId) || (item.signal === 'recurrence') !== Boolean(ref)) throw changed();
  const memory = ref && db.get<{ text: string }>(`SELECT m.text AS text FROM memories m
    WHERE m.id=? AND m.revision=? AND m.state='active' AND m.purge_pending=0 AND m.origin_project_id=?
      AND ((m.scope='project' AND m.scope_ref=?) OR (m.scope='employee' AND m.scope_ref=?)) AND ${TRUSTED_MEMORY_SOURCE}`,
  ref.memoryId, ref.revision, projectId, projectId, employeeId);
  if (ref && !memory) throw changed();
  const examples: { kind: 'positive' | 'negative'; goal: string }[] = item.cases.flatMap(({ kind, goal }) => kind === 'regression' ? [] : [{ kind, goal }]);
  const { trigger, exclude } = item.method;
  const { rule, transform, dictionary } = compilePolicy(trigger, exclude, examples);
  const growth = new P1Growth(db, access, now);
  const input = (goal: string, allowed = true): Question => {
    const question: Question = { allowed, words: transform(goal), ranked: null, size: memory?.text.length ?? 0 };
    if (ref) {
      const { ranked, selected } = growth.trialRanking(caller, { projectId, employeeId, goal }, ref);
      question.ranked = ranked;
      if (allowed && decision(rule, question, 'current') !== selected) throw changed();
    }
    return question;
  };
  const preview = examples.map(({ kind, goal }) => ({ q: input(goal), label: kind === 'positive' }));
  const current = preview.map(({ q }) => decision(rule, q, 'current'));
  const choices = {
    veto: preview.map(({ q }) => decision(rule, q, 'veto')),
    contrast: preview.map(({ q }) => decision(rule, q, 'contrast')),
  };
  const option = <T extends TrialPolicy>(policy: T) => {
    const selections = choices[policy];
    return {
      policy, fingerprint: fingerprint([program, item.id, item.version, policy, rule, dictionary, ref ?? null]),
      publicCorrect: selections.filter((value, i) => value === preview[i]!.label).length,
      publicChanged: selections.filter((value, i) => value !== current[i]).length,
    };
  };
  const options: [ReturnType<typeof option<'veto'>>, ReturnType<typeof option<'contrast'>>] = [option('veto'), option('contrast')];
  const currentCorrect = current.filter((value, i) => value === preview[i]!.label).length;
  // A tie keeps the smaller intervention. Never pick the winner using held-out results.
  const chosen = options[1].publicCorrect > options[0].publicCorrect ? options[1] : options[0];
  // Dispatch updates last_used_at. Bind authorization to each public decision, not
  // the incidental ordering of ranked records. Actual trial inputs stay frozen.
  const publicProof = fingerprint([memory?.text ?? null, current, choices]);
  return { options, publicProof, currentCorrect, publicTotal: current.length, chosen, input, rule, ref };
}
