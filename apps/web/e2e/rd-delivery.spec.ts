import { expect, test, type Download, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { CodingArtifacts } from '@starmeta-ai/contracts/rd';
import type { Delivery, TaskView } from '../src/studio/types';

const baseSha = 'a'.repeat(40);
const patch = (version: number) => `diff --git a/src/note.ts b/src/note.ts\n--- a/src/note.ts\n+++ b/src/note.ts\n@@ -1 +1 @@\n-export const value = 0;\n+export const value = ${version};\n`;
function delivery(version: number): Delivery {
  const commitSha = String(version).repeat(40);
  const codingArtifacts: CodingArtifacts = {
    baseSha, commitSha, status: 'available', files: [{ path: 'src/note.ts', additions: 1, deletions: 1, binary: false }], filesTruncated: false,
    totals: { files: 1, additions: 1, deletions: 1, binaryFiles: 0 },
    patch: { status: 'available', text: patch(version), truncated: false, redacted: false },
  };
  return { version, kind: 'coding', status: version === 1 ? 'rejected' : 'submitted', baseSha, codingArtifacts,
    evidence: { baseSha, commitSha, passed: true, rangeCheck: 'pass', replayCmd: 'node test/check.mjs',
      tests: [{ cmd: 'node test/check.mjs', exitCode: 0, passed: 1, failed: 0, unknown: 0, durationMs: 12,
        log: { status: 'available', text: `version=${version}\n<script>window.untrustedExecuted=true</script>\nSTARMATE_RESULT passed=1 failed=0\n`, truncated: false, redacted: false } }],
      checks: [{ text: '人工验收代码语义', result: 'unverified', basis: '自动测试不能代替语义验收' }] }, mr: null };
}

async function fixture(page: Page, customize?: (view: TaskView) => void) {
  const view: TaskView = {
    task: { id: 'coding_task', publicNumber: 'T-2001', title: '核对代码交付', kind: 'coding', state: 'review', waitReason: null, version: 5, employeeId: 'employee', employeeName: '合成员工', projectId: 'project', projectName: '合成项目', runId: 'run', planVersion: 1, planVersionId: 'plan', deliveryVersion: 2, location: 'local', goal: '以固定版本提供可审阅的代码差异', branch: 'starmate/T-2001', baseSha, budget: { verifyFails: 0, maxVerifyFails: 3 } },
    plan: { id: 'plan', version: 1, status: 'confirmed', planHash: `sha256:${'c'.repeat(64)}`, goal: '核对代码交付', stages: [{ name: '编码', detail: '按计划改动' }], acceptance: ['人工核对差异'], allowedPaths: ['src/**'], forbidden: ['合并'], delivery: 'diff' },
    questions: [], answers: [], timeline: [], notes: [], evidence: null, mr: null, deliveries: [delivery(2), delivery(1)], pending: { type: 'review', title: '核对代码差异和测试结果' }, allowedActions: [],
  };
  customize?.(view);
  const mutations: string[] = [];
  await page.route('**/rd-api/api/**', async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (request.method() !== 'GET') { mutations.push(path); return route.fulfill({ status: 405, json: {} }); }
    const json = (value: unknown) => route.fulfill({ status: 200, json: value });
    if (path === '/api/settings/connections') return json({ productName: '合成星伴', runtime: 'fake', killSwitch: false, gitlab: { mode: 'fake', configured: false, tokenPresent: false, probe: 'not_run' }, reserved: {}, environment: { id: 'env_local', status: 'ready' } });
    if (path === '/api/pending') return json({ count: 0, items: [] });
    if (path.endsWith('/stream')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': synthetic\n\n' });
    if (path === '/api/tasks/coding_task') return json(view);
    return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: '合成路由未配置' } } });
  });
  await page.goto('/#/studio/tasks/coding_task');
  await expect(page.getByRole('heading', { name: '核对代码交付', exact: true })).toBeVisible();
  return { view, mutations };
}

async function downloadContents(download: Download) {
  const path = await download.path();
  expect(path).not.toBeNull();
  return readFile(path!, 'utf8');
}

test('AC-RD-A41: coding diff and command logs stay bound to the selected delivery', async ({ page }, info) => {
  const { mutations } = await fixture(page);
  const changes = page.getByRole('region', { name: '代码改动', exact: true });
  await expect(changes).toContainText('1 个文件');
  await expect(changes.locator('.rd-diff-line[data-kind="add"]')).toContainText('value = 2');
  const currentDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载补丁', exact: true }).click();
  const current = await currentDownload;
  expect(current.suggestedFilename()).toBe('T-2001-v2.patch');
  expect(await downloadContents(current)).toBe(patch(2));
  await page.getByText('查看命令日志', { exact: true }).click();
  await expect(page.getByLabel('命令日志', { exact: true })).toContainText('<script>window.untrustedExecuted=true</script>');
  expect(await page.evaluate(() => 'untrustedExecuted' in window)).toBe(false);
  const currentLogDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载日志', exact: true }).click();
  expect(await downloadContents(await currentLogDownload)).toContain('version=2');
  await page.screenshot({ path: info.outputPath('coding-current.png') });

  await page.getByLabel('交付版本').selectOption('1');
  await expect(changes.locator('.rd-diff-line[data-kind="add"]')).toContainText('value = 1');
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toHaveCount(0);
  const oldDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载补丁', exact: true }).click();
  const old = await oldDownload;
  expect(old.suggestedFilename()).toBe('T-2001-v1.patch');
  expect(await downloadContents(old)).toBe(patch(1));
  await expect(page.getByLabel('命令日志', { exact: true })).toContainText('version=1');
  expect(mutations).toEqual([]);
});

