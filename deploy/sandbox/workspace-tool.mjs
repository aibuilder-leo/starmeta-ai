import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, createReadStream, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readSync, fstatSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';

const [workspace, operation, ...args] = process.argv.slice(2);
const root = realpathSync(workspace);
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hashOf = (data) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const writeJson = (value) => process.stdout.write(JSON.stringify(value));
const excluded = new Set(['.git', '.ssh', '.aws', '.config', '.codex', '.local', 'node_modules']);
const mapExcluded = new Set(['dist', 'build', 'target', 'vendor']);
const isExcluded = (name) => excluded.has(name) || name.startsWith('.env') && !['.env.example', '.env.sample', '.env.template'].includes(name);

function workspacePath(relative, createParents = false) {
  if (relative === '.') return root;
  const parts = relative.split('/');
  if (relative.includes('\\') || relative.includes('\0') || /^[A-Za-z]:/.test(relative) ||
    parts.some((part) => !part || part === '.' || part === '..' || isExcluded(part))) throw new Error('invalid_path');
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let stat = lstatSync(current, { throwIfNoEntry: false });
    const isParent = index < parts.length - 1;
    if (!stat && isParent && createParents) {
      mkdirSync(current, { mode: 0o755 });
      stat = lstatSync(current);
    }
    if (stat?.isSymbolicLink() || isParent && !stat?.isDirectory() || stat && !stat.isDirectory() && !stat.isFile()) {
      throw new Error('invalid_path');
    }
  }
  return current;
}

async function readStdin(maxBytes, encodedLength, consume) {
  // WebSocket v4 has no stdin half-close. Framed callers complete at their declared byte count.
  const maxEncoded = Math.ceil(maxBytes / 3) * 4;
  const expected = encodedLength === undefined ? undefined : Number(encodedLength);
  if (expected !== undefined && (!/^(?:0|[1-9][0-9]*)$/.test(encodedLength) || expected > maxEncoded || expected % 4 !== 0)) {
    throw new Error('payload_length');
  }
  if (expected === 0) return;
  let length = 0, decoded = 0, pending = '', padded = false;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > (expected ?? maxEncoded)) throw new Error('payload_limit');
    pending += chunk.toString('latin1');
    const end = pending.length - pending.length % 4;
    if (end) {
      const encoded = pending.slice(0, end);
      pending = pending.slice(end);
      const bytes = Buffer.from(encoded, 'base64');
      if (padded || bytes.toString('base64') !== encoded) throw new Error('payload_encoding');
      if ((decoded += bytes.length) > maxBytes) throw new Error('payload_limit');
      consume(bytes);
      padded = encoded.endsWith('=');
    }
    if (length === expected) break;
  }
  if (pending || (expected !== undefined && length !== expected)) throw new Error('payload_length');
}

function readBounded(path, maxBytes) {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('not_regular_file');
    if (stat.size > maxBytes) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    const length = readSync(descriptor, bytes, 0, bytes.length, 0);
    if (length > maxBytes) return null;
    return bytes.subarray(0, length);
  } finally { closeSync(descriptor); }
}

function git(args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=' + root, ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) throw new Error('git_failed');
  return result.stdout.trim();
}

