import { z } from 'zod';
import { PlanReplySummary } from '@starmeta-ai/contracts/rd';
import type { EvidenceRow, PlanRow, Store } from '../store';

type Decision =
  | { question: string; method: 'choice'; selected: string }
  | { question: string; method: 'written' };
export interface ClarifiedPlan {
  clarifications: Decision[];
  planCriteria: string[];
}

const Questions = z.object({
  questions: z.array(z.object({
    id: z.string().min(1), prompt: z.string().min(1),
    options: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })),
  })).min(1).max(3),
});
type Answer = { question_id: string; option_id: string; written: number; assumed: number; created_at: string };

/** Both views use the same immutable publication boundary. The replay gets
 * counts and timestamps only. The reviewer never receives a written answer. */
function repliesFor(store: Store, plan: PlanRow, before?: string) {
  const db = store.database;
  const publication = db.get<{ at: string }>(
    `SELECT at FROM run_events WHERE task_id=? AND type='plan.published'
       AND json_extract(payload_json,'$.planId')=? AND json_extract(payload_json,'$.planHash')=?
       ORDER BY id LIMIT 1`, plan.task_id, plan.id, plan.plan_hash);
  if (!publication || (before && publication.at > before)) return;

  // The execution snapshot uses the latest answer for each question. Select
  // that row before excluding timeouts so an older choice cannot reappear.
  const answers = db.all<Answer>(
    `SELECT a.question_id,a.option_id,a.assumed,a.created_at,
       EXISTS (SELECT 1 FROM task_answer_texts t WHERE t.answer_id=a.id) AS written
     FROM task_answers a WHERE a.task_id=? AND a.created_at<=? ORDER BY a.created_at,a.rowid`,
    plan.task_id, publication.at);
  if (!answers.length) return;
  const requests = db.all<{ payload_json: string; created_at: string; resolved_at: string }>(
    `SELECT payload_json,created_at,resolved_at FROM human_requests
     WHERE task_id=? AND type='question' AND status='done' AND resolved_at<=?`,
    plan.task_id, publication.at);
  const resolved = [];
  for (const { created_at, resolved_at, payload_json } of requests) {
    // Old or partial records cannot prove a decision. Leave the task readable.
    let raw: unknown;
    try { raw = JSON.parse(payload_json); } catch { return; }
    const parsed = Questions.safeParse(raw);
    if (!parsed.success) return;
    resolved.push({ created_at, resolved_at, questions: parsed.data.questions });
  }
  const clarifications: Decision[] = [];
  const times: { asked: string; answered: string }[] = [];
  for (const answer of new Map(answers.map(a => [a.question_id, a])).values()) {
    if (answer.assumed !== 0) continue;
    // No legacy answer-to-request foreign key. Do not guess if IDs are
    // recycled and two request windows could have owned the same answer.
    const matches = resolved.filter(r => r.created_at <= answer.created_at && answer.created_at <= r.resolved_at)
      .flatMap(r => r.questions.filter(q => q.id === answer.question_id).map(question => ({ request: r, question })));
    if (matches.length !== 1 || !matches[0]) continue;
    const { request, question: match } = matches[0];
    if (answer.written === 1 && !answer.option_id) {
      clarifications.push({ question: match.prompt, method: 'written' });
    } else if (answer.written === 0 && answer.option_id) {
      const choices = match.options.filter(o => o.id === answer.option_id);
      if (!choices[0] || choices.length !== 1) continue;
      clarifications.push({ question: match.prompt, method: 'choice', selected: choices[0].label });
    } else continue;
    times.push({ asked: request.created_at, answered: request.resolved_at });
  }
  if (!clarifications.length) return;
  const choices = clarifications.filter(d => d.method === 'choice').length;
  const summary = PlanReplySummary.safeParse({
    planId: plan.id, choices, written: clarifications.length - choices,
    askedAt: times.map(t => t.asked).sort()[0],
    answeredAt: times.map(t => t.answered).sort().at(-1),
    publishedAt: publication.at,
  });
  return summary.success ? { clarifications, summary: summary.data } : undefined;
}

export function planReplySummary(store: Store, plan: PlanRow): PlanReplySummary | undefined {
  return repliesFor(store, plan)?.summary;
}

export function reviewClarifications(store: Store, evidence: EvidenceRow): ClarifiedPlan | undefined {
  const plan = store.getPlan(evidence.plan_version_id);
  if (!plan || plan.task_id !== evidence.task_id) return;
  const replies = repliesFor(store, plan, evidence.created_at);
  if (!replies) return;
  return { clarifications: replies.clarifications, planCriteria: z.array(z.string()).parse(JSON.parse(plan.acceptance_json)) };
}
