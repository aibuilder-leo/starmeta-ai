import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import type { DesktopCase, DesktopCheck, DesktopProof, DesktopStep } from '@starmeta-ai/contracts/rd';
import { DesktopBlocked, now, requireDesktop, routes } from './recipes';
import type { openTurn } from './turn';

type Relay = Awaited<ReturnType<typeof openTurn>>;
type SaveFrame = (image: Buffer) => Promise<string>;
export type StudioPlan = { ids: DesktopCase[]; edit: string; query: string };
const name = '巡检助手';

async function rpc<T>(page: Page, method: string, payload: object): Promise<T> {
  return page.evaluate(async request => {
    const r = await fetch('/agentkit', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request) });
    const msg = await r.json() as { result?: { ok: boolean; value: T } };
    if (!r.ok || !msg.result?.ok) throw Error('Studio Host RPC unavailable');
    return msg.result.value;
  }, { method, payload, rpcId: 'desktop-' + Date.now() });
}

export async function checkHost(page: Page) {
  const health = await rpc<{ baseline: { actual: string; compatible: boolean }; contract: { compatible: boolean } }>(page, 'host/compatibility', {});
  requireDesktop(health.baseline.compatible && health.contract.compatible, 'Studio 插件与 Host 不兼容');
  return health.baseline.actual;
}