for (const state of ['truncated', 'redacted', 'binary', 'filesTruncated'] as const) {
  test(`AC-RD-A41: ${state} differences are explicitly incomplete and never exported as applicable patches`, async ({ page }) => {
    await fixture(page, (view) => {
      const artifacts = view.deliveries![0]!.codingArtifacts!;
      if (state === 'binary') { artifacts.files[0]!.binary = true; artifacts.files[0]!.additions = null; artifacts.files[0]!.deletions = null; artifacts.totals!.binaryFiles = 1; }
      else if (state === 'filesTruncated') artifacts.filesTruncated = true;
      else artifacts.patch[state] = true;
    });
    await expect(page.getByRole('button', { name: '下载补丁', exact: true })).toHaveCount(0);
    await expect(page.getByText('下载内容仅供审阅，不能作为完整补丁应用。', { exact: false })).toBeVisible();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载审阅文本', exact: true }).click();
    expect((await download).suggestedFilename()).toBe('T-2001-v2.diff.txt');
  });
}

test('AC-RD-A41: old evidence without captured artifacts remains explicitly unavailable', async ({ page }) => {
  await fixture(page, (view) => { delete view.deliveries![0]!.codingArtifacts; delete view.deliveries![0]!.evidence!.tests[0]!.log; });
  await expect(page.getByText('此版本未保存代码差异，无法提供补丁或改动统计。', { exact: true })).toBeVisible();
  await expect(page.getByText('此版本未保存命令日志。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /下载补丁|下载审阅文本|下载日志/ })).toHaveCount(0);
});

test('AC-RD-A41: artifacts for another SHA are hidden and cannot be downloaded', async ({ page }) => {
  await fixture(page, (view) => { view.deliveries![0]!.codingArtifacts!.commitSha = 'f'.repeat(40); });
  await expect(page.getByRole('alert')).toContainText('验证版本不一致');
  await expect(page.getByLabel('代码差异', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /下载补丁|下载审阅文本/ })).toHaveCount(0);
});

test('AC-RD-A41: the first failed verification is not synthesized into a delivered version', async ({ page }) => {
  await fixture(page, (view) => {
    const failed = delivery(1);
    view.task.state = 'failed'; view.task.deliveryVersion = 1;
    view.deliveries = [];
    view.evidence = { ...failed.evidence!, id: 'verify_failed_1', deliveryVersion: 1, passed: false, codingArtifacts: failed.codingArtifacts };
    view.pending = null;
  });
  await expect(page.getByRole('region', { name: '最近验证记录', exact: true })).toContainText('尚未成为可验收交付');
  await expect(page.locator('#rd-task-delivery')).toContainText('还没有交付版本');
  await expect(page.getByLabel('交付版本')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toHaveCount(0);
});

test('AC-RD-A41: failed rework evidence remains visible alongside the earlier delivery', async ({ page }) => {
  await fixture(page, (view) => {
    const failed = delivery(2);
    view.task.state = 'failed'; view.task.deliveryVersion = 1;
    view.deliveries = [delivery(1)];
    view.evidence = { ...failed.evidence!, id: 'verify_failed_2', deliveryVersion: 2, passed: false, codingArtifacts: failed.codingArtifacts };
    view.evidence.tests[0]!.exitCode = 1; view.evidence.tests[0]!.failed = 1;
    view.evidence.tests[0]!.log!.text = 'version=2\nactual failing command\n';
    view.pending = null;
  });
  const latest = page.getByRole('region', { name: '最近验证记录', exact: true });
  await expect(latest).toContainText('尚未成为可验收交付');
  await expect(latest).toContainText('检查未通过');
  await latest.getByText('查看命令日志', { exact: true }).click();
  await expect(latest.getByLabel('命令日志', { exact: true })).toContainText('actual failing command');
  const download = page.waitForEvent('download');
  await latest.getByRole('button', { name: '下载补丁', exact: true }).click();
  const failedPatch = await download;
  expect(failedPatch.suggestedFilename()).toBe('T-2001-verification-verify_failed_2.patch');
  expect(await downloadContents(failedPatch)).toBe(patch(2));
  await expect(page.locator('#rd-task-delivery .rd-diff-line[data-kind="add"]')).toContainText('value = 1');
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toHaveCount(0);
});

test('AC-RD-A42: long code lines scroll within the mobile evidence panel in both themes', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, (view) => { view.deliveries![0]!.codingArtifacts!.patch.text += '+' + 'long-code-'.repeat(80) + '\n'; });
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('.rd-app')).toHaveAttribute('data-theme', theme);
    await page.getByLabel('代码差异', { exact: true }).scrollIntoViewIfNeeded();
    const size = await page.evaluate(() => ({ width: innerWidth, doc: document.documentElement.scrollWidth, layout: document.querySelector('.rd-task-layout')!.scrollWidth }));
    expect(size.doc).toBeLessThanOrEqual(size.width);
    expect(size.layout).toBeLessThanOrEqual(size.width - 64);
    const code = await page.getByLabel('代码差异', { exact: true }).evaluate((e) => ({ width: e.clientWidth, scroll: e.scrollWidth }));
    expect(code.scroll).toBeGreaterThan(code.width);
    await page.screenshot({ path: info.outputPath(`coding-mobile-${theme}.png`) });
  }
});
