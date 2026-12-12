import { Fragment, type ReactNode, useState } from 'react';
import { CheckIcon, CopyIcon } from './icons';

function safeHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function renderInline(text: string): ReactNode[] {
  const token = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(token)) {
    const index = match.index ?? 0;
    if (index > last) out.push(text.slice(last, index));
    const full = match[0];
    if (full.startsWith('`') && full.endsWith('`')) {
      out.push(<code key={key++} className="v3-md-code">{full.slice(1, -1)}</code>);
    } else if (full.startsWith('**') && full.endsWith('**')) {
      out.push(<strong key={key++}>{full.slice(2, -2)}</strong>);
    } else if (match[2] && match[3]) {
      const href = safeHref(match[3]);
      if (href) {
        out.push(<a key={key++} className="v3-md-link" href={href} target="_blank" rel="noopener noreferrer">{match[2]}</a>);
      } else {
        out.push(full);
      }
    } else {
      out.push(full);
    }
    last = index + full.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };
  return (
    <div className="v3-md-pre-wrap">
      <div className="v3-md-pre-head">
        <span className="v3-mono v3-tiny">{lang || 'text'}</span>
        <button type="button" className="v3-md-copy" onClick={copy} aria-label="复制代码">
          {copied ? <><CheckIcon size={12} />已复制</> : <><CopyIcon size={12} />复制</>}
        </button>
      </div>
      <pre className="v3-md-pre" tabIndex={0} role="group" aria-label={lang ? lang + ' 代码' : '代码'}><code>{code}</code></pre>
    </div>
  );
}

type Block =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'p'; lines: string[] };

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }

    const fence = /^```([A-Za-z0-9._+-]*)\s*$/.exec(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang: fence[1] ?? '', code: codeLines.join('\n') });
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      i++;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ''));
        i++;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'quote', lines: quoteLines });
      continue;
    }

    // 未识别的围栏或空标题按普通文本展示，分段时也必须消费当前行。
    const para: string[] = [lines[i++]!];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^```/.test(lines[i]!) &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !/^>\s?/.test(lines[i]!)
    ) {
      para.push(lines[i]!);
      i++;
    }
    blocks.push({ kind: 'p', lines: para });
  }
  return blocks;
}

/** 轻量安全 Markdown 渲染：仅产出 React 节点，不注入原始 HTML。 */
export function Markdown({ text, className, headingTag }: { text: string; className?: string; headingTag?: 'h2' | 'h3' }) {
  const blocks = parseBlocks(text);
  if (blocks.length === 0) return null;
  return (
    <div className={className ? `v3-md ${className}` : 'v3-md'}>
      {blocks.map((block, index) => {
        if (block.kind === 'code') return <CodeBlock key={index} lang={block.lang} code={block.code} />;
        if (block.kind === 'heading') {
          const Tag = headingTag ?? (block.level <= 2 ? 'h4' : 'h5');
          return <Tag key={index} className="v3-md-heading">{renderInline(block.text)}</Tag>;
        }
        if (block.kind === 'ul') {
          return <ul key={index} className="v3-md-list">{block.items.map((item, idx) => <li key={idx}>{renderInline(item)}</li>)}</ul>;
        }
        if (block.kind === 'ol') {
          return <ol key={index} className="v3-md-list">{block.items.map((item, idx) => <li key={idx}>{renderInline(item)}</li>)}</ol>;
        }
        if (block.kind === 'quote') {
          return <blockquote key={index} className="v3-md-quote">{block.lines.map((line, idx) => (
            <Fragment key={idx}>{idx > 0 && <br />}{renderInline(line)}</Fragment>
          ))}</blockquote>;
        }
        return <p key={index} className="v3-md-p">{block.lines.map((line, idx) => (
          <Fragment key={idx}>{idx > 0 && <br />}{renderInline(line)}</Fragment>
        ))}</p>;
      })}
    </div>
  );
}
