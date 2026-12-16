import { GrowthTimelinePage, type GrowthDecisionReceipt } from '@starmeta-ai/contracts/rd/browser';
import { rd, RdApiError } from '../http';

export function decisionMessage(local: string, status: GrowthDecisionReceipt['agentkit']) {
  if (!status) return local;
  if (status === 'submitted') return local + '，已提交云端提取';
  if (status === 'removal_requested') return local + '，已请求云端移除';
  return local + '，云端同步尚未确认';
}

export type ProjectHistory = GrowthTimelinePage & { failed?: true; denied?: true; loading?: true };

export async function readGrowth(employeeId: string, projectId: string, signal: AbortSignal, previous?: ProjectHistory): Promise<ProjectHistory> {
  const params = new URLSearchParams({ projectId });
  if (previous?.nextBefore) params.set('before', previous.nextBefore);
  try {
    const page = GrowthTimelinePage.parse(await rd<unknown>('/api/employees/' + encodeURIComponent(employeeId) + '/growth?' + params, { signal }));
    const items = new Map(previous?.items.map((item) => [item.id, item]));
    for (const item of page.items) items.set(item.id, item);
    return { items: [...items.values()], nextBefore: page.nextBefore };
  } catch (error) {
    if (error instanceof RdApiError && [401, 403, 404].includes(error.status)) {
      return { items: [], nextBefore: null, denied: true };
    }
    return { items: previous?.items ?? [], nextBefore: previous?.nextBefore ?? null, failed: true };
  }
}
