import { GrowthTimelinePage } from '@starmeta-ai/contracts/rd/browser';
import { rd, RdApiError } from '../http';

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
