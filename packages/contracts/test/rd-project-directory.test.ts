import { expect, it } from 'vitest';
import { DirectoryAccounts, DirectoryQuery, FirstProjectOwner } from '../src/rd';

it('bounds the admin account directory and accepts exactly one first-owner reference', () => {
  const account = { userId: 'user-1', displayName: '同事', issuer: 'https://identity.example.test' };
  expect(DirectoryQuery.parse({ query: '  同 ' })).toEqual({ query: '同' });
  expect(DirectoryAccounts.safeParse({ users: Array.from({ length: 20 }, () => account) }).success).toBe(true);
  expect(DirectoryAccounts.safeParse({ users: Array.from({ length: 21 }, () => account) }).success).toBe(false);
  expect(DirectoryAccounts.safeParse({ users: [{ ...account, sub: 'private' }] }).success).toBe(false);
  expect(DirectoryAccounts.safeParse({ users: [{ ...account, email: 'person@example.test' }] }).success).toBe(false);
  expect(FirstProjectOwner.safeParse({ userId: account.userId }).success).toBe(true);
  expect(FirstProjectOwner.safeParse({ issuer: account.issuer, sub: 'manual' }).success).toBe(true);
  expect(FirstProjectOwner.safeParse({ issuer: account.issuer, sub: 'manual', userId: account.userId }).success).toBe(false);
});
