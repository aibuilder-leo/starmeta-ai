import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitOk } from '../src/git';
import { ensureSeedRepo, readOnlyProbe } from '../src/workspace';
import { removeTestDir } from './helpers';

it('probes the registered base of a bare checkout even when HEAD points elsewhere and never changes its refs', () => {
  const home = mkdtempSync(join(tmpdir(), 'rd-probe-'));
  try {
    const { path, sha } = ensureSeedRepo(home);
    const bare = join(home, 'checkout.git');
    gitOk(home, ['clone','--bare','--no-local',path,bare],home);
    gitOk(path, ['rm','README.md'],home);
    gitOk(path, ['commit','-m','no readme'],home);
    gitOk(bare, ['fetch',path,'HEAD:refs/heads/without-readme'],home);
    gitOk(bare, ['symbolic-ref','HEAD','refs/heads/without-readme'],home);
    const refs = gitOk(bare, ['show-ref','--head'],home);
    expect(readOnlyProbe(bare,'main').ok).toBe(true);
    expect(readOnlyProbe(bare,'without-readme').ok).toBe(false);
    expect(readOnlyProbe(bare,'missing').ok).toBe(false);
    expect(gitOk(bare, ['show-ref','--head'],home)).toBe(refs);
    expect(gitOk(bare, ['rev-parse','main'],home)).toBe(sha);
    expect(readOnlyProbe(path,'main').ok).toBe(false);
  } finally { removeTestDir(home); }
});
