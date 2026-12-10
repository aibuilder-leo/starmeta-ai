import { rd } from '../http';

/** 三栏外壳用到的两个只读接口。 */
export type TeamTimelineActor = { kind: 'user' } | { kind: 'employee'; id: string; name: string } | { kind: 'platform' };
export interface TeamTimelineItem {
  id: string; at: string; actor: TeamTimelineActor;
  kind: 'request' | 'message' | 'plan' | 'gate' | 'decision' | 'delivery' | 'review' | 'question' | 'handoff' | 'failure' | 'status';
  text: string; taskId: string; publicNumber: string;
}
export interface EmployeeStats {
  windowDays: number; total: number; completed: number; completionRate: number | null; leadTimeMedianMs: number | null;
  recent: Array<{ taskId: string; publicNumber: string; title: string; outcome: 'accepted' | 'reworked' | 'failed' | 'cancelled' | 'running'; at: string }>;
  failureReasons: Array<{ code: string; count: number }>;
  daily?: number[];
  queue?: Array<{ taskId: string; publicNumber: string; title: string }>;
  evolution?: Array<{ type: 'learn' | 'fix'; text: string; source: string; at: string }>;
}

export const shellApi = {
  teamTimeline: (id: string) => rd<{ rootTaskId: string; items: TeamTimelineItem[] }>(`/api/sessions/${encodeURIComponent(id)}/team-timeline`),
  employeeStats: (id: string, days = 30) => rd<EmployeeStats>(`/api/employees/${encodeURIComponent(id)}/stats?days=${days}`),
};
