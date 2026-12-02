import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DeletionEntry } from '@starmeta-ai/contracts/rd';
import { git, gitOk } from './git';

/** Files at or above this size, or containing NUL, are treated as binary: no line counting. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

interface TextRead {
  /** Text content; '' when the content is binary (the mark is carried separately). */
  text: string | null;
  binary: boolean;
}

/** Binary content never contributes lines; the contract only counts it as a deleted file when empty/deleted. */
function readText(content: string): TextRead {
  if (content.includes('\0') || Buffer.byteLength(content) > MAX_TEXT_BYTES) return { text: '', binary: true };
  return { text: content, binary: false };
}

function commitText(repoPath: string, home: string, sha: string, path: string): TextRead {
  const result = git(repoPath, ['show', `${sha}:${path}`], home);
  return result.status === 0 ? readText(result.stdout) : { text: null, binary: false };
}

function worktreeText(repoPath: string, path: string): TextRead {
  try {
    const full = join(repoPath, path);
    const stat = statSync(full);
    if (!stat.isFile()) return { text: null, binary: false };
    if (stat.size > MAX_TEXT_BYTES) return { text: '', binary: true };
    return readText(readFileSync(full, 'utf8'));
  } catch {
    return { text: null, binary: false };
  }
}

function entry(path: string, base: TextRead, next: TextRead | null): DeletionEntry {
  return {
    path, baseText: base.text, nextText: next?.text ?? null,
    ...(base.binary ? { baseBinary: true } : {}), ...(next?.binary ? { nextBinary: true } : {}),
  };
}

/** Changed paths between the baseline and the candidate commit, with baseline and candidate text. */
export function deletionEntriesFromCommit(input: { repoPath: string; home: string; baseSha: string; candidateSha: string }): DeletionEntry[] {
  const output = gitOk(input.repoPath, ['diff', '--no-renames', '--name-status', '-z', `${input.baseSha}..${input.candidateSha}`], input.home);
  const tokens = output.split('\0');
  const entries = new Map<string, DeletionEntry>();
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const status = tokens[index]!;
    const path = tokens[index + 1]!;
    if (!path) continue;
    if (status.startsWith('A')) {
      entries.set(path, entry(path, { text: null, binary: false }, commitText(input.repoPath, input.home, input.candidateSha, path)));
    } else if (status.startsWith('D')) {
      entries.set(path, entry(path, commitText(input.repoPath, input.home, input.baseSha, path), null));
    } else {
      entries.set(path, entry(path,
        commitText(input.repoPath, input.home, input.baseSha, path),
        commitText(input.repoPath, input.home, input.candidateSha, path)));
    }
  }
  return [...entries.values()];
}

/**
 * Cumulative session deletions in the workspace relative to the baseline, with the path about to be
 * written replaced by its pending content. Used by the write-time mass-deletion detector.
 */
export function deletionEntriesForWrite(input: { cwd: string; home: string; baseSha: string; path: string; nextContent: string }): DeletionEntry[] {
  const listed = gitOk(input.cwd, ['diff', '--no-renames', '--name-only', '-z', input.baseSha], input.home).split('\0').filter(Boolean);
  const paths = [...new Set([...listed, input.path])];
  return paths.map((path) => entry(path,
    commitText(input.cwd, input.home, input.baseSha, path),
    path === input.path ? readText(input.nextContent) : worktreeText(input.cwd, path)));
}
