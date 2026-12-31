import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const scannerVersion = '8.30.1';
const leakExitCode = 23;
// The repository history is already larger than 64 MiB of blob output. Keep a
// bounded buffer while leaving headroom for normal incremental growth.
const maxOutput = 128 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const internalText = [
  /(?:[a-z][a-z\d+.-]*:\/\/|@)(?:[a-z\d-]+\.)+(?:corp|internal|intranet|lan|local)(?![\w.-])/i,
  /(?:[a-z][a-z\d+.-]*:\/\/|@)(?:[a-z\d-]+\.)*(?:[a-z\d]+-)?(?:internal|intranet|preprod|staging)(?:\.[a-z\d-]+)+(?![\w.-])/i,
  /\b(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[78]\d|9\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})\b/,
  /\b[a-z]:[\\/]+Users[\\/]+/i,
  /^[ \t]*kind[ \t]*:[ \t]*Secret[ \t]*(?:#[^\r\n]*)?\r?$/im,
];
// A reviewed, generated image containing only its WebP image chunk.
const loginArtwork = {
  path: 'apps/web/src/v3/assets/login-star.webp',
  sha256: '63318e43f08b7110b0a531a026d1f987345c6d311d15cf3dab3fd0293a2a9a30',
};

const publicFiles = new Set([
  '.dockerignore', '.env.example', '.github/workflows/ci.yml', '.gitignore', '.nvmrc',
  'AGENTS.md', 'LICENSE', 'README.md', 'eslint.config.js', 'package.json', 'pnpm-lock.yaml',
  'pnpm-workspace.yaml', 'tsconfig.base.json', 'vitest.config.ts', 'vitest.redlines.config.ts',
  'deploy/Dockerfile', 'deploy/check-wps-meetings.sh', 'deploy/README.md', 'deploy/entrypoint.sh', 'deploy/env.example', 'deploy/github-public-connector.mjs', 'deploy/github-egress.mjs',
  'deploy/helm/starmeta/Chart.yaml', 'deploy/helm/starmeta/values.yaml',
  'deploy/helm/starmeta/templates/workbench.yaml', 'deploy/helm/starmeta/templates/github-connector.yaml',
  'deploy/helm/starmeta/templates/ingress.yaml',
  'deploy/galaxy/README.md', 'deploy/galaxy/projects.example.json', 'deploy/galaxy/build.sh',
  'deploy/galaxy/manage.py', 'deploy/galaxy/test_manage.py', 'deploy/galaxy/secret.sh', 'deploy/galaxy/offline.py',
  'deploy/galaxy/credentials.mjs', 'deploy/galaxy/probe.mjs', 'deploy/galaxy/snapshot.mjs', 'deploy/galaxy/verify.mjs',
  'deploy/helm/permit-renewer/Chart.yaml', 'deploy/helm/permit-renewer/values.yaml',
  'deploy/helm/permit-renewer/templates/renewer.yaml',
  'deploy/web-check/Dockerfile', 'deploy/web-check/preview.mjs', 'deploy/web-check/browser.mjs',
  'deploy/web-check/api.mjs', 'deploy/web-check/asgi.py', 'deploy/web-check/runtime.mjs',
  'deploy/sandbox/Dockerfile', 'deploy/sandbox/workspace-tool.mjs', 'deploy/github-public-connector.mjs',
  'scripts/dev.mjs', 'scripts/check-public-source.mjs', 'scripts/check-public-source.test.mjs',
  // Retain previous DSH patch paths for history checks.
  'patches/@deepseek-ai__dsh-app-boot@0.2.2-rc.5.patch',
  'patches/@deepseek-ai__dsh-app-boot@0.3.0-rc.5.patch',
  'patches/@deepseek-ai__dsh-app-boot@0.4.0-rc.1.patch',
  'templates/skills-catalog/keys/dev-catalog.pub',
]);

class GateError extends Error {}

function run(command, args, errorMessage, { input, successCodes = [0] } = {}) {
  const result = spawnSync(command, args, { input, maxBuffer: maxOutput, windowsHide: true });
  if (result.error || !successCodes.includes(result.status)) throw new GateError(errorMessage);
  return result;
}

function git(args, input) {
  return run('git', ['--no-replace-objects', ...args], 'Could not read the requested Git commit.', { input }).stdout;
}

