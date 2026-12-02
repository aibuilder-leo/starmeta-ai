import { Suspense, lazy } from 'react';
import type { ComponentProps } from 'react';

export { BudgetCard, DeletePathsCard, reconcileOutcomes, usePublishReconcile } from './ActionDockShared';

const ActionDockView = lazy(() => import('./ActionDockView').then((module) => ({ default: module.ActionDock })));

/**
 * Hidden v2 entry only. The v2-lite dock reuses the exported cards and publish-reconcile hook
 * (X9 shared chunk); the full v2 dock itself loads on demand.
 */
export function ActionDock(props: ComponentProps<typeof ActionDockView>) {
  return <Suspense fallback={null}><ActionDockView {...props} /></Suspense>;
}
