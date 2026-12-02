import { spawnSync } from 'node:child_process';
import { CodingArtifacts, GitCommitSha, RepositoryPath, type CodingArtifacts as CodingArtifactsValue } from '@starmeta-ai/contracts/rd';
import { gitEnv } from './git';
import { sanitizeEvidenceText, unavailableEvidenceText } from './evidence-text';

const PATCH_BYTES = 65536;
const FILE_LIMIT = 200;
const sensitivePath = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|credentials(?:\.[^/]*)?|id_rsa|id_ed25519|[^/]+\.(?:pem|p12|pfx|key))$/i;

export function unavailableCodingArtifacts(baseSha: string, commitSha: string, reason: string): CodingArtifactsValue {
  return { baseSha, commitSha, status: 'unavailable', files: [], filesTruncated: false, totals: null, patch: unavailableEvidenceText(reason), reason };
}

export function persistedCodingArtifacts(value: unknown, baseSha: string, commitSha: string): CodingArtifactsValue {
  if (value === undefined || value === null) return unavailableCodingArtifacts(baseSha, commitSha, 'legacy_not_recorded');
  const parsed = CodingArtifacts.safeParse(value);
  if (!parsed.success || parsed.data.baseSha !== baseSha || parsed.data.commitSha !== commitSha) return unavailableCodingArtifacts(baseSha, commitSha, 'evidence_binding_mismatch');
  return parsed.data;
}

/** Only immutable Git objects; no worktree diff, external diff program, or textconv driver. */
export function captureCodingArtifacts(input: { cwd: string; home: string; baseSha: string; commitSha: string }): CodingArtifactsValue {
  const { baseSha, commitSha } = input;
  GitCommitSha.parse(baseSha); GitCommitSha.parse(commitSha);
  const unavailable = (reason: string) => unavailableCodingArtifacts(baseSha, commitSha, reason);
  const capture = (format: string[], maxBuffer: number) => spawnSync('git', [
    '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
    ...format, baseSha, commitSha, '--',
  ], { cwd: input.cwd, env: gitEnv(input.home), maxBuffer, timeout: 15000 });
  try {
    const stat = capture(['--numstat', '-z'], 1024 * 1024);
    if (stat.error || stat.status !== 0) return unavailable('capture_failed');
    const records = new TextDecoder('utf-8', { fatal: true }).decode(stat.stdout).split('\0').filter(Boolean);
    const files: CodingArtifactsValue['files'] = [];
    for (const row of records) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
      if (!match || !RepositoryPath.safeParse(match[3]).success || [...match[3]!].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return unavailable('unsupported_file_path');
      const path = match[3]!;
      if (sanitizeEvidenceText(path, { maxBytes: 65536 }).redacted) return unavailable('sensitive_file_path');
      const binary = match[1] === '-' || match[2] === '-';
      files.push({ path, additions: binary ? null : Number(match[1]), deletions: binary ? null : Number(match[2]), binary });
    }
    const totals = { files: files.length, additions: files.reduce((n, file) => n + (file.additions ?? 0), 0), deletions: files.reduce((n, file) => n + (file.deletions ?? 0), 0), binaryFiles: files.filter((file) => file.binary).length };
    let patch = unavailableEvidenceText('capture_failed');
    if (files.some((file) => sensitivePath.test(file.path))) {
      patch = { ...unavailableEvidenceText('sensitive_content'), redacted: true };
    } else if (files.length > 0 && totals.binaryFiles === files.length) {
      patch = unavailableEvidenceText('binary_only');
    } else {
      const diff = capture(['--patch', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/'], PATCH_BYTES * 2);
      const overflow = diff.error && 'code' in diff.error && diff.error.code === 'ENOBUFS';
      if ((!diff.error && diff.status === 0) || overflow) {
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(diff.stdout, { stream: Boolean(overflow) });
        patch = sanitizeEvidenceText(raw, { maxBytes: PATCH_BYTES, paths: [input.cwd, input.home], truncated: Boolean(overflow) });
      }
    }
    return CodingArtifacts.parse({ baseSha, commitSha, status: 'available', files: files.slice(0, FILE_LIMIT), filesTruncated: files.length > FILE_LIMIT, totals, patch });
  } catch { return unavailable('capture_failed'); }
}
