import { workKindLabel } from './copy';
import type { WorkKind } from './types';
import { assistantRoute, type AssistantRoute } from './assistant/route';

const projectTabs = ['overview', 'members', 'integrations', 'run', 'conventions'] as const;
export type ProjectTab = typeof projectTabs[number];

export type V3Route =
  | AssistantRoute
  | { name: 'goals'; id?: string }
  | { name: 'desk' }
  | { name: 'chat'; id?: string }
  | { name: 'work'; kind?: WorkKind }
  | { name: 'work-item'; id: string; requestedDeliveryVersion?: number; handoff?: boolean }
  | { name: 'employee'; id: string }
  | { name: 'project'; id: string; tab?: ProjectTab }
  | { name: 'release'; id: string }
  | { name: 'team'; id: string }
  | { name: 'duties' }
  | { name: 'proposals' }
  | { name: 'settings' };

function deliveryVersion(query: string): number | undefined {
  const versions = new URLSearchParams(query).getAll('delivery');
  const value = versions.length === 1 ? versions[0] : undefined;
  if (!value || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : undefined;
}

export function parseV3Route(rawHash: string): V3Route {
  const hash = rawHash.replace(/^#/, '');
  const queryStart = hash.indexOf('?');
  const parts = (queryStart === -1 ? hash : hash.slice(0, queryStart)).split('/').filter(Boolean);
  if (parts[0] === 'v3') parts.shift();
  try {
    if (parts[0] === 'assistant') return assistantRoute(parts[1], hash);
    if (parts[0] === 'goals') return {name:'goals',id:parts[1] ? decodeURIComponent(parts[1]) : undefined};
    if (parts[0] === 'chat') return { name: 'chat', id: parts[1] ? decodeURIComponent(parts[1]) : undefined };
    if (parts[0] === 'w' && parts[1]) {
      const query = queryStart === -1 ? '' : hash.slice(queryStart + 1);
      const requestedDeliveryVersion = deliveryVersion(query);
      const handoff = new URLSearchParams(query).get('handoff') === '1';
      return { name: 'work-item', id: decodeURIComponent(parts[1]),
        ...(requestedDeliveryVersion === undefined ? {} : { requestedDeliveryVersion }), ...(handoff ? { handoff } : {}) };
    }
    if (parts[0] === 'w') {
      const kinds = new URLSearchParams(queryStart === -1 ? '' : hash.slice(queryStart + 1)).getAll('kind');
      const kind = kinds[0];
      return kinds.length === 1 && kind && Object.hasOwn(workKindLabel, kind)
        ? { name: 'work', kind: kind as WorkKind } : { name: 'work' };
    }
    if (parts[0] === 'e' && parts[1]) return { name: 'employee', id: decodeURIComponent(parts[1]) };
    if (parts[0] === 'p' && parts[1]) {
      const tab = projectTabs.find((item) => item === parts[2]);
      return { name: 'project', id: decodeURIComponent(parts[1]), ...(tab ? { tab } : {}) };
    }
    if (parts[0] === 'releases' && parts[1]) return { name: 'release', id: decodeURIComponent(parts[1]) };
    if (parts[0] === 'team' && parts[1]) return { name: 'team', id: decodeURIComponent(parts[1]) };
  } catch { return { name: 'desk' }; }
  if (parts[0] === 'duties') return { name: 'duties' };
  if (parts[0] === 'proposals') return { name: 'proposals' };
  if (parts[0] === 'settings') return { name: 'settings' };
  return { name: 'desk' };
}
