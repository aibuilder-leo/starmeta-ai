import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { ExplorationSource, SignalLink, type ExplorationSignal } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import { sanitizeEvidenceText } from '../evidence-text';

export class ExplorationFailure extends Error {}

const Feed = SignalLink.extend({ anchor: z.string().trim().min(2).max(140).optional() });
export type Feed = z.infer<typeof Feed>;
export type Source = Omit<ExplorationSignal, 'relevance'>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

// Only deployment-owned public subscriptions. No URL, search term, request header or redirect from the project or model.
export function explorationFeeds(raw: string | undefined) {
  const map = new Map<string, Feed[]>();
  if (!raw?.trim()) return map;
  try {
    const groups = z.record(z.string().min(1).max(128), z.array(Feed).min(3).max(6)).parse(JSON.parse(raw));
    for (const [id, feeds] of Object.entries(groups)) {
      const urls = new Set<string>();
      for (const feed of feeds) {
        const url = new URL(feed.url);
        if (url.href !== feed.url || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
          isIP(url.hostname) || /(?:^|\.)(?:localhost|local|internal|lan|home|corp|test|invalid)$/i.test(url.hostname) ||
          urls.has(url.href)) throw Error();
        urls.add(url.href);
      }
      if (!['research','competitor','market'].every(kind => feeds.some(feed => feed.kind === kind))) throw Error();
      map.set(id, feeds);
    }
    return map;
  } catch {
    throw new Error('STARMATE_EXPLORATION_FEEDS 需按项目指定不同的公开 HTTPS 资料，包括友商、研究和市场');
  }
}

export function cleanText(value: string, max: number) {
  const result = sanitizeEvidenceText(value, { maxBytes: max * 4 });
  return result.text.replace(/[\u202A-\u202E\u2066-\u2069]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, max);
}

export function excerpt(body: string, anchor?: string) {
  const text = body.replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/giu,' ')
    .replace(/<!--[\s\S]*?-->|<[^>]*>/gu,' ').replace(/&(?:nbsp|#160);/gu, ' ')
    .replace(/&quot;/gu, '"').replace(/&#(?:x27|39);/giu, "'").replace(/&amp;/gu, '&')
    .replace(/\s+/gu,' ').trim();
  const start = anchor ? text.indexOf(anchor) : 0;
  if (start < 0) return '';
  return cleanText(text.slice(start, start + 880), 880);
}

async function collect(feed: Feed, index: number, signal: AbortSignal): Promise<Source> {
  const { anchor, ...link } = feed;
  try {
    const res = await fetch(link.url, { redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]), headers: { accept: 'text/html, application/json, text/plain' } });
    if (!res.ok || !res.body || !/^(?:text\/(?:html|plain)|application\/(?:json|xhtml\+xml))\b/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel();
      throw Error();
    }
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 2_500_000) throw Error();
        parts.push(chunk.value);
      }
    } finally { await reader.cancel(); }
    const value = excerpt(Buffer.concat(parts).toString('utf8'), anchor);
    if (value.length < 30) throw Error();
    return { ...link, id: 'S' + (index + 1), fetchedAt: new Date().toISOString(), excerpt: value,
      digest: digest(value) };
  } catch {
    throw new ExplorationFailure('未取得有效资料「' + link.title + '」，请检查连接和摘录位置后重试。');
  }
}

export async function collectSources(feeds: Feed[], signal: AbortSignal) {
  const cancel = new AbortController();
  try {
    return await Promise.all(feeds.map((feed,i) => collect(feed,i,AbortSignal.any([signal,cancel.signal]))));
  } finally { cancel.abort(); }
}

// Read only the operator-mounted bundle. An absent or invalid capture must never trigger network access.
export async function snapshotSources(path: string, projectId: string, feeds: Feed[], signal: AbortSignal): Promise<Source[]> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 1024 * 1024) throw Error();
    const file = JSON.parse(await readFile(path, { encoding:'utf8', signal })) as unknown;
    const sources = z.record(z.string(), z.array(ExplorationSource).min(3).max(6)).parse(file)[projectId];
    if (!sources || sources.length !== feeds.length) throw Error();
    return feeds.map((feed,i) => {
      const source = sources[i]!;
      if (source.id !== 'S' + (i+1) || source.url !== feed.url || source.kind !== feed.kind || source.title !== feed.title ||
        source.digest !== digest(source.excerpt) || Date.parse(source.fetchedAt) > Date.now() ||
        source.excerpt.length < 30 || cleanText(source.excerpt,880) !== source.excerpt ||
        (feed.anchor && !source.excerpt.startsWith(feed.anchor))) throw Error();
      return { ...source, fromSnapshot: true };
    });
  } catch {
    throw new ExplorationFailure('公开资料快照不可用或与项目来源不一致，请重新采集并核对挂载。');
  }
}