export async function exercise(page: Page, plan: StudioPlan, relay: Relay, save: SaveFrame, signal: AbortSignal) {
  const checks: DesktopCheck[] = [];
  let turn: DesktopProof['turn'];
  const button = (label: string) => page.getByRole('button', { name: label, exact: true });
  const side = page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '智能体', exact: true });
  const card = page.locator('[data-studio-agent-card]').filter({ hasText: name });
  const detail = page.locator('[data-studio-agent-workbench]');
  const search = page.getByRole('searchbox', { name: '搜索 Agent' });
  const description = page.getByPlaceholder('例如：企业知识库问答与资料检索');
  let agentId = '';

  // Run chat in the initial empty session, then list/detail, then the unsaved
  // edit. Never navigate away from an unsaved form to make a later check pass.
  for (const id of ['M01', 'D01', 'D02', 'D03'] as const) {
    if (!plan.ids.includes(id)) continue;
    const steps: DesktopStep[] = [];
    const frame = async (observed: string) => {
      signal.throwIfAborted();
      const image = await page.screenshot({ animations: 'disabled', scale: 'css',
        mask: [page.locator('input[type="password"],[data-private]')] });
      steps.push({ action: routes[id].actions[steps.length]!, observed, image: await save(image), at: now() });
    };
    const finish = (ok: boolean, actual: string) => checks.push({ id, outcome: ok ? 'pass' : 'fail', actual, steps });
    try {
      signal.throwIfAborted();
      if (id === 'M01') {
        const box = page.locator('[role="textbox"][contenteditable="true"]:visible').first();
        await box.waitFor();
        const selector = page.getByRole('button', { name: /选择模型|Select model/ }).filter({ visible: true }).first();
        await selector.waitFor();
        // The toolbar mounts before the active profile has been read from the Host.
        const limit = Date.now() + 15_000;
        while (!(await selector.getAttribute('aria-label'))?.includes(relay.env.OPENAI_MODEL_NAME)) {
          requireDesktop(Date.now() < limit, '实际选择的模型与任务配置不一致');
          await delay(150, undefined, { signal });
        }
        const initial = page.locator('[data-row-key^="session:"]');
        requireDesktop(await initial.count() === 1 && (await initial.innerText()).trim() === '新会话'
          && !(await box.innerText()).trim(), '不是干净的初始会话');
        await frame('新会话，已选 ' + relay.env.OPENAI_MODEL_NAME);
        relay.arm();
        await box.fill(relay.prompt);
        await box.press('Enter');
        await frame('从输入框发出分段标记，等待回复');
        await page.getByText(relay.marker, { exact: true }).last().waitFor({ timeout: 135_000 });
        await page.getByRole('button', { name: /^(停止生成|停止回复|Stop generating)$/ }).first()
          .waitFor({ state: 'hidden', timeout: 15_000 });
        const row = page.locator('[data-row-key^="session:"]');
        await row.first().waitFor();
        requireDesktop(await row.count() === 1, '无法唯一定位本轮会话');
        turn = relay.result((await row.getAttribute('data-row-key'))?.slice(8) ?? '');
        await frame('可见回复为 ' + turn.marker);
        finish(true, '窗口回复、Host 会话与独立上游请求一致');
        continue;
      }
      if (!agentId) {
        // Only seed data uses Host RPC. All product interactions below are
        // performed through the visible Studio window.
        const created = await rpc<{ metadata: { id: string } }>(page, 'agents/create-local', {
          name, runtimeType: 'dsh-native', spec: { instructions: { system: '仅用于本地桌面验收。' }, bindings: { modelProfileId: 'default' } },
        });
        agentId = created.metadata.id;
        requireDesktop(agentId.startsWith('ar-local-'), '没有创建独立的本地测试草稿');
        await side.click();
        await page.getByRole('navigation', { name: '智能体页面' }).getByRole('button', { name: '我的智能体', exact: true }).click();
      } else if (await detail.isVisible()) {
        await button('返回智能体列表').click();
      }
      await card.waitFor();
      requireDesktop(await card.getAttribute('data-studio-agent-card') === agentId, '当前列表不属于本轮草稿');
      await frame('本地草稿「巡检助手」可见');
      if (id === 'D02') {
        await button('仅本地').click();
        await search.fill(plan.query);
        await search.press('Enter');
        await page.locator('[data-studio-agent-list][aria-busy=true]').waitFor({ state: 'hidden' });
        await card.waitFor();
        requireDesktop(await button('仅本地').getAttribute('aria-pressed') === 'true'
          && await search.inputValue() === plan.query, '筛选条件没有生效');
        await frame('「仅本地」，搜索「' + plan.query + '」，命中巡检助手');
      }
      await card.click();
      await detail.waitFor();
      requireDesktop(await detail.getAttribute('data-studio-agent-workbench') === agentId, '详情对应的智能体不符');
      await button('编辑本地智能体').waitFor();
      await frame('本地详情可见，侧栏「智能体」已激活');
      requireDesktop(await side.getAttribute('aria-current') === 'page', '侧栏当前入口已变化，需重新走查');

      if (id === 'D03') {
        const readDraft = () => rpc<{ metadata: { revision: number }; spec: unknown }>(page, 'agents/local-get', { agentId });
        const before = await readDraft();
        requireDesktop(before.metadata.revision != null && before.spec, '缺少草稿的初始修订');
        await button('编辑本地智能体').click();
        await description.fill(plan.edit);
        requireDesktop(await description.inputValue() === plan.edit, '测试文字未成功输入');
        await frame('修改描述为「' + plan.edit + '」，未保存');
        await side.click();
        await delay(550, undefined, { signal });
        const present = await description.isVisible() && await description.inputValue() === plan.edit;
        const after = await readDraft();
        const unchanged = after.metadata.revision === before.metadata.revision && JSON.stringify(after.spec) === JSON.stringify(before.spec);
        const actual = (present ? '仍在编辑，输入完整' : '离开编辑或未保存的文字丢失')
          + (unchanged ? '，Host 草稿修订与内容未变' : '，Host 草稿已改变');
        await frame(actual);
        finish(present && unchanged, actual);
      } else {
        await side.click();
        await card.waitFor({ timeout: 2400 }).catch(() => {});
        const returned = await card.isVisible() && !(await detail.isVisible())
          && await card.getAttribute('data-studio-agent-card') === agentId;
        const retained = id === 'D01' || (returned && await search.inputValue() === plan.query
          && await button('仅本地').getAttribute('aria-pressed') === 'true');
        const actual = !returned ? (await detail.isVisible() ? '点击一次后仍停在详情页，列表未显示' : '未找到原列表项')
          : !retained ? '回到了列表，但搜索值或「仅本地」筛选已丢失'
            : id === 'D01' ? '一次点击返回列表，原草稿可见' : '回到列表，查询、筛选与匹配项均保留';
        await frame(actual);
        finish(returned && retained, actual);
      }
    } catch (error) {
      signal.throwIfAborted();
      const actual = error instanceof DesktopBlocked ? error.message : id === 'M01' ? relay.error()
        : '无法完成「' + (routes[id].actions[steps.length] ?? id) + '」，请核对窗口、入口和 Host';
      await frame(actual).catch(() => {});
      checks.push({ id, outcome: 'blocked', steps, actual });
      break;
    }
  }
  return { checks, ...(turn ? { turn } : {}) };
}
