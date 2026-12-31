import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { states, type Item } from './path-items';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { Shot } from './Evidence';

type Edge = { d: string; selected: boolean };
function Branches({ children, current }: { children: ReactNode; current?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, draw] = useState<Edge[]>([]);
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const viewport = canvas.parentElement!;
    const source = canvas.querySelector('.wc-project')!;
    const render = () => {
      const base = canvas.getBoundingClientRect();
      const lines: Edge[] = [];
      function link(from: Element, to: Element, selected: boolean) {
        const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
        const x = a.right - base.left, y = a.top + a.height / 2 - base.top;
        const x2 = b.left - base.left, y2 = b.top + b.height / 2 - base.top;
        const mid = (x + x2) / 2;
        lines.push({ d: `M${x} ${y} C${mid} ${y},${mid} ${y2},${x2} ${y2}`, selected });
      }
      canvas.querySelectorAll('.wc-branch').forEach(branch => {
        const area = branch.querySelector('.wc-root')!;
        link(source, area, !!branch.querySelector('.wc-path[data-active=true]'));
        branch.querySelectorAll('.wc-path').forEach(node => link(area, node, node.getAttribute('data-active') === 'true'));
      });
      draw(lines.sort((a, b) => Number(a.selected) - Number(b.selected)));
    };
    const observer = new ResizeObserver(render);
    observer.observe(canvas);
    canvas.querySelectorAll('.wc-branch, .wc-project, .wc-path').forEach(el => observer.observe(el));
    viewport.addEventListener('scroll', render, { passive: true });
    render();
    return () => { observer.disconnect(); viewport.removeEventListener('scroll', render); };
  }, [children, current]);
  return <div className="wc-canvas" ref={ref}>
    <svg aria-hidden="true" className="wc-wires">{edges.map((edge, i) =>
      <path key={i} d={edge.d} data-active={edge.selected}/>)}</svg>
    {children}
  </div>;
}

type Props = {
  project: { id: string; name: string }; items: Item[]; active?: Item; tree: boolean;
  selectable(item: Item): boolean; selection: string[]; onSelect(ids: string[]): void; onFocus(id: string): void;
};
export function PathGraph({ project, items, active, tree, selectable, selection, onSelect, onFocus }: Props) {
  const art = (item: Item) => {
    const chosen = selection.includes(item.id);
    return <div key={item.id} className="wc-path" data-active={active?.id === item.id}>
      {selectable(item) && <input type="checkbox" checked={chosen} aria-label={'走查 ' + item.title}
        disabled={!chosen && selection.length >= 5}
        onChange={e => onSelect(e.target.checked ? [...selection, item.id] : selection.filter(id => id !== item.id))}/>}
      <button onClick={() => onFocus(item.id)} aria-pressed={item.id === active?.id}>
        <strong title={item.title}>{item.title}</strong>
        <small><span className="wc-legend" data-state={item.status}>{item.frames[0]?.http && item.status === 'captured' ? '已实测' : states[item.status]}</span>
          {item.frames[0]?.http ? ' · ' + (item.route ? item.route.actions.length + ' 次请求' : '接口声明') : item.route ? ' · ' + item.route.actions.length + ' 步' : item.restricted ? ' · 未操作' : ' · ' + item.frames.length + ' 张实拍'}
          {!tree && ' · ' + item.area}</small>
        <WorkspaceIcon name="chevron" size={14}/>
      </button>
    </div>;
  };
  if (!items.length) return <div className="wc-no-match">没有匹配的路径，试试其他关键词或状态。</div>;
  if (!tree) return <div className="wc-list">{items.map(art)}</div>;
  const groups = [...new Set(items.map(r => r.area))];
  return <div className="wc-tree">
    <Branches current={active?.id}>
      <div className="wc-project">
        <span><WorkspaceIcon name="folder" size={24}/></span>
        <strong title={project.name}>{project.name}</strong>
        <small>{groups.length} 个功能区</small>
      </div>
      <div className="wc-areas">{groups.map(name => {
        const nodes = items.filter(r => r.area === name);
        const selected = nodes.find(r => r.id === active?.id);
        const illustration = [selected, ...nodes].find(r => r && !r.restricted && (r.frames.length > 1 || r.id === 'entry'));
        const shot = illustration?.frames.at(-1);
        const http = shot?.http;
        return <div className="wc-branch" key={name}>
          <button className="wc-root" data-active={!!selected} onClick={() => onFocus(nodes[0]!.id)} aria-label={'查看功能区 ' + name}>
            {http ? <div className="wc-thumb wc-endpoint"><b>{http.method}</b>
              <code>{http.path.split('/').filter(Boolean).at(-1)}</code>
              <small>HTTP {http.status}{http.code !== undefined && ' · 业务码 ' + http.code}</small></div> :
              shot?.image ? <div className="wc-thumb"><Shot project={project.id} address={shot.image} label={name + '实拍'}/></div> :
              <div className="wc-placeholder"><WorkspaceIcon name={nodes[0]?.restricted ? 'shield' : 'panel'} size={23}/></div>}
            <span><WorkspaceIcon name={nodes[0]?.restricted ? 'shield' : 'folder'} size={15}/>
              <strong title={name}>{name}</strong><small>{nodes.length}</small></span>
          </button>
          <div className="wc-nodes">{nodes.map(art)}</div>
        </div>;
      })}</div>
    </Branches>
  </div>;
}
