import { posix } from 'node:path';
import type { WorkspaceBackend } from './runtime-files';

const MAX_MAP_BYTES = 6 * 1024;
const MANIFESTS = new Set(['package.json', 'pnpm-workspace.yaml', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'Makefile']);
const DOCS = new Set(['AGENTS.md', 'README.md', 'CONTRIBUTING.md']);
const EXCLUDED = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor']);

export interface RepoMap {
  issueLocations?: Array<{path: string; line: number}>;
  topLevel: string[];
  tree: string[];
  manifests: string[];
  scripts: string[];
  docs: string[];
  /** Counts over the bounded directory listing. */
  languages: Array<{ extension: string; count: number }>;
  truncated: boolean;
}

export async function buildRepoMap(backend: Pick<WorkspaceBackend, 'list' | 'readText'>, locations?: RepoMap['issueLocations']): Promise<RepoMap> {
  const map: RepoMap = { topLevel: [], tree: [], manifests: [], scripts: [], docs: [], languages: [], truncated: false };
  if (locations?.length) map.issueLocations = locations;
  const listing = await backend.list('.', true, true).catch(() => ({ entries: [], truncated: true }));
  map.truncated = listing.truncated;
  const cap = <Item>(items: Item[], limit: number) => {
    map.truncated ||= items.length > limit;
    return items.slice(0, limit);
  };
  const entries = listing.entries.filter(({ path, kind }) => {
    const parts = path.split('/');
    if (kind === 'file') parts.pop();
    return !parts.some((part) => EXCLUDED.has(part));
  }).sort((a, b) => a.path.localeCompare(b.path));
  const files = entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path);
  map.topLevel = cap(entries.filter((entry) => !entry.path.includes('/')).map((entry) => entry.path), 60);
  map.tree = cap(entries.filter((entry) => entry.kind === 'directory' && entry.path.split('/').length <= 2).map((entry) => entry.path), 150);
  map.manifests = cap(files.filter((path) => MANIFESTS.has(posix.basename(path))), 20);
  map.docs = cap(entries.filter(({ path, kind }) => kind === 'directory' ? posix.basename(path) === 'docs' : DOCS.has(posix.basename(path))).map(({ path }) => path), 10);

  if (files.includes('package.json')) {
    try {
      const manifest = JSON.parse(await backend.readText('package.json')) as { scripts?: unknown };
      if (manifest.scripts && typeof manifest.scripts === 'object' && !Array.isArray(manifest.scripts)) {
        map.scripts = cap(Object.keys(manifest.scripts).sort(), 40);
      }
    } catch { map.truncated = true; }
  }

  const counts = new Map<string, number>();
  for (const path of files) {
    const extension = posix.extname(path).slice(1).toLowerCase();
    if (extension) counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  map.languages = cap([...counts].map(([extension, count]) => ({ extension, count }))
    .sort((a, b) => b.count - a.count || a.extension.localeCompare(b.extension)), 5);

  for (const entries of [map.languages, map.docs, map.scripts, map.manifests, map.tree, map.topLevel, map.issueLocations ?? []]) {
    while (entries.length && Buffer.byteLength(JSON.stringify(map), 'utf8') > MAX_MAP_BYTES) {
      entries.pop();
      map.truncated = true;
    }
  }
  return map;
}
