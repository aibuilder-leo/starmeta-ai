import type { CSSProperties } from 'react';

const paths = {
  home: <><path d="m3 10 9-7 9 7v10H15v-6H9v6H3z" /></>,
  employees: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14.8c1.6.8 2.6 2.5 3 5.2" /></>,
  teams: <><circle cx="8" cy="9" r="3" /><circle cx="16" cy="9" r="3" /><path d="M2.5 19c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5M10.5 19c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5" /></>,
  projects: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  settings: <><path d="m12 3-8 3v6c0 4.5 3.4 8.2 8 9 4.6-.8 8-4.5 8-9V6z" /><path d="m9 12 2 2 4-4" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
  moon: <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  arrow: <path d="M12 19V5m-5 5 5-5 5 5" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  spark: <><path d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3z" /></>,
  chevron: <path d="m9 5 7 7-7 7" />,
  check: <path d="m5 12 4 4L19 6" />,
} as const;

export function Icon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}
export function Avatar({ name, employeeId, small = false, large = false, className = '' }: { name: string; employeeId?: string; small?: boolean; large?: boolean; className?: string }) {
  // An employee keeps the same palette entry across views and after a rename.
  // Template previews have no employee identity yet, so their label is the seed.
  const colorIndex = Array.from(employeeId ?? name).reduce((hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0, 0) % 5;
  return <span className={`rd-avatar${small ? ' rd-avatar-small' : large ? ' rd-avatar-large' : ''}${className ? ` ${className}` : ''}`} style={{ '--employee-color': `var(--employee-color-${colorIndex})` } as CSSProperties} aria-hidden="true">{Array.from(name)[0] ?? '员'}</span>;
}
export function Meter({ value, label }: { value: number; label: string }) {
  return <div className="rd-meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)}><i style={{ '--meter-scale': Math.max(0, Math.min(1, value / 100)) } as CSSProperties} /></div>;
}
