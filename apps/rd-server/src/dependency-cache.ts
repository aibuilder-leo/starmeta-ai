import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { ContentHash, ProjectCommand, RepositoryPath, canonicalJson, sha256 } from '@starmeta-ai/contracts/rd';
import { git } from './git';

export interface DependencyCacheInput {
  repoPath: string;
  cacheRoot: string;
  commands: ProjectCommand[];
  environmentVersion?: string;
  signal?: AbortSignal;
}

export interface DependencyCacheResult {
  status: 'hit' | 'miss' | 'saved' | 'skipped' | 'rejected';
  key: string;
  reason?: string;
}

const Entry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('directory'), path: RepositoryPath }).strict(),
  z.object({ kind: z.literal('file'), path: RepositoryPath, sha256: ContentHash, size: z.number().int().nonnegative(), mode: z.number().int().min(0).max(0o777) }).strict(),
  z.object({ kind: z.literal('symlink'), path: RepositoryPath, target: z.string().min(1) }).strict(),
]);
type Entry = z.infer<typeof Entry>;
const Manifest = z.object({
  schemaVersion: z.literal(1), key: ContentHash, treeHash: ContentHash, entries: z.array(Entry),
}).strict();
class CacheRejected extends Error {}
const aborted = (signal?: AbortSignal) => signal?.throwIfAborted();
const ordered = (entries: Entry[]) => [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const treeHash = (entries: Entry[]) => sha256(canonicalJson(ordered(entries)));

function inside(root: string, path: string): boolean {
  const value = relative(root, path);
  return value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith('../'));
}

async function rootDirectory(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CacheRejected('unsafe_root');
  return realpath(path);
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** Stream through an O_NOFOLLOW descriptor; copy data, never pnpm's hard links. */
async function hashFile(path: string, signal?: AbortSignal, destination?: string, mode?: number): Promise<{ sha256: string; size: number; mode: number }> {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const stat = await source.stat();
    if (!stat.isFile()) throw new CacheRejected('unsupported_file');
    if (destination) output = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode ?? stat.mode & 0o777);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let size = 0;
    while (true) {
      aborted(signal);
      const { bytesRead } = await source.read(buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) break;
      const bytes = buffer.subarray(0, bytesRead);
      hash.update(bytes);
      size += bytesRead;
      if (output) {
        let offset = 0;
        while (offset < bytesRead) offset += (await output.write(bytes, offset, bytesRead - offset)).bytesWritten;
      }
    }
    if (size !== stat.size) throw new CacheRejected('source_changed');
    return { sha256: 'sha256:' + hash.digest('hex'), size, mode: stat.mode & 0o777 };
  } finally {
    await output?.close();
    await source.close();
  }
}

export async function dependencyCacheKey(input: Pick<DependencyCacheInput, 'repoPath' | 'commands' | 'environmentVersion' | 'signal'>): Promise<string> {
  const root = await rootDirectory(resolve(input.repoPath));
  const tracked = git(root, ['ls-files', '-z', '--cached'], root);
  if (tracked.status !== 0) throw new CacheRejected('unversioned_source');
  // Prepare hooks and patch files can change installed dependencies without a lock
  // change. Freeze all tracked inputs, not just their command string or manifests.
  const files: Array<{ path: string; sha256: string; size?: number; mode?: number; kind: 'file' | 'symlink' }> = [];
  for (const path of [...new Set(tracked.stdout.split('\0').filter(Boolean))].sort()) {
    aborted(input.signal);
    RepositoryPath.parse(path);
    const full = join(root, path);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) files.push({ path, kind: 'symlink', sha256: sha256(await readlink(full)) });
    else if (stat.isFile()) files.push({ path, kind: 'file', ...await hashFile(full, input.signal) });
    else throw new CacheRejected('unsupported_tracked_input');
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return sha256(canonicalJson({
    schemaVersion: 2, sourceTreeHash: sha256(canonicalJson(files)), commands: input.commands.map((command) => ProjectCommand.parse(command)),
    node: process.versions.node, platform: process.platform, arch: process.arch,
    environmentVersion: input.environmentVersion ?? 'local-default',
  }));
}

async function scanModules(root: string, signal?: AbortSignal, destination?: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  const visit = async (prefix: string) => {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      aborted(signal);
      const path = prefix ? prefix + '/' + entry.name : entry.name;
      RepositoryPath.parse(path);
      const full = join(root, path);
      if (entry.isDirectory()) {
        entries.push({ kind: 'directory', path });
        if (destination) await mkdir(join(destination, path), { mode: 0o700 });
        await visit(path);
      } else if (entry.isFile()) {
        const file = await hashFile(full, signal, destination ? join(destination, path) : undefined);
        entries.push({ kind: 'file', path, ...file });
      } else if (entry.isSymbolicLink()) {
        const link = await readlink(full);
        const lexical = resolve(dirname(full), link);
        let target: string;
        try { target = await realpath(full); } catch { throw new CacheRejected('unresolved_symlink'); }
        if (!inside(root, target)) throw new CacheRejected('symlink_escape');
        // Preserve internal topology; canonicalize aliases such as macOS /var -> /private/var.
        // The resolved target must be inside this node_modules tree in every case.
        const normalized = relative(dirname(full), inside(root, lexical) ? lexical : target) || '.';
        entries.push({ kind: 'symlink', path, target: normalized });
        if (destination) await symlink(normalized, join(destination, path));
      } else throw new CacheRejected('unsupported_file');
    }
  };
  await visit('');
  return ordered(entries);
}

