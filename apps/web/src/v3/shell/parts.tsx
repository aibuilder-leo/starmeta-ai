import { useEffect, useState } from 'react';
import { Portrait } from './Portrait';
import { StarMark } from './Brand';
import type { V3Employee } from '../types';

const palette = ['#7972ef', '#5d9bff', '#fe8758', '#aa7ce6', '#f3b642', '#ef7b9c', '#5dbac3'];
export const meColor = '#444556';

// Display alias only. Mentions and saved employee names retain their original spelling.
export function agentName(name: string) {
  return name === '星伴' ? 'SkyCoder' : name;
}

export function AssistantMark() {
  return <span aria-hidden="true" className="av lg assistant-mark"><StarMark/></span>;
}

const roleNames: Record<string, string> = { architect: '架构师', 'fullstack-engineer': '全栈研发', 'backend-engineer': '后端研发', 'review-engineer': '评审员', 'test-engineer': '测试研发' };
export function employeeRole(employee: V3Employee): string {
  const template = employee.templateName;
  if (template && template !== employee.templateId) return template;
  return roleNames[employee.templateId] || employee.positionName || template || employee.skillLabel || employee.responsibility || '数字员工';
}

function variantOf(id:string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash;
}

export function Av({ name, color, lg }: { name: string; color: string; lg?: boolean }) {
  return <span className={lg ? 'av lg' : 'av'} style={{ background: color }}>{Array.from(name).at(name.startsWith('小')||name.startsWith('阿') ? -1 : 0)}</span>;
}

export function EmpAv({ employee, lg }: { employee: Pick<V3Employee, 'id' | 'color' | 'name'>; lg?: boolean }) {
  const variant = variantOf(employee.id);
  return <Portrait large={!!lg} color={employee.color || palette[variant % palette.length]!} variant={variant}/>;
}

export function Ring({ pct, size = 44 }: { pct: number; size?: number }) {
  const r = size / 2 - 4, c = 2 * Math.PI * r;
  return (
    <svg className="ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <circle cx={size / 2} cy={size / 2} r={r} className="rbg" />
      <circle cx={size / 2} cy={size / 2} r={r} className="rfg" strokeDasharray={c} strokeDashoffset={c * (1 - pct)} />
    </svg>
  );
}

export function Typing() {
  return <span className="typing"><i /><i /><i /></span>;
}

/** 与演示稿一致：进入时播放一次 fade-in，结束后去掉这个类（演示稿切换页签时重建内容、不带 fade-in）。 */
export function useFadeIn(key: string): { className: string; onAnimationEnd: () => void } {
  const [on, setOn] = useState(true);
  useEffect(() => setOn(true), [key]);
  return { className: on ? 'fade-in' : '', onAnimationEnd: () => setOn(false) };
}
