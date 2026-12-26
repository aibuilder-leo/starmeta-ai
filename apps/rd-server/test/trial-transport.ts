import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect } from 'vitest';
import { PodSandboxProvider } from '../src/providers/pod-sandbox';
import type { SandboxAcquireRequest, SandboxExecChunk, SandboxExecRequest, SandboxExecResult } from '../src/providers/sandbox';
import { decision } from '../src/p1/trial-selector';
import { removeTestDir } from './helpers';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** In-memory transport fixture. One test runs the actual fixed program under Node permissions.
 * It does not exercise container admission, delivery verification or an employee model. */
export class TrialTransport extends PodSandboxProvider {
  boxes = new Map<string, Map<string, string>>();
  released: string[] = [];
  available = true;
  confirm = true;
  executeProgram = false;
  mode: 'ok' | 'corrupt' | 'unstable' | 'simulated' | 'timeout' | 'broken' | 'wrong' = 'ok';
  calls = 0;
  pauses?: Promise<void>;
  rejectAcquisition = false;
  onStep?: () => void;

  constructor() {
    super({ apiServerUrl: 'https://fixture.invalid', token: 'fixture', namespace: 'trial',
      image: 'verifier@sha256:' + 'a'.repeat(64), serviceAccount: 'none',
      fetchImpl: async () => { throw new Error('unexpected network call'); } });
  }
  override trialEnvironment() { return 'b'.repeat(64); }
  override health() { return { available: this.available }; }
  override async acquire(req: SandboxAcquireRequest) {
    expect(req).toMatchObject({ purpose: 'verify', egress: [], limits: { memoryMb: 256, cpus: 1 } });
    const sandboxId = 'sbx_' + (this.boxes.size + 1);
    const handle = { sandboxId, remoteRef: 'sbx-' + (this.boxes.size + 1) };
    req.onProvision?.(handle);
    this.boxes.set(sandboxId, new Map());
    await this.pauses;
    if (this.rejectAcquisition) throw new Error('uncertain create outcome');
    return handle;
  }
  override async writeFile(id: string, path: string, content: string) {
    expect(['inputs.json', 'verify-trigger.mjs']).toContain(path);
    this.boxes.get(id)!.set(path, content);
  }
  override async exec(id: string, req: SandboxExecRequest, output: (chunk: SandboxExecChunk) => void): Promise<SandboxExecResult> {
    expect(req).toMatchObject({ cwd: '.', readOnly: true, argv: ['/usr/local/bin/node', 'verify-trigger.mjs'] });
    expect(req.shell).toBeUndefined();
    this.calls++;
    this.onStep?.();
    if (this.mode === 'broken') throw new Error('transport failure with private debug text');
    if (this.mode === 'timeout') return { status: 'timeout', exitCode: 124, durationMs: 10 };
    const files = this.boxes.get(id)!;
    const code = files.get('verify-trigger.mjs')!, data = files.get('inputs.json')!;
    let message: string;
    if (this.executeProgram) {
      // A temporary root may be a symlink (e.g. /var on macOS). Node checks
      // permission against the canonical module path, including for import.meta.url.
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'p2-verifier-')));
      try {
        for (const [name, value] of files) writeFileSync(join(dir, name), value);
        const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + dir, 'verify-trigger.mjs'],
          { cwd: dir, encoding: 'utf8', env: {}, timeout: 8000, windowsHide: true });
        if (result.status !== 0) throw new Error('fixed program failed');
        message = result.stdout;
      } finally { removeTestDir(dir); }
    } else {
      const { nonce, questions, rule, variant } = JSON.parse(data);
      const bits: boolean[] = questions.map((row: Parameters<typeof decision>[1]) => decision(rule, row, variant));
      if ((this.mode === 'unstable' && this.calls === 2) || this.mode === 'wrong') bits[0] = !bits[0];
      message = JSON.stringify({ nonce, bits, payload: sha(data), code: this.mode === 'corrupt' ? 'wrong' : sha(code) });
    }
    output({ stream: 'stdout', text: message });
    return { status: 'exited', durationMs: 9, exitCode: 0, ...(this.mode === 'simulated' ? { simulated: true } : {}) };
  }
  override async release(id: string) {
    if (this.confirm) this.released.push(id);
    return { confirmed: this.confirm };
  }
}
