import { expect, it } from 'vitest';
import { personalRepositoryAddress, PersonalRepositoryInput, PendingRepository } from '../src/rd/browser';

const ezone = 'https://code.example.test:8443';
const github = 'https://github.com/Octo/Orders';
it('accepts HTTPS GitHub and configured Ezone clone URLs and removes the git suffix', () => {
  expect(personalRepositoryAddress('  https://GitHub.com/Octo/Orders.git/ ', null))
    .toEqual({ provider: 'github', repository: 'Octo/Orders', url: github });
  expect(personalRepositoryAddress(ezone + '/team/tools/shop.git', ezone))
    .toEqual({ provider: 'ezone', repository: 'team/tools/shop', url: ezone + '/team/tools/shop' });
  expect(personalRepositoryAddress(ezone + '/team/tools/shop.git', null)).toBeUndefined();
});
it('rejects credentials, local paths, non-canonical and provider lookalike addresses before network activity', () => {
  for (const input of ['file:///etc', '/home/repo', 'git@github.com:octo/app', 'http://github.com/a/b', 'https://user:pass@github.com/a/b',
    'https://@github.com/a/b', 'https://octo@github.com/a/b', 'https://github.com.evil.test/o/p', 'https://github.com:443/o/p',
    'https://github.com/x/../o/p', 'https://github.com/x/%2e%2e/o/p', 'https://github.com/o/..git', 'https://github.com/o/ghp_private',
    github + '.git.git', github + '?token=value', github + '?', github + '#', github + '/tree/main', github + '\\..\n', github + '/%2F',
    ezone + '/team/..//dir/x', ezone + '/a/b', ezone + '/code/repo/-/tree', ezone + '/a/b/./c', ezone + '/a/b/../c',
    'https://code.example.test/a/b/c', 'https://code.example.test:8443/a/b/c#token']) {
    expect(personalRepositoryAddress(input, ezone), input).toBeUndefined();
  }
});
it('does not accept owner, local directory, credentials or an externally chosen provider', () => {
  for (const key of ['firstOwner', 'repoPath', 'token', 'source', 'provider', 'projectId', 'owner', 'issuer', 'baseBranch']) {
    expect(PersonalRepositoryInput.safeParse({ url: github, [key]: 'secret' }).success).toBe(false);
  }
  expect(PendingRepository.safeParse({ id: '2e643c98-cd34-4ff3-b5f0-838b2b52b628', createdAt: new Date().toISOString(),
    provider: 'github', url: github, authorization: 'https_required', token: 'secret' }).success).toBe(false);
});
