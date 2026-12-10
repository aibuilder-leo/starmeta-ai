import { useEffect, useMemo, useRef, useState } from 'react';
import { v3Link } from './copy';
import { SearchIcon } from './icons';
import type { Overview } from './types';

interface PaletteItem {
  id: string;
  group: '页面' | '项目' | '员工' | '工作项';
  label: string;
  hint?: string;
  path: string;
  keywords: string;
}

export function CommandPalette({ open, overview, readOnly, onClose }: {
  open: boolean;
  overview: Overview | null;
  readOnly: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement;
    setQuery('');
    setActiveIndex(0);
    dialog.showModal();
    inputRef.current?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      { id: 'nav:desk', group: '页面', label: '工作台', hint: '派活与待处理总览', path: '/desk', keywords: 'desk gongzuotai 工作台 首页' },
      { id: 'nav:work', group: '页面', label: '工作项', hint: '全部工作项列表', path: '/w', keywords: 'work tasks gongzuoxiang 工作项 列表' },
      ...(!readOnly ? [
        { id: 'nav:chat', group: '页面' as const, label: '对话', hint: '与研发员工对话协作', path: '/chat', keywords: 'chat duihua 对话' },
        { id: 'nav:duties', group: '页面' as const, label: '值守', hint: '定时与事件触发职责', path: '/duties', keywords: 'duties zhishou 值守 职责' },
      ] : []),
      { id: 'nav:settings', group: '页面', label: '设置', hint: '账号、运行与审计', path: '/settings', keywords: 'settings shezhi 设置 审计' },
    ];
    for (const project of overview?.projects ?? []) {
      list.push({
        id: `prj:${project.id}`,
        group: '项目',
        label: project.name,
        hint: project.baseBranch,
        path: `/p/${encodeURIComponent(project.id)}`,
        keywords: `${project.name} ${project.id} ${project.baseBranch ?? ''} 项目`,
      });
    }
    for (const employee of overview?.employees ?? []) {
      list.push({
        id: `emp:${employee.id}`,
        group: '员工',
        label: employee.name,
        hint: employee.skillLabel || '未设定',
        path: `/e/${encodeURIComponent(employee.id)}`,
        keywords: `${employee.name} ${employee.id} ${employee.skillLabel ?? ''} 员工`,
      });
    }
    const seen = new Set<string>();
    for (const item of [...(overview?.inbox ?? []), ...(overview?.active ?? []), ...(overview?.recent ?? [])]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      list.push({
        id: `work:${item.id}`,
        group: '工作项',
        label: item.title,
        hint: `${item.publicNumber} · ${item.employee.name}`,
        path: `/w/${encodeURIComponent(item.publicNumber)}`,
        keywords: `${item.publicNumber} ${item.title} ${item.employee.name} ${item.projectName ?? ''}`,
      });
    }
    return list;
  }, [overview, readOnly]);

  const filtered = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return items.slice(0, 14);
    return items.filter((item) => {
      const hay = `${item.group} ${item.label} ${item.hint ?? ''} ${item.keywords}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    }).slice(0, 18);
  }, [items, query]);

  const safeIndex = filtered.length ? Math.min(activeIndex, filtered.length - 1) : 0;

  const choose = (item: PaletteItem) => {
    onClose();
    location.hash = v3Link(item.path);
  };

  if (!open) return null;
  return (
    <dialog ref={ref} className="v3-dialog v3-dialog-md v3-cmd-dialog" aria-label="快速跳转" data-testid="command-palette"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}>
      <div className="v3-cmd-head">
        <SearchIcon size={16} />
        <input ref={inputRef} className="v3-cmd-input" type="search" value={query}
          placeholder="搜索页面、项目、员工或工作项编号…" aria-label="搜索跳转目标"
          onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
          onKeyDown={(event) => {
            if (!filtered.length) return;
            if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex((safeIndex + 1) % filtered.length); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex((safeIndex + filtered.length - 1) % filtered.length); }
            else if (event.key === 'Home') { event.preventDefault(); setActiveIndex(0); }
            else if (event.key === 'End') { event.preventDefault(); setActiveIndex(filtered.length - 1); }
            else if (event.key === 'Enter') { event.preventDefault(); const target = filtered[safeIndex]; if (target) choose(target); }
          }} />
        <kbd className="v3-kbd">Esc</kbd>
      </div>
      <ul className="v3-cmd-list" role="listbox" aria-label="搜索结果">
        {filtered.length === 0 ? (
          <li className="v3-cmd-empty">没有匹配的项目、员工或工作项。</li>
        ) : filtered.map((item, index) => (
          <li key={item.id} role="option" aria-selected={index === safeIndex}>
            <button type="button" className={`v3-cmd-item${index === safeIndex ? ' v3-cmd-item-active' : ''}`}
              onMouseEnter={() => setActiveIndex(index)} onClick={() => choose(item)}>
              <span className="v3-chip">{item.group}</span>
              <span className="v3-grow v3-ellipsis v3-cmd-label">{item.label}</span>
              {item.hint && <span className="v3-tiny v3-ellipsis v3-cmd-hint">{item.hint}</span>}
            </button>
          </li>
        ))}
      </ul>
      <div className="v3-cmd-foot">
        <span>↑↓ 选择</span>
        <span>Enter 跳转</span>
        <span>⌘/Ctrl + K 打开</span>
      </div>
    </dialog>
  );
}
