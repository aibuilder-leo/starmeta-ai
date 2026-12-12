import { useEffect, useState } from 'react';
import type { V3Employee } from '../types';

/** 与演示稿一致的小部件：头像与进度环。 */
const palette = ['#AF52DE', '#0071E3', '#FF9500', '#34C759', '#FF2D55', '#5856D6', '#00C7BE'];
export const starColor = '#5856D6';
export const meColor = '#8E8E93';

const roleNames: Record<string, string> = { architect: '架构师', 'fullstack-engineer': '全栈研发', 'backend-engineer': '后端研发', 'review-engineer': '评审员', 'test-engineer': '测试研发' };
export function employeeRole(employee: V3Employee): string {
  const template = employee.templateName;
  if (template && template !== employee.templateId) return template;
  return roleNames[employee.templateId] || employee.positionName || template || employee.skillLabel || employee.responsibility || '数字员工';
}

export function colorOf(employee: Pick<V3Employee, 'id' | 'color'>): string {
  if (employee.color) return employee.color;
  let hash = 0;
  for (const char of employee.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length]!;
}

export function Av({ name, color, lg }: { name: string; color: string; lg?: boolean }) {
  return <span className={lg ? 'av lg' : 'av'} style={{ background: color }}>{Array.from(name).at(name.startsWith('小')||name.startsWith('阿') ? -1 : 0)}</span>;
}

export function EmpAv({ employee, lg }: { employee: Pick<V3Employee, 'id' | 'color' | 'name'>; lg?: boolean }) {
  return <Av name={employee.name} color={colorOf(employee)} {...(lg ? { lg } : {})} />;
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
