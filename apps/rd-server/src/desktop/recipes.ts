import { createHash } from 'node:crypto';
import type { DesktopCase, DesktopProof, DesktopRoute } from '@starmeta-ai/contracts/rd';

export const digest = (value: string | Buffer) => 'sha256:' + createHash('sha256').update(value).digest('hex');
export const now = () => new Date().toISOString();
export const studioFile = (path: string) => /^(?:src\/client\/(?:[\w-]+\/)*[\w-][\w.-]*\.mjs|tests\/[\w-][\w.-]*\.test\.mjs)$/.test(path);
const open = '打开「我的智能体」', enter = '打开巡检助手详情', sidebar = '点侧栏「智能体」';
const local = '隔离配置中有一个本地巡检助手。';
export const routes: Record<DesktopCase, DesktopRoute> = {
  D01: { id: 'D01', title: '详情返回列表', source: 'src/client/pages/agents.mjs', prerequisite: local,
    actions: [open, enter, sidebar], expected: '一次点击回到列表，详情退出，原智能体可见。' },
  D02: { id: 'D02', title: '保留搜索和筛选', source: 'src/client/pages/agents.mjs', prerequisite: local,
    actions: [open, '选「仅本地」并搜索', enter, sidebar], expected: '返回列表时搜索值、筛选和匹配项均保留。' },
  D03: { id: 'D03', title: '保护未保存的编辑', source: 'src/client/pages/agent-form.mjs', prerequisite: local + '未发布，无云端操作。',
    actions: [open, enter, '修改描述，不保存', sidebar], expected: '仍在编辑，输入完整，Host 上的草稿修订与内容未变。' },
  M01: { id: 'M01', title: '真实模型回合', source: 'src/client/entry.mjs', prerequisite: '已配置可用的 DSH 模型和专用本机工作区。',
    actions: ['核对模型和空会话', '发出本轮随机指令', '核对可见回复和模型回执'], expected: '可见回复、独立模型请求、会话记录对应本轮标记。' },
};

export function complete(proof: DesktopProof, ids: DesktopCase[]) {
  return proof.checks.length === ids.length && ids.every(id => {
    const c = proof.checks.find(item => item.id === id);
    return c && c.outcome !== 'blocked' && c.steps.length === routes[id].actions.length
      && c.steps.every((step, i) => step.action === routes[id].actions[i]);
  });
}

// Never count an infrastructure failure, a changed binary, an old profile or a
// missed probe as a reproducible defect.
export function sameCandidate(a: DesktopProof, b: DesktopProof) {
  return a.sha === b.sha && a.client === b.client && a.host === b.host && a.plugin === b.plugin
    && a.dsh === b.dsh && a.arch === b.arch && a.electron === b.electron && a.profile !== b.profile && a.id !== b.id;
}

export class DesktopBlocked extends Error {}
export function requireDesktop(value: unknown, reason: string): asserts value {
  if (!value) throw new DesktopBlocked(reason);
}
