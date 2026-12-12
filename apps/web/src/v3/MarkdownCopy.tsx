import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from './icons';

async function writeText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
  }
  // The internal HTTP workbench has no async clipboard. Copy only on an explicit gesture.
  const focus = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.style.cssText = 'position:fixed;inset:0 auto auto -10000px;width:1px;height:1px;';
  document.body.append(area);
  try {
    area.select();
    return document.execCommand('copy');
  } catch { return false; }
  finally {
    area.remove();
    if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
  }
}

export function MarkdownCopy({ text, code = false }: { text: string; code?: boolean }) {
  const [status, setStatus] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = await writeText(text);
    setStatus(ok ? '已复制' : '复制失败，请手动选择');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(''), ok ? 1800 : 4000);
  };
  const label = code ? '复制代码' : '复制回复';
  return <button type="button" className="v3-md-copy" onClick={() => void copy()} aria-label={label} title={code ? label : '复制回复的 Markdown 原文'}>
    {status === '已复制' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
    <span aria-live="polite">{status || (code ? '复制' : '复制回复')}</span>
  </button>;
}
