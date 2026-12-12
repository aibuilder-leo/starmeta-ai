import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

export async function checkWorkspaceAccess(page: Page, scope: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations === 1)
    .map(animation => animation.finished.catch(() => undefined))));
  const result = await new AxeBuilder({page}).analyze();
  const issues = result.violations.map(({id,nodes}) => ({
    id, violations: nodes.map(item => [item.target.join('/'),item.failureSummary?.slice(-170)]),
  }));
  expect.soft(issues,scope).toEqual([]);
}
