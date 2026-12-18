import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { git, gitOk } from '../src/git';
import { captureCodingArtifacts } from '../src/coding-artifacts';
import { Workspace } from '../src/workspace';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { SANDBOX_LIMITS } from '../src/providers/sandbox';
import { exportBundle } from '../src/runners/bundle';
import { deliveryBaselineRepo, resolveDeliveryBaseline, retainAcceptedBaseline } from '../src/control-plane/delivery-baseline';
import { Store } from '../src/store';
import { openDatabase } from '../src/db';
import { removeTestDir } from './helpers';

it('retains the accepted commit with its ancestors after the original repository disappears', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-baseline-'));
  const repo = join(root, 'original');
  mkdirSync(repo);
  const db = openDatabase(':memory:');
  const store = new Store(db);
  try {
    gitOk(repo, ['init', '-b', 'main'], root);
    writeFileSync(join(repo, 'game.txt'), 'original\n');
    gitOk(repo, ['add', '--', 'game.txt'], root);
    gitOk(repo, ['commit', '-m', 'Original'], root);
    const baseSha = gitOk(repo, ['rev-parse', 'HEAD'], root);
    writeFileSync(join(repo, 'module-one.txt'), 'module one\n');
    gitOk(repo, ['add', '--', 'module-one.txt'], root);
    gitOk(repo, ['commit', '-m', 'Module one'], root);
    const sha = gitOk(repo, ['rev-parse', 'HEAD'], root);
    writeFileSync(join(repo, 'untracked.txt'), 'untracked');
    const workspace = new Workspace(root);
    const task = store.insertTask({ id: 'source', public_number: 'T-1', title: 'Module one', goal: 'Module one', employee_id: 'dev',
      project_id: 'game', revision_id: null, state: 'done', wait_reason: null, plan_version_id: null, delivery_version: 1,
      base_sha: baseSha, branch: 'starmate/one', trace_id: 'first', budget_json: '{}', workspace_path: repo, home_path: root });
    const evidence = store.insertEvidence({ taskId: task.id, deliveryVersion: 1, planVersionId: 'plan', commitSha: sha,
      baseSha, tests: [], rangeCheck: 'pass', checks: [], replayCmd: '', passed: true });
    const selection = { taskId: task.id, deliveryVersion: 1, evidenceId: evidence.id };
    store.putArtifact({ taskId: task.id, evidenceId: evidence.id, deliveryVersion: 1, kind: 'coding_delivery',
      path: '', sha256: sha, baseSha, data: {} });
    expect(() => resolveDeliveryBaseline(store, workspace, task.project_id, selection)).toThrow('没有匹配的验收');
    store.insertReview({ taskId: task.id, deliveryVersion: 1, evidenceId: evidence.id,
      decision: 'accept', comment: '', scopeChange: 'none' });
    retainAcceptedBaseline(workspace, task, evidence);
    removeTestDir(repo);

    const { baseline, repo: saved } = resolveDeliveryBaseline(store, new Workspace(root), task.project_id, selection);
    expect(baseline).toEqual({ ...selection, commitSha: sha, taskNumber: 'T-1' });
    expect(deliveryBaselineRepo(workspace, baseline, sha)).toBe(saved);
    expect(gitOk(saved, ['show', sha + ':module-one.txt'], root)).toBe('module one');
    expect(gitOk(saved, ['show', baseSha + ':game.txt'], root)).toBe('original');
    expect(gitOk(saved, ['ls-tree', '--name-only', sha], root).split('\n')).toEqual(['game.txt', 'module-one.txt']);
    expect(() => deliveryBaselineRepo(workspace, baseline, baseSha)).toThrow('无法恢复');
    expect(() => resolveDeliveryBaseline(store, workspace, 'another-project', selection)).toThrow('同一项目');
    expect(() => resolveDeliveryBaseline(store, workspace, task.project_id, { ...selection, deliveryVersion: 2 })).toThrow('没有匹配的验收');
    removeTestDir(saved);
    expect(() => resolveDeliveryBaseline(store, workspace, task.project_id, selection)).toThrow('无法恢复');
  } finally {
    db.raw.close();
    removeTestDir(root);
  }
});

