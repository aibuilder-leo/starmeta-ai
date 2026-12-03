import { expect, test } from '@playwright/test';
import { installRoutes } from './fixtures/v3';

test('edits project verification timeout and Pod allowlist', async ({ page }) => {
  await installRoutes(page);
  let saved: { expectedVersion?: number; commands?: Array<{ command: string; timeoutMs: number }>; egress?: string[] } | undefined;
  await page.route('**/rd-api/api/projects/prj_demo/config', async (route) => {
    saved = route.request().postDataJSON() as typeof saved;
    await route.fulfill({ json: { projects: [] } });
  });
  await page.goto('/#/v3/p/prj_demo');
  await expect(page.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: '运行' }).click();
  await page.getByRole('button', { name: '编辑验证配置' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑验证配置' });
  await dialog.getByRole('button', { name: '添加验证命令' }).click();
  await dialog.getByRole('textbox', { name: '命令', exact: true }).last().fill('pnpm test');
  await dialog.getByRole('spinbutton', { name: '超时（秒）' }).last().fill('650');
  await dialog.getByRole('textbox', { name: '沙箱出网白名单' }).fill('192.0.2.0/24:8443');
  await dialog.getByRole('button', { name: '保存验证配置' }).click();
  await expect.poll(() => saved?.commands?.at(-1)).toMatchObject({ command: 'pnpm test', timeoutMs: 650_000 });
  expect(saved?.egress).toEqual(['192.0.2.0/24:8443']);
  await expect(dialog).toBeHidden();
});
