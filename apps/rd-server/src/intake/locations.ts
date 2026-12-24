import type { WorkspaceBackend } from '../runtime-files';
import { posix } from 'node:path';

/** Use literal UI text and identifiers from a card. Never take a glob, path or regex from it. */
function terms(text: string) {
  const found = new Set<string>();
  for (const [token] of text.toLowerCase().matchAll(/[\p{Script=Han}]{2,}|[a-z][a-z0-9_]{3,47}/gu)) {
    if (/^[a-z]/.test(token) || token.length <= 4) found.add(token);
    else for (let i = 0; i <= token.length - 4 && found.size < 64; i++) found.add(token.slice(i, i + 4));
    if (found.size >= 64) break;
  }
  return [...found];
}

/** Best-effort navigation hints for a local repair. The model still has to inspect the files. */
export async function issueLocations(backend: Pick<WorkspaceBackend, 'list'|'readText'>, paths: string[], text: string) {
  const needles = terms(text);
  if (!needles.length) return [];
  const files = new Set<string>();
  for (const scope of paths) {
    if (!scope.endsWith('/**')) { files.add(scope); continue; }
    const root = scope.slice(0, -3);
    const listing = await backend.list(root, true, true).catch(() => null);
    for (const entry of listing?.entries ?? []) {
      if (entry.kind === 'file' && entry.path.startsWith(root + '/')) files.add(entry.path);
    }
  }
  const hits: Array<{path:string; matches: Array<{term:string; line:number}>}> = [];
  const tests = new Map<string,string>();
  const frequency = new Map<string, number>();
  let bytes = 0, scanned = 0;
  for (const path of files) {
    if (path.length > 240 || !/\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|swift|rb|html|css|scss|json)$/i.test(path)) continue;
    if (++scanned > 2000 || bytes >= 48 * 1024 * 1024) break;
    const content = await backend.readText(path).catch(() => null);
    if (!content) continue;
    bytes += Buffer.byteLength(content);
    if (/(^|[/.])(?:__tests__|tests?|specs?)[/.]/i.test(path)) tests.set(path, content.slice(0, 4096));
    const lower = content.toLowerCase();
    const matches = [];
    for (const term of needles) {
      const at = lower.indexOf(term);
      if (at < 0) continue;
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
      matches.push({ term, line: lower.slice(0, at).split('\n').length });
    }
    if (matches.length) hits.push({path, matches});
  }
  // Prefer specific labels over names repeated in many unrelated files.
  const weight = (term: string) => Math.min(term.length, 8) / frequency.get(term)!;
  const ranked = hits.map(({path,matches}) => {
    matches.sort((a,b) => weight(b.term) - weight(a.term));
    return { path, line: matches[0]!.line, score: matches.reduce((n,m) => n + weight(m.term), 0) };
  }).sort((a,b) => b.score - a.score || a.path.localeCompare(b.path));
  const sources = ranked.filter(hit => !tests.has(hit.path)).slice(0, 4);
  const related = ranked.filter(hit => tests.has(hit.path) && sources.some(source =>
    tests.get(hit.path)!.includes('/' + posix.basename(source.path))));
  return [...sources, ...(related.length ? related : ranked.filter(hit => tests.has(hit.path)))]
    .slice(0, 6).map(({path,line}) => ({path,line}));
}