function *entries(relative, recursive, forMap = false) {
  const start = workspacePath(relative);
  const stat = lstatSync(start);
  if (stat.isFile()) {
    yield { path: relative, kind: 'file' };
    return;
  }
  for (const entry of readdirSync(start, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (isExcluded(entry.name) || (forMap && mapExcluded.has(entry.name)) || !entry.isDirectory() && !entry.isFile()) continue;
    const path = relative === '.' ? entry.name : relative + '/' + entry.name;
    if (entry.isFile()) yield { path, kind: 'file' };
    else {
      yield { path, kind: 'directory' };
      if (recursive) yield *entries(path, true, forMap);
    }
  }
}

function list(relative, recursive, forMap) {
  const rows = [];
  for (const entry of entries(relative, recursive, forMap)) {
    rows.push(entry);
    if (rows.length >= 1501) break;
  }
  return rows;
}

function search(query, { regex, glob, ignoreCase, maxResults = 100 }, scopes) {
  // The runtime gateway caps user patterns at 200 characters before bounded ASCII case folding.
  if (!query || query.length > (regex ? 800 : 300) || glob?.length > 200 ||
    !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) throw new Error('invalid_search');
  const pattern = regex ? new RegExp(query, ignoreCase ? 'isu' : 'su') : null;
  const literal = ignoreCase ? query.toLowerCase() : query;
  const hits = [];
  const visited = new Set();
  let inspected = 0;
  for (const scope of scopes) {
    for (const entry of entries(scope, true)) {
      if (++inspected > 1500) return { matches: hits, truncated: true };
      if (entry.kind !== 'file' || visited.has(entry.path)) continue;
      visited.add(entry.path);
      if (glob && !posix.matchesGlob(entry.path, glob)) continue;
      let text;
      try {
        const bytes = readBounded(workspacePath(entry.path), 256 * 1024);
        if (!bytes || bytes.includes(0)) continue;
        text = utf8.decode(bytes);
      } catch { continue; }
      const lines = regex ? text.split('\n') : text.split(/\r?\n/);
      if (regex && lines.at(-1) === '') lines.pop();
      for (const [index, line] of lines.entries()) {
        if (pattern ? pattern.test(line) : (ignoreCase ? line.toLowerCase() : line).includes(literal)) {
          hits.push({ path: entry.path, line: index + 1, text: line.slice(0, 500) });
          if (hits.length > maxResults) return { matches: hits, truncated: true };
        }
      }
    }
  }
  return { matches: hits, truncated: false };
}

async function writeFile(relative, expected, encodedLength) {
  const chunks = [];
  await readStdin(MAX_WRITE_BYTES, encodedLength, bytes => chunks.push(bytes));
  const bytes = Buffer.concat(chunks);
  const path = workspacePath(relative, !expected);
  const stage = join(dirname(path), '.starmate-edit-' + randomUUID());
  try {
    writeFileSync(stage, bytes, { flag: 'wx', mode: 0o600 });
    const stat = lstatSync(workspacePath(relative), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('not_regular_file');
    if (stat) chmodSync(stage, stat.mode & 0o777);
    const old = expected && stat ? readBounded(path, 2 * 1024 * 1024) : null;
    if (expected && (!old || hashOf(old) !== expected)) {
      process.exitCode = 42;
      return;
    }
    renameSync(stage, path);
  } finally { rmSync(stage, { force: true }); }
}

// The image may carry reviewed dependencies for a particular package/lock pair.
// Both work and verify start from the same files. Never run an install script here.
function restoreOfflineModules() {
  const cache = join(import.meta.dirname, 'offline');
  const target = join(root, 'node_modules');
  if (!existsSync(cache) || lstatSync(target, { throwIfNoEntry: false })) return;
  const parts = [];
  for (const name of ['package.json', 'pnpm-lock.yaml']) {
    const path = join(root, name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
    const bytes = readBounded(path, 8 * 1024 * 1024);
    if (!bytes) return;
    parts.push(hashOf(bytes).slice(7));
  }
  const source = join(cache, parts.join('-'));
  if (!existsSync(source)) return;
  const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', 'node_modules/'], { cwd: root });
  if (ignored.status !== 0) return;
  cpSync(source, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
}

async function importBundle(checkout, digest, ...framing) {
  const encodedLength = framing.pop();
  const shallowBase = framing[0];
  if (framing.length > 1 || (framing.length && !shaPattern.test(shallowBase))) throw new Error('invalid_boundary');
  if (!shaPattern.test(checkout) || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('invalid_bundle');
  const dir = mkdtempSync(join(tmpdir(), 'starmate-import-'));
  try {
    const path = join(dir, 'baseline.bundle');
    const fd = openSync(path, 'wx', 0o600);
    const hash = createHash('sha256');
    try {
      await readStdin(MAX_BUNDLE_BYTES, encodedLength, bytes => { hash.update(bytes); writeFileSync(fd, bytes); });
      if (!fstatSync(fd).size || 'sha256:' + hash.digest('hex') !== digest) throw new Error('invalid_bundle');
    } finally { closeSync(fd); }
    for (const entry of readdirSync(root)) rmSync(join(root, entry), { recursive: true, force: true });
    git(['init', '-q', '-b', 'main']);
    const heads = git(['bundle', 'list-heads', path]).split('\n');
    const head = /^(?:[0-9a-f]{40}|[0-9a-f]{64}) (refs\/starmate\/export\/[0-9a-f-]+)$/.exec(heads[0]);
    if (heads.length !== 1 || !head || !heads[0].startsWith(checkout + ' ')) throw new Error('invalid_bundle_head');
    if (shallowBase) writeFileSync(join(root, '.git', 'shallow'), shallowBase + '\n', { flag: 'wx', mode: 0o600 });
    git(['fetch', '-q', '--no-tags', '--', path, head[1]]);
    if (shallowBase) git(['merge-base', '--is-ancestor', shallowBase, checkout]);
    git(['checkout', '-q', '--detach', checkout]);
    restoreOfflineModules();
    process.stdout.write(git(['rev-parse', 'HEAD']));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function exportCandidate(base) {
  if (!shaPattern.test(base)) throw new Error('invalid_base');
  const head = git(['rev-parse', 'HEAD']);
  git(['merge-base', '--is-ancestor', base, head]);
  const dir = mkdtempSync(join(tmpdir(), 'starmate-export-'));
  try {
    const path = join(dir, 'candidate.bundle');
    const ref = 'refs/starmate/export/' + randomUUID();
    git(['update-ref', ref, head]);
    try { git(['bundle', 'create', path, ref]); }
    finally { git(['update-ref', '-d', ref, head]); }
    const stat = lstatSync(path);
    if (!stat.isFile() || !stat.size || stat.size > MAX_BUNDLE_BYTES) throw new Error('invalid_bundle');
    process.stdout.write(head + '\n');
    for await (const chunk of createReadStream(path, { encoding: 'base64', end: stat.size - 1 })) {
      if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}


// Checkpoints cover both the unpacked checkout and its Git object store.
const MAX_CHECKPOINT_BYTES = 512 * 1024 * 1024;
const MAX_CHECKPOINT_ENTRIES = 30_000;
const MAX_CHECKPOINT_MANIFEST_BYTES = 8 * 1024 * 1024;

function checkpointPath(relative) {
  const parts = relative.split('/');
  if (/^[A-Za-z]:/.test(relative) || relative.includes('\\') || relative.includes('\0') ||
    parts.some((part) => !part || part === '.' || part === '..')) throw new Error('invalid_checkpoint_path');
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    if (index < parts.length - 1 && !lstatSync(current).isDirectory()) throw new Error('invalid_checkpoint_path');
  }
  return current;
}

function fileFingerprint(path, budget) {
  const stat = lstatSync(path);
  budget.entries += 1;
  if (budget.entries > MAX_CHECKPOINT_ENTRIES) throw new Error('checkpoint_entries');
  const mode = stat.mode & 0o777;
  if (stat.isDirectory()) return ['directory', mode];
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(path, { encoding: 'buffer' });
    return ['link', mode, hashOf(target)];
  }
  if (!stat.isFile()) throw new Error('invalid_checkpoint_file');
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.mode !== stat.mode) {
      throw new Error('checkpoint_file_changed');
    }
    const hash = createHash('sha256');
    for (;;) {
      const length = readSync(descriptor, budget.buffer, 0, budget.buffer.length, null);
      if (!length) break;
      budget.bytes += length;
      if (budget.bytes > MAX_CHECKPOINT_BYTES) throw new Error('checkpoint_bytes');
      hash.update(budget.buffer.subarray(0, length));
    }
    return ['file', mode, 'sha256:' + hash.digest('hex')];
  } finally { closeSync(descriptor); }
}

function checkpointSnapshot(paths) {
  const budget = { bytes: 0, entries: 0, buffer: Buffer.alloc(64 * 1024) };
  const tracked = paths.map((path) => [path, fileFingerprint(checkpointPath(path), budget)]);
  const metadata = createHash('sha256');
  function visitGit(relative) {
    const full = checkpointPath(relative);
    const fingerprint = fileFingerprint(full, budget);
    metadata.update(JSON.stringify([relative, fingerprint]) + '\n');
    if (fingerprint[0] === 'directory') {
      for (const name of readdirSync(full).sort()) visitGit(relative + '/' + name);
    }
  }
  visitGit('.git');
  return { tracked, metadata: metadata.digest('hex') };
}

function captureCheckpoint(candidate) {
  if (!shaPattern.test(candidate) || git(['rev-parse', 'HEAD']) !== candidate) throw new Error('checkpoint_candidate');
  const trackedPaths = git(['ls-tree', '-rz', '--full-tree', candidate]).split('\0').filter(Boolean).map((entry) => {
    const tab = entry.indexOf('\t');
    const header = /^(?:100644|100755|120000) blob (?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.slice(0, tab));
    if (!header || tab < 0) throw new Error('unsupported_checkpoint_entry');
    return entry.slice(tab + 1);
  });
  const snapshot = checkpointSnapshot(trackedPaths);
  const bytes = Buffer.from(JSON.stringify(snapshot), 'utf8');
  if (bytes.length > MAX_CHECKPOINT_MANIFEST_BYTES) throw new Error('checkpoint_manifest');
  const id = randomUUID();
  writeFileSync(join(tmpdir(), 'starmate-checkpoint-' + id), bytes, { flag: 'wx', mode: 0o600 });
  process.stdout.write(id + ':' + hashOf(bytes));
}

function verifyCheckpoint(handle) {
  const match = /^([0-9a-f-]{36}):(sha256:[0-9a-f]{64})$/.exec(handle);
  if (!match) throw new Error('invalid_checkpoint');
  const manifest = readBounded(join(tmpdir(), 'starmate-checkpoint-' + match[1]), MAX_CHECKPOINT_MANIFEST_BYTES);
  if (!manifest || hashOf(manifest) !== match[2]) throw new Error('checkpoint_manifest_changed');
  const snapshot = JSON.parse(manifest);
  const current = checkpointSnapshot(snapshot.tracked.map(([path]) => path));
  process.stdout.write(JSON.stringify(current) === JSON.stringify(snapshot) ? 'match' : 'mismatch');
}

function run(relative, program, parameters) {
  const cwd = workspacePath(relative);
  if (!lstatSync(cwd).isDirectory()) throw new Error('invalid_directory');
  const processGroup = process.platform !== 'win32';
  const child = spawn(program, parameters, { cwd, stdio: 'inherit', shell: false, detached: processGroup });
  const stop = (signal) => {
    if (!child.pid) return;
    try {
      if (processGroup) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const terminate = () => {
    stop('SIGTERM');
    setTimeout(() => stop('SIGKILL'), 500).unref();
  };
  process.once('SIGTERM', terminate);
  child.on('error', () => { process.exitCode = 127; });
  child.on('exit', (code, signal) => {
    if (processGroup) stop('SIGKILL');
    process.removeListener('SIGTERM', terminate);
    process.exitCode = code ?? (signal === 'SIGTERM' ? 143 : 137);
  });
}

try {
  if (operation === 'read') {
    const [relative, start, end, limit] = args;
    const data = readBounded(workspacePath(relative), Number(limit));
    if (!data) writeJson({ text: '', truncated: true });
    else {
      const text = utf8.decode(data);
      const sliced = start === '1' && end === '' ? text : text.split('\n').slice(Number(start) - 1, end === '' ? undefined : Number(end)).join('\n');
      writeJson({ text: sliced, truncated: false });
    }
  } else if (operation === 'write') await writeFile(...args);
  else if (operation === 'list') writeJson(list(args[0], args[1] === 'true', args[2] === 'true'));
  else if (operation === 'search') writeJson(search(args[0], JSON.parse(args[1]), args.slice(2)));
  else if (operation === 'import') await importBundle(...args);
  else if (operation === 'export') await exportCandidate(args[0]);
  else if (operation === 'checkpoint') captureCheckpoint(args[0]);
  else if (operation === 'verify-checkpoint') verifyCheckpoint(args[0]);
  else if (operation === 'run') run(args[0], args[1], args.slice(2));
  else throw new Error('unknown_operation');
} catch {
  process.stderr.write('starmate_workspace_tool_failed\n');
  process.exitCode = 1;
}
