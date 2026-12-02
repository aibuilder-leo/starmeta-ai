import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('FakeRuntime 端到端脚本', () => {
  // Y1-1: this case spawns `pnpm exec tsx` (pnpm resolution + tsx compile + full server boot) as a
  // child process. Measured wall time: 5.5 s alone, 11.1–21.4 s inside the full CPU-bound suite,
  // and 31.3 s under machine load on 2026-11-10 (`.local/review2-2026-11-10/test.log`), which
  // tripped the previous 30 s cap even though the script itself completed. The cost is process
  // startup + parallel-fork contention, not a product path; a per-case 90 s ceiling keeps the
  // regression signal without retries or a global timeout increase.
  it('创建员工到待验收再验收', () => {
    const output = execFileSync('pnpm', ['-w', 'exec', 'tsx', 'apps/rd-server/scripts/e2e-fake-runtime.ts'], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      encoding: 'utf8',
    });
    expect(output).toContain('e2e ok');
    expect(output).toContain('state=done');
    expect(output).toContain('tree=');
  }, 90_000);
});
