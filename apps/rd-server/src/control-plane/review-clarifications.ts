import { z } from 'zod';
import { AuthorizationSnapshot, PlanReplySummary } from '@starmeta-ai/contracts/rd';
import type { EvidenceRow, PlanRow, Store } from '../store';

type Decision =
  | { question: string; method: 'choice'; selected: string }
  | { question: string; method: 'written' };
export interface ClarifiedPlan {
  clarifications?: Decision[];
  planCriteria: string[];
}

const Questions = z.object({
  questions: z.array(z.object({
    id: z.string().min(1), prompt: z.string().min(1),
    options: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })),
  })).min(1).max(3),
});
type Answer = { question_id: string; option_id: string; written: number; assumed: number; created_at: string };

const publishedFields = [
  'task_id', 'plan_hash', 'goal', 'context_json', 'stages_json', 'acceptance_json',
  'acceptance_checks_json', 'allowed_paths_json', 'forbidden_json', 'delivery', 'extras_json',
] as const;

function epoch(plan: PlanRow) {
  if (!plan.authorization_json) return;
  let raw: unknown;
  try { raw = JSON.parse(plan.authorization_json); } catch { return; }
  const parsed = AuthorizationSnapshot.safeParse(raw);
  if (parsed.success && parsed.data.planHash === plan.plan_hash) return parsed.data.epoch;
}

type PublicationEvent = {
  id: number; at: string; type: string; target: string; hash: string; reason: string | null; parent: string | null;
};

// A rework run renews its lease without publishing a new plan. Walk only
// recorded renewals, never another publication with a coincidentally equal
// hash. Gate approvals may change scope and are not renewals.
function originalPublication(store: Store, current: PlanRow, before?: string) {
  const events = store.database.all<PublicationEvent>(
    `SELECT id,at,type,
       CASE type WHEN 'plan.published' THEN json_extract(payload_json,'$.planId')
         ELSE json_extract(payload_json,'$.toPlanId') END AS target,
       json_extract(payload_json,'$.planHash') AS hash,
       json_extract(payload_json,'$.reason') AS reason,
       json_extract(payload_json,'$.fromPlanId') AS parent
     FROM run_events WHERE task_id=? AND type IN ('plan.published','plan.revised') AND json_valid(payload_json)`,
    current.task_id);
  const byPlan = new Map<string, PublicationEvent | undefined>();
  for (const e of events) byPlan.set(e.target, byPlan.has(e.target) ? undefined : e);
  let plan = current;
  let cutoff = before;
  let nextId = Infinity;
  while (plan.status === 'published') {
    const e = byPlan.get(plan.id);
    if (!e || e.hash !== plan.plan_hash || e.id >= nextId || (cutoff && e.at > cutoff)) return;
    if (e.type === 'plan.published') return e;
    if (e.reason !== 'epoch_renewed' || typeof e.parent !== 'string') return;
    const previous = store.getPlan(e.parent);
    if (!previous || previous.version + 1 !== plan.version ||
        !publishedFields.every(key => previous[key] === plan[key])) return;
    const from = epoch(previous);
    const to = epoch(plan);
    if (!from || !to || from >= to) return;
    plan = previous;
    nextId = e.id;
    cutoff = e.at;
  }
}

/** Both views use the same immutable publication boundary. The replay gets
 * counts and timestamps only. The reviewer never receives a written answer. */
function repliesFor(store: Store, plan: PlanRow, before?: string) {
  const db = store.database;
  const publication = originalPublication(store, plan, before);
  if (!publication) return;

  // The execution snapshot uses the latest answer for each question. Select
  // that row before excluding timeouts so an older choice cannot reappear.
  const answers = db.all<Answer>(
    `SELECT a.question_id,a.option_id,a.assumed,a.created_at,
       EXISTS (SELECT 1 FROM task_answer_texts t WHERE t.answer_id=a.id) AS written
     FROM task_answers a WHERE a.task_id=? AND a.created_at<=? ORDER BY a.created_at,a.rowid`,
    plan.task_id, publication.at);
  // A published plan also supplies the criteria for tasks that never needed a question.
  // Keep this distinct from an unprovable publication or ambiguous answer history.
  if (!answers.length) return { clarifications: [], summary: undefined };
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
  return {
    planCriteria: z.array(z.string()).parse(JSON.parse(plan.acceptance_json)),
    ...(replies.clarifications.length ? { clarifications: replies.clarifications } : {}),
  };
}
