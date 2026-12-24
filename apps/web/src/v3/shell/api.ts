import type { EmployeeTaskOutcome, WorkScenario } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';

/** 三栏外壳用到的两个只读接口。 */
export type TeamTimelineActor = { kind: 'user' } | { kind: 'employee'; id: string; name: string } | { kind: 'platform' };
export interface TeamTimelineItem {
  id: string; at: string; actor: TeamTimelineActor;
  kind: 'request' | 'message' | 'plan' | 'gate' | 'decision' | 'delivery' | 'review' | 'question' | 'handoff' | 'failure' | 'status';
  text: string; taskId: string; publicNumber: string;
}
export interface EmployeeStats {
  parallelShare?: number | null;
  /** 窗口内主任务按研发场景的数量；旧服务端没有此字段。 */
  scenarios?: Record<WorkScenario, { total: number; completed: number }>;
  windowDays: number; total: number; completed: number; completionRate: number | null; leadTimeMedianMs: number | null;
  recent: Array<{ taskId: string; publicNumber: string; title: string; outcome: EmployeeTaskOutcome; at: string }>;
  failureReasons: Array<{ code: string; count: number }>;
  daily?: number[];
  trial?: { required: number; finished: number; state: 'collecting' | 'ready'; firstPassRate: number | null; averageReworkRounds: number | null;
    verificationPassRate: number | null; outOfScopeCount: number; rejectReasons: string[] };
  evaluations?: { average: number | null; items: Array<{ id: string; source: string; score: number; dimensions: Record<string, number>; note: string; taskId: string | null; at: string }> };
  onboarding?: { taskId: string; publicNumber: string; state: string; conclusion: string | null; confidence: string | null; gaps: string[] } | null;
  queue?: Array<{ taskId: string; publicNumber: string; title: string }>;
  evolution?: Array<{ type: 'learn' | 'fix' | 'noted' | 'conflict'; text: string; source: string; at: string;
    category?: 'rule' | 'coding' | 'description' | 'execution'; failureRetrospective?: boolean; confidence?: number; futureScore?: number; futureWhy?: string; evidence?: string[];
    projectId?: string; memory?: { id: string; version: number; state: string }; conflict?: { id: string; version: number; text: string; state: string } }>;
}

export const shellApi = {
  teamTimeline: (id: string, cursor?: { after: string } | { before: string }) =>
    rd<{ rootTaskId: string; items: TeamTimelineItem[]; hasEarlier?: boolean; reset?: boolean }>(
      '/api/sessions/' + encodeURIComponent(id) + '/team-timeline' + (cursor ? '?' + new URLSearchParams(cursor) : '')),
  /** 复用现有成长接口处理记忆：确认（写入）或忘掉。 */
  memoryDecision: (memoryId: string, body: { projectId: string; expectedVersion: number; action: 'confirm' | 'forget' }) =>
    post<unknown>(`/api/memories/${encodeURIComponent(memoryId)}/growth/decision`, body),
  employeeStats: (id: string, days = 30) => rd<EmployeeStats>(`/api/employees/${encodeURIComponent(id)}/stats?days=${days}`),
};