async function validCache(cachePath: string, key: string, signal?: AbortSignal) {
  const root = await rootDirectory(cachePath);
  const children = (await readdir(root)).sort();
  if (canonicalJson(children) !== canonicalJson(['manifest.json', 'node_modules'])) throw new CacheRejected('unknown_metadata');
  const manifestPath = join(root, 'manifest.json');
  const metadataStat = await lstat(manifestPath);
  if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || metadataStat.size > 16 * 1024 * 1024) throw new CacheRejected('invalid_metadata');
  const metadata = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let manifest: z.infer<typeof Manifest>;
  try { manifest = Manifest.parse(JSON.parse(await metadata.readFile('utf8'))); }
  finally { await metadata.close(); }
  if (manifest.key !== key || treeHash(manifest.entries) !== manifest.treeHash) throw new CacheRejected('cache_key_mismatch');
  if (new Set(manifest.entries.map((entry) => entry.path)).size !== manifest.entries.length) throw new CacheRejected('duplicate_metadata');
  const modulesRoot = await rootDirectory(join(root, 'node_modules'));
  const observed = await scanModules(modulesRoot, signal);
  // The cache is sealed read-only; compare original modes from its immutable metadata.
  const modes = new Map(manifest.entries.filter((entry) => entry.kind === 'file').map((entry) => [entry.path, entry.mode]));
  const normalized = observed.map((entry) => entry.kind === 'file' ? { ...entry, mode: modes.get(entry.path) ?? entry.mode } : entry);
  if (treeHash(normalized) !== manifest.treeHash) throw new CacheRejected('cache_content_mismatch');
  return { root: modulesRoot, manifest };
}

async function seal(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) await seal(path);
    else if (entry.isFile()) await chmod(path, 0o400);
  }
  await chmod(root, 0o500);
}

async function cleanup(root: string): Promise<void> {
  if (!await exists(root)) return;
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) await cleanup(join(root, entry.name));
  }
  await rm(root, { recursive: true, force: true });
}

function rejected(error: unknown, key: string): DependencyCacheResult {
  return { status: 'rejected', key, reason: error instanceof CacheRejected ? error.message : 'invalid_or_unavailable_cache' };
}

export async function saveDependencyCache(input: DependencyCacheInput): Promise<DependencyCacheResult> {
  let key = '';
  let staging: string | undefined;
  try {
    key = await dependencyCacheKey(input);
    const repo = await rootDirectory(resolve(input.repoPath));
    if (!await exists(join(repo, 'node_modules'))) return { status: 'skipped', key, reason: 'no_root_node_modules' };
    const modulesRoot = await rootDirectory(join(repo, 'node_modules'));
    await mkdir(resolve(input.cacheRoot), { recursive: true, mode: 0o700 });
    const cacheRoot = await rootDirectory(resolve(input.cacheRoot));
    const target = join(cacheRoot, key.slice('sha256:'.length));
    staging = await mkdtemp(join(cacheRoot, '.save-'));
    const destination = join(staging, 'node_modules');
    await mkdir(destination, { mode: 0o700 });
    const entries = await scanModules(modulesRoot, input.signal, destination);
    const manifest = Manifest.parse({ schemaVersion: 1, key, entries, treeHash: treeHash(entries) });
    await writeFile(join(staging, 'manifest.json'), canonicalJson(manifest), { flag: 'wx', mode: 0o600 });
    await validCache(staging, key, input.signal);
    if (await exists(target)) {
      const existing = await validCache(target, key, input.signal);
      if (existing.manifest.treeHash !== manifest.treeHash) throw new CacheRejected('immutable_cache_conflict');
      return { status: 'saved', key };
    }
    await seal(staging);
    await chmod(staging, 0o700);
    try { await rename(staging, target); }
    catch (error) {
      if (!await exists(target)) throw error;
      const existing = await validCache(target, key, input.signal);
      if (existing.manifest.treeHash !== manifest.treeHash) throw new CacheRejected('immutable_cache_conflict');
    }
    await chmod(target, 0o500);
    return { status: 'saved', key };
  } catch (error) { return rejected(error, key); }
  finally { if (staging) await cleanup(staging); }
}

export async function restoreDependencyCache(input: DependencyCacheInput): Promise<DependencyCacheResult> {
  let key = '';
  let staging: string | undefined;
  try {
    key = await dependencyCacheKey(input);
    const repo = await rootDirectory(resolve(input.repoPath));
    const destination = join(repo, 'node_modules');
    if (await exists(destination)) {
      if ((await lstat(destination)).isSymbolicLink()) throw new CacheRejected('unsafe_root');
      return { status: 'skipped', key, reason: 'destination_exists' };
    }
    if (!await exists(resolve(input.cacheRoot))) return { status: 'miss', key };
    const cacheRoot = await rootDirectory(resolve(input.cacheRoot));
    const target = join(cacheRoot, key.slice('sha256:'.length));
    if (!await exists(target)) return { status: 'miss', key };
    const source = await validCache(target, key, input.signal);
    staging = await mkdtemp(join(repo, '.dependency-restore-'));
    const copied = await scanModules(source.root, input.signal, staging);
    const originalModes = new Map(source.manifest.entries.filter((entry) => entry.kind === 'file').map((entry) => [entry.path, entry.mode]));
    for (const entry of copied) {
      if (entry.kind === 'file') {
        entry.mode = originalModes.get(entry.path) ?? entry.mode;
        await chmod(join(staging, entry.path), entry.mode);
      }
    }
    if (treeHash(copied) !== source.manifest.treeHash) throw new CacheRejected('cache_content_mismatch');
    aborted(input.signal);
    if (await exists(destination)) return { status: 'skipped', key, reason: 'destination_exists' };
    await rename(staging, destination);
    return { status: 'hit', key };
  } catch (error) { return rejected(error, key); }
  finally { if (staging) await cleanup(staging); }
}
