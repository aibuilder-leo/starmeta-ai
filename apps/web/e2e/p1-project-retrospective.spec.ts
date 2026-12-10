import { expect, test } from '@playwright/test';
import { installRoutes } from './fixtures/v3';

const csrfToken = 'synthetic-retro-csrf';
const identity = {
  userId: 'project-owner', displayName: '负责人', csrfToken,
  features: { growth: true, projectMembers: true, projectIntegrations: true, employeeRoles: false },
};
const conventionsTab = '/#/v3/p/prj_demo/conventions';

test('项目负责人能看到并切换交付后复盘开关', async ({ page }) => {
  await installRoutes(page, { projectOverrides: { retrospective: { enabled: true } }, manageableProjectIds: ['prj_demo'] });
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: identity }));
  const writes: Array<Record<string, unknown>> = [];
  await page.route('**/rd-api/api/projects/prj_demo/retrospective', async (route) => {
    writes.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { project: { id: 'prj_demo' } } });
  });
  await page.goto(conventionsTab);
  const toggle = page.getByRole('switch', { name: /交付后让员工复盘/ });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(page.getByText('已关闭交付后复盘')).toBeVisible();
  expect(writes).toEqual([{ expectedVersion: 1, enabled: false }]);
});

test('非项目负责人只读，不出现可切换开关', async ({ page }) => {
  await installRoutes(page, { projectOverrides: { retrospective: { enabled: false } } });
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: identity }));
  await page.goto(conventionsTab);
  await expect(page.getByText('交付后复盘')).toBeVisible();
  await expect(page.getByText('只有项目负责人可以修改。')).toBeVisible();
  await expect(page.getByRole('switch', { name: /交付后让员工复盘/ })).toHaveCount(0);
});
