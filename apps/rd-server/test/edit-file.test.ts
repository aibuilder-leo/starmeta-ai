import { mkdtempSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readEmployeeTemplate, templateRoot, type CompiledEmployeeConfiguration } from '../src/agent-config';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { SANDBOX_LIMITS } from '../src/providers/sandbox';
import { GatePendingError, type AttemptContext } from '../src/runtime';
import { applyEdits, contentHash, localWorkspaceBackend, sandboxWorkspaceBackend } from '../src/runtime-files';
import { openRuntimeProxy, runtimeTools } from '../src/runtime-proxy';
import { removeTestDir } from './helpers';

const original = '\uFEFFfirst\r\nold\r\nlast\r\n';
const change = { oldText: 'old', newText: '新文字' };
const roots: string[] = [];

async function fixture(sandbox: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'rd-edit-'));
  roots.push(root);
  const ctx: AttemptContext = {
    taskId: 'task', runId: 'run', attemptId: 'attempt', epoch: 1, nodeType: 'execute', cwd: root, home: root,
    snapshot: { goal: '编辑合成文件', planHash: null, planConfirmed: true, allowedPaths: ['**'], answers: [],
      delivery: 'diff', publicNumber: 'T-edit', taskKind: 'coding', protectedPaths: ['private/**'] },
    fence: () => undefined,
  };
  let backend = localWorkspaceBackend(ctx);
  let workspace = root;
  if (sandbox) {
    const provider = new FakeSandboxProvider({ dataDir: root });
    const { sandboxId } = await provider.acquire({ taskId: 'task', employeeId: 'employee', purpose: 'work', epoch: 1, egress: [], limits: SANDBOX_LIMITS });
    workspace = provider.workspacePath(sandboxId);
    backend = sandboxWorkspaceBackend(ctx, provider, sandboxId);
  }
  mkdirSync(join(workspace, 'src'));
  writeFileSync(join(workspace, 'src/file.ts'), original);
  return { ctx, backend, workspace };
}

afterEach(() => { for (const root of roots.splice(0)) removeTestDir(root); });

describe('exact edit', () => {
  it('matches in order, counts occurrences and reports the first changed line', () => {
    expect(applyEdits('one\nold old\n', [
      { oldText: 'old', newText: 'new', replaceAll: true }, { oldText: 'new new', newText: 'final' },
    ])).toEqual({ next: 'one\nfinal\n', replacements: 3, firstChangedLine: 2 });
    expect(() => applyEdits('aaa', [{ oldText: 'aa', newText: 'b' }])).toThrow('edit_ambiguous: 2 matches');
    expect(() => applyEdits('a', [{ oldText: 'b', newText: 'c' }])).toThrow('edit_no_match');
    expect(() => applyEdits('a', [{ oldText: 'a', newText: 'a' }])).toThrow('edit_no_change');
  });

  it.each([false, true])('updates only after all matching and guards pass (sandbox=%s)', async (sandbox) => {
    const { ctx, backend, workspace } = await fixture(sandbox);
    const path = 'src/file.ts';
    const file = join(workspace, path);
    for (const protectedPath of ['../outside.ts', '/outside.ts', 'private/file.ts', '.env']) {
      await expect(backend.editFile(protectedPath, [change])).rejects.toThrow();
    }
    await expect(backend.editFile('src/missing.ts', [change])).rejects.toThrow();
    await expect(backend.editFile(path, [change, { oldText: 'absent', newText: 'never' }])).rejects.toThrow('edit_no_match');
    await expect(backend.editFile(path, [change], contentHash('already changed'))).rejects.toThrow('edit_stale');
    await expect(backend.editFile(path, [{ oldText: 'old', newText: '字'.repeat(175000) }])).rejects.toThrow('单次写入超出限制');
    writeFileSync(join(workspace, 'src/bytes'), Buffer.from([0xff, 0x61]));
    await expect(backend.editFile('src/bytes', [change])).rejects.toThrow('不读取二进制文件');
    expect(readFileSync(file, 'utf8')).toBe(original);
    const expectedSha256 = (await backend.readFile(path)).sha256;
    expect(expectedSha256).toBe(contentHash(Buffer.from(original)));
    expect(await backend.editFile(path, [change], expectedSha256)).toEqual({
      path, replacements: 1, firstChangedLine: 2, sha256: contentHash(original.replace('old', '新文字')),
    });
    expect(readFileSync(file, 'utf8')).toBe(original.replace('old', '新文字'));
    expect(readdirSync(join(workspace, 'src')).some((name) => name.startsWith('.starmate-edit-'))).toBe(false);

    const manifest = join(workspace, 'package.json');
    writeFileSync(manifest, '{"name":"old"}');
    ctx.gate = (request) => {
      if (request.ruleIds.includes('dependency_change')) throw new GatePendingError('synthetic');
      return 'allow';
    };
    await expect(backend.editFile('package.json', [change])).rejects.toBeInstanceOf(GatePendingError);
    expect(readFileSync(manifest, 'utf8')).toBe('{"name":"old"}');
  });

  it.each([false, true])('rejects symlink parent directories (sandbox=%s)', async (sandbox) => {
    const { workspace, backend } = await fixture(sandbox);
    symlinkSync(join(workspace, 'src'), join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(backend.editFile('linked/file.ts', [change])).rejects.toThrow('禁止符号链接路径');
    expect(readFileSync(join(workspace, 'src/file.ts'), 'utf8')).toBe(original);
  });

  it('rejects the second concurrent edit when both read the same file snapshot', async () => {
    const { backend } = await fixture(true);
    const path = 'src/file.ts';
    const results = await Promise.allSettled([
      backend.editFile(path, [change]), backend.editFile(path, [{ oldText: 'old', newText: 'other change' }]),
    ]);
    expect(results[0]?.status).toBe('fulfilled');
    expect(results[1]).toEqual({ status: 'rejected', reason: new Error('edit_stale') });
  });

  it.each(['review', 'understand'])('hides and rejects direct writes in %s', async (mode) => {
    const { ctx } = await fixture(false);
    if (mode === 'review') ctx.snapshot.taskKind = 'review';
    else { ctx.nodeType = 'understand'; ctx.snapshot.planConfirmed = false; }
    const { template } = await readEmployeeTemplate(templateRoot('fullstack-engineer'));
    const configuration = { template } as CompiledEmployeeConfiguration;
    expect(runtimeTools(ctx, configuration)).not.toContainEqual(expect.objectContaining({ name: 'starmate_edit_file' }));
    const proxy = await openRuntimeProxy(ctx, configuration, { baseUrl: 'http://127.0.0.1:9', model: 'fake' }, fetch);
    try {
      const res = await fetch('http://127.0.0.1:' + proxy.port + '/mcp', { method: 'POST',
        headers: { authorization: 'Bearer ' + proxy.token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'starmate_edit_file', arguments: { path: 'src/file.ts', edits: [change] } } }),
      });
      expect(await res.text()).toContain('工具不在当前权限交集');
    } finally { await proxy.close(); }
  });
});
