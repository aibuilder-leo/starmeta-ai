import { describe, expect, it } from 'vitest';
import {
  CodeHostMode,
  CreateProjectBody,
  DEFAULT_EMPLOYEE_BUDGET,
  GitlabEventSpec,
  PublisherMode,
  UpdateProjectBody,
  isWeeklyBudgetExceeded,
} from '../src/rd';

describe('RD completion contracts (projects, conventions, github modes, weekly budget)', () => {
  it('validates CreateProjectBody defaults and rejects duplicate command IDs or unknown fields', () => {
    const parsed = CreateProjectBody.parse({
      requestId: 'req-prj-1',
      name: 'demo-project',
      repoPath: '/tmp/demo-project',
      codeHostKind: 'github',
      remoteProjectRef: 'example-org/demo-project',
    });
    expect(parsed.baseBranch).toBe('main');
    expect(parsed.protectedPaths).toEqual(['.git/**']);
    expect(parsed.conventionsRef).toBe('README.md');
    expect(parsed.conventionsText).toBe('');
    expect(parsed.codeHostKind).toBe('github');

    expect(CreateProjectBody.safeParse({
      requestId: 'req-prj-2',
      name: 'dup',
      repoPath: '/tmp/dup',
      commands: [
        { id: 'c1', kind: 'test', command: 'node a.mjs', cwd: '.', required: true, timeoutMs: 5000, resultFormat: 'exit_code' },
        { id: 'c1', kind: 'test', command: 'node b.mjs', cwd: '.', required: true, timeoutMs: 5000, resultFormat: 'exit_code' },
      ],
    }).success).toBe(false);

    expect(CreateProjectBody.safeParse({
      requestId: 'req-prj-3',
      name: 'secret-attempt',
      repoPath: '/tmp/s',
      token: 'ghp_forbidden',
    }).success).toBe(false);
  });

  it('accepts conventionsText and codeHost metadata in UpdateProjectBody while staying strict', () => {
    const updated = UpdateProjectBody.parse({
      expectedVersion: 2,
      name: 'Demo Project',
      conventionsText: '所有新增 URL 抓取逻辑必须经过 fetchUrlPolicy 校验。',
      codeHostKind: 'github',
      remoteProjectRef: 'example-org/demo-project',
    });
    expect(updated.conventionsText).toContain('fetchUrlPolicy');
    expect(UpdateProjectBody.safeParse({ expectedVersion: 2, conventionsText: 'x'.repeat(8001) }).success).toBe(false);
  });

  it('supports GitHub and limits EzOne to review publishing', () => {
    expect(PublisherMode.parse('ezone')).toBe('ezone');
    expect(PublisherMode.parse('github')).toBe('github');
    expect(CodeHostMode.safeParse('ezone').success).toBe(false);
    expect(CodeHostMode.options).toEqual(['fake', 'gitlab', 'github']);
    expect(GitlabEventSpec.parse({ kind: 'gitlab_event', event: 'mr_opened' }))
      .toEqual({ kind: 'gitlab_event', event: 'mr_opened' });
    expect(GitlabEventSpec.parse({ kind: 'gitlab_event', provider: 'github', event: 'mr_opened' }))
      .toEqual({ kind: 'gitlab_event', provider: 'github', event: 'mr_opened' });
  });

  it('evaluates 60h weekly employee active budget accurately', () => {
    expect(DEFAULT_EMPLOYEE_BUDGET.weeklyWallMs).toBe(60 * 60 * 60 * 1000);
    expect(isWeeklyBudgetExceeded(60 * 60 * 60 * 1000 - 1)).toBe(false);
    expect(isWeeklyBudgetExceeded(60 * 60 * 60 * 1000)).toBe(true);
  });
});
