import type { AnalysisReport } from '@starmeta-ai/contracts/rd';
import { git } from './git';
import { assertProtectedRepositoryPath } from './runtime-files';

/** Use the pinned Git tree at both submission and verification. The largest end line
 * covers every smaller interval in the same blob, including legitimate blank lines. */
export function invalidAnalysisReference(
  report: AnalysisReport, cwd: string | null, home: string | null, baseSha: string | null | undefined, protectedPaths: string[],
): 'base' | 'range' | undefined {
  const ends = new Map<string, number>();
  for (const claim of report.claims) for (const ref of claim.evidence) {
    if (ref.type !== 'code' || !baseSha || ref.sha !== baseSha) return 'base';
    ends.set(ref.path, Math.max(ends.get(ref.path) ?? 0, ref.endLine));
  }
  for (const [path, end] of ends) {
    if (!baseSha || !cwd || !home) return 'range';
    try { assertProtectedRepositoryPath(path, protectedPaths); } catch { return 'range'; }
    const entry = git(cwd, ['--literal-pathspecs', 'ls-tree', '-z', baseSha, '--', path], home);
    if (entry.status || !/^100(?:644|755) blob /.test(entry.stdout)) return 'range';
    const last = git(cwd, ['--literal-pathspecs', 'blame', '-s', '-L', end + ',+1', baseSha, '--', path], home);
    if (last.status || !last.stdout) return 'range';
  }
}
