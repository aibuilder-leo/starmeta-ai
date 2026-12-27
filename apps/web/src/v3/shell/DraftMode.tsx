import { useState } from 'react';
import { analysisThenBuild, suggestsCodeAnalysis } from '@starmeta-ai/contracts/rd/browser';
import { WorkspaceIcon } from './WorkspaceIcon';

type Mode = 'chat' | 'analysis' | 'task';

// Suggestions can only prepare a private draft. A separate decision starts the task.
export function suggestedMode(value: string): Mode {
  const text = value.replace(/\s+/gu, '');
  if (!text || /只聊|仅聊天|只讨论|先讨论|先不做|(?:别|不用|不要)(?:派活|建任务|创建任务|读代码|读取代码)/u.test(text)) return 'chat';
  const request = text.replace(/^(?:请|麻烦)?你?(?:帮我|给我|帮忙)?/u, '');
  if (suggestsCodeAnalysis(text)) return 'analysis';
  if (/^(?:不要|不用|别|无需|先别|不必)/u.test(request)) return 'chat';
  if (analysisThenBuild(request)) return 'task';
  if (/^(?:只读)?(?:分析|梳理|看看|介绍|解读|看|排查|定位)(?:一下|下)?(?:当前|这个|该|本|咱们|我们|的)*(?:代码库|代码仓库|仓库|项目代码|项目)(?:[，,。！!？?吧、：:]|的|中|里|代码结构|结构|架构|入口|主要模块|目录结构|$)/u.test(request)
      || /^只读(?:排查|分析|检查|查看)/u.test(request)
      || (request !== text && /^(?:排查|定位)(?:一下|下)?.+/u.test(request))) return 'analysis';
  if (/[?？]|(?:吗|呢|么)[。！!]?$/u.test(text) || /怎么|如何|为什么|是否|能否|多久|不要改|先不改|不用改|别改|只读|只分析|先分析|先给|只给/u.test(text)) return 'chat';
  const action = request.replace(/^直接/u, '');
  if (/^(?:修复|修好|修一下|重构|修改代码|改一下代码).+|^补充?(?:回归测试|单测|测试)/u.test(action)) return 'task';
  return request !== text && /^(?:实现|开发(?!票|者)|新增).+/u.test(action) ? 'task' : 'chat';
}

export function useDraftMode(scope: string, text: string, suggest: boolean) {
  const [choices, setChoices] = useState<Map<string,Mode>>(() => new Map());
  const choose = (choice?: Mode) => setChoices(previous => {
    const next = new Map(previous);
    if (choice) next.set(scope, choice);
    else next.delete(scope);
    return next;
  });
  const mode = choices.get(scope) ?? (suggest ? suggestedMode(text) : 'chat');
  return {mode, choose};
}

export function DraftMode({ mode, busy, select }: { mode: Mode; busy: boolean; select: (mode: Mode) => void }) {
  return <div className="draft-modes">
    <div role="group" aria-label="发送方式">
      <button type="button" disabled={busy} onClick={() => select('chat')} aria-pressed={mode === 'chat'}>
        <WorkspaceIcon name="chat" size={15}/>{mode === 'chat' ? '聊天' : '仅聊天'}</button>
      <button type="button" disabled={busy} onClick={() => select('analysis')} aria-pressed={mode === 'analysis'}>
        <WorkspaceIcon name="analyze" size={15}/>分析代码库</button>
      <button type="button" disabled={busy} onClick={() => select('task')} aria-pressed={mode === 'task'}>
        <WorkspaceIcon name="terminal" size={15}/>安排开发</button>
    </div>
    <span role="status">{mode === 'analysis' ? '只读分析 · 确认后才会查看代码' :
      mode === 'task' ? '起草任务 · 确认后员工才会开始' : '只讨论文字，不读取项目代码'}</span>
  </div>;
}