function publicPath(file) {
  if (publicFiles.has(file) || file === loginArtwork.path) return true;
  if (/(?:^|\/)(?:\.[^/]+|docs|internal-docs|node_modules|dist|test-results|playwright-report|secrets|credentials|backups)\//i.test(file)) return false;
  const name = file.split('/').at(-1);
  if (name.startsWith('.') || /(?:^|[.-])(?:local|secrets?|credentials|staging|preprod|production)\.json$/i.test(name)) return false;
  return (
    /^(?:apps\/(?:rd-server|web)|packages\/contracts)\/.+\.(?:c|css|html|json|mjs|ts|tsx)$/.test(file) ||
    /^templates\/(?:rd|skills-catalog)\/(?:[^/]+\/)*(?:(?:index|manifest|template)\.json|(?:SKILL|bible|identity|persona)\.md)$/.test(file)
  );
}

function portablePath(file) {
  return file.split('/').every((part) =>
    /^[^\p{Cc}<>:"\\|?*]+$/u.test(part) &&
    !/[. ]$/.test(part) &&
    !/^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

function trackedFiles(commit) {
  return utf8.decode(git(['ls-tree', '-r', '-z', '--full-tree', commit]))
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const [mode, , objectId] = entry.slice(0, tab).split(' ');
      return { mode, objectId, path: entry.slice(tab + 1) };
    });
}

function readBlobs(files) {
  const ids = [...new Set(files.map(({ objectId }) => objectId))];
  const output = git(['cat-file', '--batch'], ids.map((id) => id + '\n').join(''));
  const blobs = new Map();
  let offset = 0;
  for (const id of ids) {
    const newline = output.indexOf(10, offset);
    const [hash, type, length] = output.toString('ascii', offset, newline).split(' ');
    const size = Number(length);
    const end = newline + 1 + size;
    if (newline < 0 || hash !== id || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || output[end] !== 10) {
      throw new GateError('Could not read all tracked files from Git.');
    }
    blobs.set(id, output.subarray(newline + 1, end));
    offset = end + 1;
  }
  return blobs;
}

function readText(blob) {
  try {
    const text = utf8.decode(blob);
    if (!text.includes('\0') && !text.startsWith('version https://git-lfs.github.com/spec/v1')) return text;
  } catch {
    // Invalid UTF-8 requires a separate review of the original file.
  }
  return null;
}

function isReviewedLoginArtwork(blob) {
  return createHash('sha256').update(blob).digest('hex') === loginArtwork.sha256;
}

function countFindings(scanner, args, config, ignore) {
  const result = run(scanner, [
    ...args, '--config', config, '--gitleaks-ignore-path', ignore, '--ignore-gitleaks-allow',
    '--redact=100', '--no-banner', '--max-decode-depth=5', '--exit-code=' + leakExitCode,
    '--report-format=json', '--report-path=-',
  ], 'Gitleaks did not complete the scan.', { successCodes: [0, leakExitCode] });
  if (result.status === 0) return 0;

  const findings = JSON.parse(result.stdout.toString('utf8'));
  if (!Array.isArray(findings) || findings.length === 0) throw new GateError('Gitleaks returned an invalid report.');
  return findings.length;
}

function scanSecrets(staging, snapshot, commit) {
  const scanner = process.env.STARMETA_GITLEAKS || 'gitleaks';
  const versionMessage = 'Install Gitleaks ' + scannerVersion + ' and set STARMETA_GITLEAKS or add it to PATH.';
  const version = run(scanner, ['version'], versionMessage).stdout.toString('utf8').trim();
  if (version !== scannerVersion) throw new GateError(versionMessage);

  const config = join(staging, 'gitleaks.toml');
  const ignore = join(staging, '.gitleaksignore');
  writeFileSync(config, '[extend]\nuseDefault = true\n', { mode: 0o600 });
  writeFileSync(ignore, '', { mode: 0o600 });

  return {
    snapshot: countFindings(scanner, ['dir', snapshot], config, ignore),
    history: countFindings(scanner, ['git', '--log-opts=' + commit + ' --full-history --diff-merges=first-parent', process.cwd()], config, ignore),
  };
}

function checkPublicSource(revision) {
  if (git(['rev-parse', '--is-shallow-repository']).toString('ascii').trim() !== 'false') {
    throw new GateError('Fetch the complete Git history before scanning.');
  }
  const commit = git(['rev-parse', '--verify', '--end-of-options', revision + '^{commit}']).toString('ascii').trim();
  const commitBytes = git(['log', '--format=raw', commit]);
  const commitText = readText(commitBytes);
  const blockers = {
    'Missing nonempty release license': 1,
    'Paths outside the public source allowlist': 0,
    'Historical paths outside the public source allowlist': 0,
    'Links, submodules or paths that cannot be exported safely': 0,
    'Binary, LFS or non-UTF-8 files and metadata': Number(commitText === null),
    'Unreviewed login artwork': 0,
    'Internal addresses, local paths or Kubernetes Secret manifests': Number(internalText.some((rule) => rule.test(commitText ?? ''))),
    'Internal addresses or opaque files in earlier commits': 0,
    'Potential secret findings in the snapshot': 0,
    'Potential secret findings in Git history': 0,
  };

  const seen = new Set();
  const tree = trackedFiles(commit);
  const headPaths = new Set(tree.map((file) => file.path));
  const historyPaths = new Set(utf8.decode(git([
    'log', '--format=', '--name-only', '-z', '--no-renames', '--full-history', '--diff-merges=first-parent', commit,
  ])).split('\0').filter(Boolean));
  for (const path of historyPaths) {
    if (!headPaths.has(path) && !publicPath(path)) blockers['Historical paths outside the public source allowlist'] += 1;
  }
  const files = tree.filter((file) => {
    if (!publicPath(file.path)) blockers['Paths outside the public source allowlist'] += 1;
    const key = file.path.normalize('NFC').toLowerCase();
    if (!['100644', '100755'].includes(file.mode) || !portablePath(file.path) || seen.has(key)) {
      blockers['Links, submodules or paths that cannot be exported safely'] += 1;
      return false;
    }
    seen.add(key);
    return true;
  });

  const headBlobs = new Set(files.map((file) => file.objectId));
  const historicalBlobs = git([
    'rev-list', '--objects', '--no-object-names', '--filter=object:type=blob', '--filter-provided-objects', commit,
  ]).toString('ascii').trim().split('\n').filter((id) => id && !headBlobs.has(id));
  const blobs = readBlobs([...files, ...historicalBlobs.map((objectId) => ({ objectId }))]);
  for (const id of historicalBlobs) {
    const blob = blobs.get(id);
    const content = readText(blob);
    if (content === null ? !isReviewedLoginArtwork(blob) : internalText.some((rule) => rule.test(content))) {
      blockers['Internal addresses or opaque files in earlier commits'] += 1;
    }
  }
  const staging = mkdtempSync(join(tmpdir(), 'starmeta-open-source-'));
  try {
    const scanRoot = join(staging, 'candidate');
    const snapshot = join(scanRoot, 'tree');
    mkdirSync(snapshot, { recursive: true, mode: 0o700 });
    const names = tree.map((file) => file.path).join('\n');
    writeFileSync(join(scanRoot, 'git-metadata.txt'), [commitText ?? '', names].join('\n'), { mode: 0o600 });

    for (const file of files) {
      const blob = blobs.get(file.objectId);
      if (file.path === loginArtwork.path) {
        if (!isReviewedLoginArtwork(blob)) blockers['Unreviewed login artwork'] += 1;
        continue;
      }
      const content = readText(blob);
      if (content === null) {
        blockers['Binary, LFS or non-UTF-8 files and metadata'] += 1;
        continue;
      }
      if (/^(?:LICENSE|COPYING)(?:\.(?:md|txt))?$/i.test(file.path) && content.trim()) {
        blockers['Missing nonempty release license'] = 0;
      }
      if (internalText.some((rule) => rule.test(content) || rule.test(file.path))) {
        blockers['Internal addresses, local paths or Kubernetes Secret manifests'] += 1;
      }
      const target = join(snapshot, file.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, blob, { flag: 'wx', mode: 0o600 });
    }

    const findings = scanSecrets(staging, scanRoot, commit);
    blockers['Potential secret findings in the snapshot'] = findings.snapshot;
    blockers['Potential secret findings in Git history'] = findings.history;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  const issues = Object.entries(blockers).filter(([, count]) => count > 0);
  const state = issues.length > 0 ? 'BLOCKED' : 'PASS';
  console.log('Open-source gate ' + state + ' for ' + commit);
  for (const [reason, count] of issues) console.log('  ' + count + '  ' + reason);
  return issues.length > 0 ? 1 : 0;
}

try {
  const [revision = 'HEAD', ...extraArgs] = process.argv.slice(2);
  if (extraArgs.length > 0 || revision.startsWith('-')) throw new GateError('Usage: node check-public-source.mjs [revision]');
  process.exitCode = checkPublicSource(revision);
} catch (error) {
  console.error(error instanceof GateError ? error.message : 'Open-source gate could not finish the scan.');
  process.exitCode = 2;
}
