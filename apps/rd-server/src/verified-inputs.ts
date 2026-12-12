import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import { git, gitOk } from './git';
import type { Workspace } from './workspace';

/** Callers validate the run, repository, sandbox receipt and evidence for each
 * predecessor. Only the Git materialization is shared between isolation modes. */
export function materializeVerifiedInputs(workspace: Workspace, number: string, rootBase: string, repo: string,
  inputs: ReadonlyArray<{sha:string; repo:string}>) {
  let sha = rootBase;
  if (inputs.length === 1) {
    sha = inputs[0]!.sha;
    repo = inputs[0]!.repo;
  }
  if (inputs.length > 1) {
    // A private platform clone contains only the fixed base and verified prerequisites.
    const place = workspace.prepare({ repoPath: repo, publicNumber: number + '-inputs', branch: 'inputs', baseSha: sha });
    for (const input of inputs) {
      gitOk(place.cwd, ['fetch', '--no-tags', '--', input.repo, input.sha], place.home);
      if (gitOk(place.cwd, ['rev-parse', 'FETCH_HEAD^{commit}'], place.home) !== input.sha) throw new Error('child_input_changed');
      if (git(place.cwd, ['merge', '--no-edit', '--ff', input.sha], place.home).status !== 0) {
        git(place.cwd, ['merge', '--abort'], place.home);
        throw new RdError(ErrorCodes.conflict, '前置子任务的候选无法合并');
      }
    }
    sha = gitOk(place.cwd, ['rev-parse', 'HEAD'], place.home);
    repo = place.cwd;
  }
  return { sha, repo };
}
