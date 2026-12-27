import type { PersonalTask } from '@starmeta-ai/contracts/rd/browser';
import { v3Link } from '../copy';

export type TaskRef = Pick<PersonalTask, 'projectId' | 'id'>;
export type AssistantRoute = { name: 'assistant'; id?: string; task?: TaskRef };

export function assistantRoute(id: string | undefined, hash: string): AssistantRoute {
  const query = new URLSearchParams(hash.split('?')[1]);
  const projectId = query.get('project'), taskId = query.get('task');
  const task = id === 'new' && projectId && taskId ? { projectId, id: taskId } : undefined;
  return { name: 'assistant', id: id && decodeURIComponent(id), task };
}

export const assistantLink = (id?: string) => v3Link('/assistant' + (id ? '/' + encodeURIComponent(id) : ''));
export const assistantApi = '/api/personal-agent';

export function localTime(value: number) {
  const time = new Date(value);
  return new Date(value - time.getTimezoneOffset() * 60_000).toISOString().slice(0,16);
}
