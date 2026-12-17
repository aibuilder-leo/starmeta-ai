import type { ExplorationReport, ExplorationReview } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Inspected } from './project';

export const countercheck = [
  '你是同一位员工，正在另一次独立的只读复核中。请尝试推翻先前的假设，尤其要查前置条件、页面是否属于正确流程、是否已经有保护、保存和调用方之间的数据回传、历史决定。',
  'code 中已补读原引用的上下文。每个候选必须引用其文件中能判断支持或反对的真实行，逐字复制 code.lines 的键，优先引用前一轮未使用的行。不得根据没有读到的代码断言功能缺失。',
  '只保留能用现有证据解释的用户行为或值得检验的明确机会。若入口错了，已有保护，证据不足，核心主张只是可能出错，或用户已否决而没有新依据，则 keep 必须为 false。可以全部排除。',
  'summary 用两三句话告诉项目负责人最值得做什么。若全部排除，解释原因和还缺哪种信号。不要把排除掉的假设写成问题。reason 在 150 字以内，说明判断及局限。不得声称实际执行了用例。',
  '每个候选准确返回一条判断，lines 只留最关键的 1 到 3 行。summary 不使用候选编号。只返回 JSON，格式 {"summary":"复核结果","reviews":[{"id":"I1","keep":false,"reason":"包含具体反例或支持依据","lines":["F1:20"]}]}',
].join('\n');
const verdict = z.strictObject({
  summary: z.string().trim().min(1).max(700),
  reviews: z.array(z.strictObject({ id:z.string().max(8),keep:z.boolean(),reason:z.string().trim().min(1).max(520),
    lines:z.array(z.string().max(32)).min(1).max(3) })).min(1).max(3),
});

export function lineEvidence(files: Inspected[], key: string) {
  const match = /^(F\d+):([1-9]\d*)$/.exec(key);
  const file = files.find(f => f.id === match?.[1]);
  const row = file?.lines.find(l => l.number === Number(match?.[2]));
  if (!file || !row) throw Error('unknown_line');
  return { path: file.path, line: row.number, text: row.text, blob: file.blob };
}

export function verifiedReview(report: ExplorationReport, files: Inspected[], json: unknown) {
  const data = verdict.parse(json);
  if (data.reviews.length !== report.ideas.length) throw Error('missing_review');
  const review: ExplorationReview[] = report.ideas.map((idea,i) => {
    const item = data.reviews.find(v => v.id === 'I'+(i+1));
    if (!item) throw Error('missing_review');
    const context = item.lines.map(key => lineEvidence(files,key));
    if (!context.some(line => idea.proof.some(other => other.path === line.path))) throw Error('unknown_line');
    return { id:idea.id, title:idea.title, reason:item.reason, keep:item.keep, context };
  });
  return { ...report, summary:data.summary, review, createdAt:new Date().toISOString(),
    ideas:report.ideas.filter(idea => review.some(item => item.keep && item.id === idea.id)) };
}
