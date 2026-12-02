import { Suspense, lazy } from 'react';
import type { SessionPageProps } from './SessionPageView';

export { useSession } from './useSession';
export { ReportPanel } from './ReportPanel';

const SessionPageView = lazy(() => import('./SessionPageView').then((module) => ({ default: module.SessionPage })));

/**
 * Hidden v2 entry only. The v2-lite default entry borrows `useSession` and `ReportPanel`
 * from this module (X9); the session page implementation itself loads on demand.
 */
export function SessionPage(props: SessionPageProps) {
  return <Suspense fallback={<div className="v2-wrap v2-muted">正在加载会话…</div>}><SessionPageView {...props} /></Suspense>;
}