it('chains three accepted deliveries and exports a patch against each inherited baseline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-chain-'));
  const original = join(root, 'original');
  mkdirSync(original);
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const workspace = new Workspace(root);
  const sandbox = new FakeSandboxProvider({ dataDir: root });
  try {
    gitOk(original, ['init', '-b', 'main'], root);
    writeFileSync(join(original, 'game.txt'), 'original\n');
    writeFileSync(join(original, 'sequence.txt'), 'modules: 0\n');
    gitOk(original, ['add', '--', 'game.txt', 'sequence.txt'], root);
    gitOk(original, ['commit', '-m', 'Original'], root);
    const originalSha = gitOk(original, ['rev-parse', 'HEAD'], root);
    const results: Array<{ repo: string; sha: string; patchPath?: string }> = [{ repo: original, sha: originalSha }];

    for (const round of [1, 2, 3]) {
      const previous = results.at(-1)!;
      const id = 'module-' + round;
      const filename = id + '.txt';
      const { sandboxId } = await sandbox.acquire({ taskId: id, employeeId: 'dev', purpose: 'work', epoch: 1, egress: [], limits: SANDBOX_LIMITS });
      const bundle = exportBundle(previous.repo, root, root, previous.sha);
      await sandbox.importBundle(sandboxId, bundle.path, bundle.digest, previous.sha);
      const worktree = sandbox.workspacePath(sandboxId);
      const home = sandbox.sandboxHome(sandboxId);
      expect(gitOk(worktree, ['rev-parse', 'HEAD'], home)).toBe(previous.sha);
      for (let prior = 1; prior < round; prior++) {
        expect((await sandbox.readFile(sandboxId, 'module-' + prior + '.txt')).text.trim()).toBe('module ' + prior);
      }
      await sandbox.writeFile(sandboxId, filename, 'module ' + round + '\n');
      await sandbox.writeFile(sandboxId, 'sequence.txt', 'modules: ' + round + '\n');
      gitOk(worktree, ['add', '--', filename, 'sequence.txt'], home);
      gitOk(worktree, ['commit', '-m', id], home);
      const sha = gitOk(worktree, ['rev-parse', 'HEAD'], home);
      expect(gitOk(worktree, ['rev-parse', 'HEAD^'], home)).toBe(previous.sha);
      const changes = captureCodingArtifacts({ cwd: worktree, home, baseSha: previous.sha, commitSha: sha });
      expect(changes).toMatchObject({ baseSha: previous.sha, commitSha: sha, status: 'available',
        patch: { status: 'available', redacted: false, truncated: false } });
      expect(changes.files.map(file => file.path)).toEqual([filename, 'sequence.txt']);
      const patchPath = join(root, id + '.patch');
      writeFileSync(patchPath, changes.patch.text);

      const source = store.insertTask({ id, public_number: 'T-' + round, title: id, goal: id, employee_id: 'dev',
        project_id: 'game', revision_id: null, state: 'done', wait_reason: null, plan_version_id: null, delivery_version: 1,
        base_sha: previous.sha, branch: 'starmate/' + id, trace_id: id, budget_json: '{}', workspace_path: worktree, home_path: home });
      const evidence = store.insertEvidence({ taskId: id, deliveryVersion: 1, planVersionId: 'plan', commitSha: sha,
        baseSha: previous.sha, tests: [], rangeCheck: 'pass', checks: [], replayCmd: '', passed: true });
      store.putArtifact({ taskId: id, evidenceId: evidence.id, deliveryVersion: 1, kind: 'coding_delivery',
        path: '', sha256: sha, baseSha: previous.sha, data: {} });
      store.insertReview({ taskId: id, deliveryVersion: 1, evidenceId: evidence.id,
        decision: 'accept', comment: '', scopeChange: 'none' });
      retainAcceptedBaseline(workspace, source, evidence);
      sandbox.releaseAll();
      const saved = resolveDeliveryBaseline(store, new Workspace(root), source.project_id,
        { taskId: id, deliveryVersion: 1, evidenceId: evidence.id });
      results.push({ repo: deliveryBaselineRepo(workspace, saved.baseline, sha), sha, patchPath });
    }

    expect(gitOk(original, ['rev-parse', 'main'], root)).toBe(originalSha);
    const final = results.at(-1)!;
    expect(gitOk(final.repo, ['diff', '--name-only', originalSha, final.sha], root).split('\n'))
      .toEqual(['module-1.txt', 'module-2.txt', 'module-3.txt', 'sequence.txt']);

    const { sandboxId: clientId } = await sandbox.acquire({ taskId: 'client', employeeId: 'dev', purpose: 'work', epoch: 1, egress: [], limits: SANDBOX_LIMITS });
    const initial = exportBundle(original, root, root, originalSha);
    await sandbox.importBundle(clientId, initial.path, initial.digest, originalSha);
    const checkout = sandbox.workspacePath(clientId);
    const clientHome = sandbox.sandboxHome(clientId);
    expect(git(checkout, ['apply', '--check', results[2]!.patchPath!], clientHome).status).not.toBe(0);
    expect(git(checkout, ['apply', '--check', final.patchPath!], clientHome).status).not.toBe(0);
    for (const result of results.slice(1)) {
      gitOk(checkout, ['apply', '--check', result.patchPath!], clientHome);
      gitOk(checkout, ['apply', '--index', result.patchPath!], clientHome);
      expect(gitOk(checkout, ['write-tree'], clientHome)).toBe(gitOk(result.repo, ['rev-parse', result.sha + '^{tree}'], root));
    }
  } finally {
    sandbox.releaseAll();
    db.raw.close();
    removeTestDir(root);
  }
});
