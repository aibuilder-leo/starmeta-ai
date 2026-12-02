import { describe, expect, it } from 'vitest';
import { githubPreflight } from '../scripts/github-preflight';

describe('P0-D GitHub preflight', () => {
  it('checks repository, protection and existing task branch/PR counts using non-redirecting GET', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (target, options) => {
      const url = new URL(String(target));
      calls.push(url.pathname);
      expect(url.hostname).toBe('api.github.com');
      expect(options).toMatchObject({ method: 'GET', redirect: 'error' });
      if (url.pathname.endsWith('/example')) return Response.json({ default_branch: 'main' });
      if (url.pathname.endsWith('/branches/main')) return Response.json({ protected: true, commit: { sha: 'a'.repeat(40) } });
      if (url.pathname.includes('/matching-refs/')) return Response.json([{ ref: 'refs/heads/starmate/W-1' }]);
      return Response.json([{ head: { ref: 'starmate/W-1', repo: { full_name: 'example/example' } } }]);
    }) as typeof fetch;
    const result = await githubPreflight({ repo: 'example/example', token: 'private-test-value', fetchImpl });
    expect(calls).toHaveLength(4);
    expect(result.every((item) => item.passed)).toBe(true);
    expect(result.at(-1)).toMatchObject({ count: 1 });
    expect(JSON.stringify(result)).not.toContain('private-test-value');
    expect(JSON.stringify(result)).not.toContain('example');
  });

  it('fails closed on missing or unreadable repository configuration', async () => {
    expect(await githubPreflight({ repo: 'https://example.test', token: 'x', fetchImpl: () => { throw new Error('no network'); } })).toEqual([
      { id: 'configuration', passed: false },
    ]);
    expect(await githubPreflight({ repo: 'example/repo', token: 'x', fetchImpl: async () => new Response('', { status: 403 }) })).toEqual([
      { id: 'repository_readable', passed: false, status: 403 },
    ]);
  });
});
