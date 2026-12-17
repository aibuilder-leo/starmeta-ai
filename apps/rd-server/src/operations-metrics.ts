import type { MetricsView } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import { log } from './log';

type Purpose = 'task_card' | 'retrospective' | 'chat' | 'private_chat' | 'group' | 'meeting' | 'cross_review' | 'exploration';
type Sample = { at: number; ok: boolean; ms: number };
const windows = new WeakMap<Db, Sample[]>();
const period = 300000;

export async function measureCall<T>(db: Db, purpose: Purpose, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let ok = false, category: string | undefined;
  try {
    const output = await run();
    ok = output !== null;
    if (!ok) category = 'invalid_output';
    return output;
  } catch (error) {
    category = error instanceof Error && ['TimeoutError','AbortError'].includes(error.name) ? 'interrupted' : 'runtime_failed';
    throw error;
  } finally {
    const at = Date.now(), ms = Math.max(0, at - started);
    const values = windows.get(db) ?? [];
    while (values.length && (values[0]!.at <= at - period || values.length >= 10000)) values.shift();
    values.push({ at, ok, ms });
    windows.set(db, values);
    log.info('model.call', { purpose, ms, ok, category });
  }
}

function ratio(n: number, total: number) { return total ? n / total : null; }
function count(db: Db, sql: string, ...args: string[]) { return Number(db.get<{ n: number }>(sql, ...args)?.n ?? 0); }

/** Global, operational data. Never included in a project or employee scoped response. */
export function operationsMetrics(db: Db, chat: Db | undefined, days: number): NonNullable<MetricsView['operations']> {
  const now = Date.now();
  const since = new Date(now - days * 86400000).toISOString();
  const samples = [db, ...(chat ? [chat] : [])].flatMap(key => windows.get(key) ?? []).filter(s => s.at > now - period).sort((a,b) => a.ms - b.ms);
  const pausedHandoffs = count(db, "SELECT COUNT(*) n FROM design_handoffs WHERE state='paused'");
  const cards = (extra: string) => chat ? count(chat, 'SELECT COUNT(*) n FROM chat_task_cards WHERE created_at>=? ' + extra, since) : 0;
  const handoffs = (extra: string) => count(db, 'SELECT COUNT(*) n FROM design_handoffs WHERE created_at>=? ' + extra, since);
  const learning = db.get("SELECT name FROM sqlite_master WHERE name='p1_retrospectives'")
    ? count(db, "SELECT COUNT(*) n FROM p1_retrospectives WHERE state IN ('queued','running')") : 0;
  const parallel = (extra: string) => count(db, "SELECT COUNT(DISTINCT e.task_id) n FROM run_events e WHERE e.type='parallel.started' AND e.at>=? " + extra, since);
  return {
    taskCardPauseRate: ratio(cards("AND json_extract(card_json,'$.paused.reason') IS NOT NULL"), cards('')),
    handoffPauseRate: ratio(handoffs("AND state='paused'"), handoffs('')), pausedHandoffs,
    parallelConflictRate: ratio(parallel("AND EXISTS (SELECT 1 FROM run_events c WHERE c.task_id=e.task_id AND c.type='parallel.conflict' AND c.at>=e.at)"), parallel('')),
    modelWindowMs: period, modelSamples: samples.length, modelFailureRate: ratio(samples.filter(s => !s.ok).length, samples.length),
    modelP95Ms: samples[Math.ceil(samples.length * 0.95) - 1]?.ms ?? null,
    backlog: learning + pausedHandoffs + count(db, "SELECT COUNT(*) n FROM design_handoffs WHERE state='pending'") +
      (chat ? count(chat, "SELECT COUNT(*) n FROM chat_task_cards WHERE state='proposed' AND start_request_id IS NOT NULL") : 0),
  };
}
