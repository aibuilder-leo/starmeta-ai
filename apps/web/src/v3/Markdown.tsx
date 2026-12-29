import { Fragment, memo, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { highlight } from './highlight';
import { MarkdownCopy } from './MarkdownCopy';
import './markdown.css';

type Tree = ReturnType<typeof fromMarkdown>;
type Node = Tree['children'][number];
type Table = Extract<Node, { type: 'table' }>;
type MarkdownProps = { text: string; className?: string; headingTag?: 'h2' | 'h3'; assistantReply?: boolean;
  meetingLinks?: readonly { href: string; title: string }[] | undefined };
const options = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

function safeHref(raw: string | undefined) {
  if (!raw || !/^https?:\/\//i.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && (url.protocol === 'http:' || url.protocol === 'https:')) return url.href;
  } catch { /* A malformed destination is only text. */ }
}

type Highlighted = Awaited<ReturnType<typeof highlight>>;

function CodeText({ lang, code }: { lang: string; code: string }) {
  const [highlighted, setHighlighted] = useState<{ code: string; lang: string; lines: Highlighted }>();
  useEffect(() => {
    if (!lang || code.length > 16000 || code.split('\n').some(line => line.length > 1000)) return;
    let active = true;
    // Streaming text stays selectable while syntax colours load.
    const timer = window.setTimeout(() => {
      void import('./highlight').then(module => active ? module.highlight(code, lang) : undefined).then(lines => {
        if (active && lines) setHighlighted({ code, lang, lines });
      }).catch(() => { /* Plain code is still readable and copyable. */ });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [code, lang]);
  if (!highlighted?.lines || highlighted.code !== code || highlighted.lang !== lang) return code;
  return highlighted.lines.map((line, i) => <Fragment key={i}>{i ? '\n' : null}{line.map(token => {
    const colors = { '--light-token': token.variants.light?.color, '--dark-token': token.variants.dark?.color } as CSSProperties;
    return <span className="v3-code-token" key={token.offset} style={colors}>{token.content}</span>;
  })}</Fragment>);
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [wrap, setWrap] = useState(false);
  return <div className="v3-md-pre-wrap">
    <div className="v3-md-pre-head">
      <span className="v3-mono v3-tiny">{lang || 'text'}</span>
      <button type="button" className="v3-md-wrap" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>自动换行</button>
      <MarkdownCopy text={code} code />
    </div>
    <pre className="v3-md-pre" data-wrap={wrap || undefined} tabIndex={0} role="group" aria-label={lang ? lang + ' 代码' : '代码'}><code><CodeText code={code} lang={lang} /></code></pre>
  </div>;
}

export function SourceCode({ path, code }: { path?: string; code: string }) {
  const lang = path?.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase() ?? '';
  return <div className="v3-md shell-answer"><CodeBlock lang={lang} code={code}/></div>;
}

function DataTable({ node, render }: { node: Table; render: (values: Node[]) => ReactNode }) {
  const [header, ...rows] = node.children;
  const area = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ left: false, right: false, pinned: false });
  useEffect(() => {
    const box = area.current;
    const table = box?.querySelector('table');
    if (!box || !table) return;
    const update = () => {
      const left = box.scrollLeft > 1;
      const right = box.scrollWidth - box.scrollLeft - box.clientWidth > 1;
      const first = table.rows[0]?.cells[0]?.offsetWidth ?? 0;
      const pinned = (left || right) && first > 0 && first < box.clientWidth * .4;
      setView(prev => prev.left === left && prev.right === right && prev.pinned === pinned ? prev : { left, right, pinned });
    };
    const resize = new ResizeObserver(update);
    resize.observe(box);
    resize.observe(table);
    box.addEventListener('scroll', update);
    update();
    return () => { resize.disconnect(); box.removeEventListener('scroll', update); };
  }, []);
  const move = (direction: number) => {
    const box = area.current;
    if (!box) return;
    const fixed = view.pinned ? box.querySelector('th')?.offsetWidth ?? 0 : 0;
    box.scrollBy({ left: direction * Math.max(1, box.clientWidth - fixed - 20) });
  };
  const wide = view.left || view.right;
  if (!header) return null;
  const cells = (row: Table['children'][number], heading: boolean) => header.children.map((_, index) => {
    const value = row.children[index];
    const content = value ? render(value.children) : null;
    const style = { textAlign: node.align?.[index] ?? undefined };
    return heading ? <th key={index} scope="col" style={style}>{content}</th> : <td key={index} style={style} data-align={style.textAlign}>{content}</td>;
  });
  return <div className="v3-md-grid">
    <div className="v3-md-table" ref={area} data-pinned={view.pinned || undefined}
      tabIndex={wide ? 0 : undefined} role="group" aria-label={wide ? '表格，可横向滚动' : '表格'}>
      <table>
        <thead><tr>{cells(header, true)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>{cells(row, false)}</tr>)}</tbody>
      </table>
    </div>
    {wide && <div className="v3-md-nav">
      <span>共 {header.children.length} 列，可左右滚动</span>
      <button type="button" aria-label="向左滚动表格" disabled={!view.left} onClick={() => move(-1)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3-5 5 5 5" /></svg>
      </button>
      <button type="button" aria-label="向右滚动表格" disabled={!view.right} onClick={() => move(1)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
      </button>
    </div>}
  </div>;
}

function renderTree(tree: Tree, source: string, headingTag: MarkdownProps['headingTag'], assistantReply: boolean, meetingLinks: MarkdownProps['meetingLinks']) {
  const definitions = new Map<string, string>();
  const literal = (node: Node) => source.slice(node.position?.start.offset, node.position?.end.offset);
  function collect(nodes: Node[], depth: number) {
    if (depth > 32) return;
    for (const node of nodes) {
      if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      else if ('children' in node) collect(node.children, depth + 1);
    }
  }
  collect(tree.children, 0);
  function render(node: Node, depth: number, inLink = false): ReactNode {
    if (depth > 32) return literal(node);
    const children = (values: Node[]) => values.map((child, i) => <Fragment key={i}>{render(child, depth + 1, inLink || node.type === 'link' || node.type === 'linkReference')}</Fragment>);
    switch (node.type) {
      case 'text':
        if (inLink || !meetingLinks?.length) return node.value;
        // Only trusted source metadata resolves a citation. Leave code and existing link labels alone.
        return node.value.split(/(\[纪要[1-3]\])/u).map((part, i) => {
          const link = i % 2 ? meetingLinks[Number(part[3]) - 1] : undefined;
          return link ? <a key={i} className="v3-md-link" href={link.href} title={link.title}>{part}</a> : part;
        });
      case 'html': return node.value;
      case 'break': return <br />;
      case 'thematicBreak': return <hr />;
      case 'emphasis': return <em>{children(node.children)}</em>;
      case 'strong': return <strong>{children(node.children)}</strong>;
      case 'delete': return <del>{children(node.children)}</del>;
      case 'inlineCode': return <code className="v3-md-code">{node.value}</code>;
      case 'paragraph': return <p className="v3-md-p">{children(node.children)}</p>;
      case 'heading': {
        const Tag = headingTag ?? (node.depth <= 2 ? 'h4' : 'h5');
        return <Tag className="v3-md-heading" data-depth={node.depth}>{children(node.children)}</Tag>;
      }
      case 'blockquote': return <blockquote className="v3-md-quote">{children(node.children)}</blockquote>;
      case 'list': return node.ordered
        ? <ol className="v3-md-list" start={node.start ?? 1}>{children(node.children)}</ol>
        : <ul className="v3-md-list">{children(node.children)}</ul>;
      case 'listItem': {
        // Some older replies wrapped just one bullet in a bare paragraph. Never interpret HTML or alter code samples.
        const first = node.children[0];
        const text = assistantReply && node.children.length === 1 && first?.type === 'html'
          ? /^<p>([^<>\r\n]+)<\/p>[ \t]*$/u.exec(first.value)?.[1] : undefined;
        return <li className={node.checked == null ? undefined : 'v3-md-task'}>
          {node.checked != null && <input type="checkbox" aria-label={node.checked ? '已完成' : '未完成'} checked={node.checked} disabled />}
          {text ? <p className="v3-md-p">{text}</p> : children(node.children)}
        </li>;
      }
      case 'link': case 'linkReference': {
        const href = safeHref(node.type === 'link' ? node.url : definitions.get(node.identifier));
        return href ? <a className="v3-md-link" href={href} target="_blank" rel="noopener noreferrer">{children(node.children)}</a>
          : <>{children(node.children)}</>;
      }
      // A reply must never initiate a remote image request or embed active markup.
      case 'image': case 'imageReference': return <span>{node.alt || '图片'}</span>;
      case 'definition': return null;
      case 'footnoteReference': return <sup>[{node.label ?? node.identifier}]</sup>;
      case 'footnoteDefinition': return <div className="v3-md-note">[{node.label ?? node.identifier}] {children(node.children)}</div>;
      case 'table': {
        // Avoid expanding a sparse, untrusted table into an unbounded number of cells.
        if ((node.children[0]?.children.length ?? 0) * node.children.length > 12000) return <pre className="v3-md-pre">{literal(node)}</pre>;
        return <DataTable node={node} render={children} />;
      }
      case 'code': {
        // Some older transcripts contain a stray annotated fence immediately before a second named block.
        const opener = node.meta && /^`{3}([\w.+-]+)[ \t]*\n/m.exec(node.value);
        if (opener && literal(node).startsWith('```' + node.lang)) {
          const first = literal(node).split('\n', 1)[0];
          return <><p className="v3-md-p">{first}{'\n'}{node.value.slice(0, opener.index)}</p>
            <CodeBlock lang={opener[1] ?? ''} code={node.value.slice(opener.index + opener[0].length)} /></>;
        }
        return <CodeBlock lang={node.lang ?? ''} code={node.value} />;
      }
      default: return literal(node);
    }
  }
  return tree.children.map((node, i) => <Fragment key={i}>{render(node, 0)}</Fragment>);
}

/** Captions and buttons cannot contain links or code controls. Clip only after parsing. */
export function markdownText(source: string) {
  if (!/[#*_~[\]<>`|\\\n]|^\s*(?:[-+]|\d+[.)])\s/u.test(source)) return source;
  function read(node: Node, depth: number): string {
    if (depth > 32 || node.type === 'definition') return '';
    if ('value' in node) return node.value;
    if ('alt' in node) return node.alt || '图片';
    if ('children' in node) {
      const separator = ['table','tableRow','list','listItem','blockquote'].includes(node.type) ? ' ' : '';
      return node.children.map(child=>read(child,depth+1)).join(separator);
    }
    return ' ';
  }
  try {
    return fromMarkdown(source, options).children.map(node=>read(node,0)).join(' ').trim() || source;
  } catch { return source; }
}

/** Render only explicit React elements. Untrusted HTML is never passed to the browser as markup. */
export const Markdown = memo(function Markdown({ text, className, headingTag, assistantReply = false, meetingLinks }: MarkdownProps) {
  if (!text?.trim()) return null;
  let children: ReactNode;
  try {
    children = renderTree(fromMarkdown(text, options), text, headingTag, assistantReply, meetingLinks);
  } catch {
    children = <p className="v3-md-p">{text}</p>;
  }
  return <div className={className ? 'v3-md ' + className : 'v3-md'}>{children}</div>;
});

export function TaskText({ text }: { text: string }) {
  return <Markdown text={text} className="shell-answer task-text" />;
}
