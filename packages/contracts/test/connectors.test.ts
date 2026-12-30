import { describe, it, expect } from 'vitest';
import { ConnectorCommand, DelegationCommand } from '../src/rd';
describe('connector boundary', () => {
  const version = '64a2f6c3-ca90-4ce0-9b7f-4ebcd96f2167';
  it('accepts just a key, keeps scope on delegation and rejects client-supplied OAuth tokens', () => {
    const bind = (secret: unknown) => ConnectorCommand.safeParse({ action: 'bind', version: null, secret }).success;
    const token = 'test-only-credential';
    expect(bind({ provider: 'ezone', token })).toBe(true);
    expect(bind({ provider: 'ezone', token, username: 'untrusted' })).toBe(false);
    expect(bind({ provider: 'galaxy', token: 'glx_' + token })).toBe(true);
    expect(bind({ provider: 'galaxy', token })).toBe(false);
    expect(bind({ provider: 'github', token, refresh: 'untrusted' })).toBe(false);
    const login = { action: 'github-login', version: null };
    expect(ConnectorCommand.safeParse(login).success).toBe(true);
    expect(ConnectorCommand.safeParse({ ...login, redirect_uri: 'https://wrong.example' }).success).toBe(false);
    expect(
      DelegationCommand.safeParse({
        action: 'galaxy',
        version: null,
        credential: version,
        days: 1,
        review: false,
      }).success
    ).toBe(false);
  });
  it('keeps credential envelopes separate from plaintext and repository requests', () => {
    const envelope = {
      action: 'sealed',
      challenge: version,
      publicKey: 'A'.repeat(43) + '=',
      nonce: 'B'.repeat(32),
      box: 'C'.repeat(128),
    };
    expect(ConnectorCommand.parse(envelope)).toEqual(envelope);
    for (const extra of [{ token: 'unexpected' }, { nonce: 'invalid' }, { box: 'A'.repeat(20000) }, { userId: 'bob' }])
      expect(ConnectorCommand.safeParse({ ...envelope, ...extra }).success).toBe(false);
    expect(ConnectorCommand.safeParse({ action: 'prepare', provider: 'github' }).success).toBe(false);
  });
  it('does not accept a caller, chosen host or token in a grant', () => {
    const input = {
      action: 'bind',
      version: null,
      secret: { provider: 'ezone', username: 'alice', company: 'dev', token: 'test-only-credential' },
    };
    expect(ConnectorCommand.safeParse(input).success).toBe(true);
    for (const extra of [{ issuer: 'mine' }, { userId: 'someone' }, { origin: 'https://wrong.example' }])
      expect(ConnectorCommand.safeParse({ ...input, ...extra }).success).toBe(false);
    const grant = { action: 'repository', version: null, credential: version, days: 30, publish: false };
    expect(DelegationCommand.safeParse(grant).success).toBe(true);
    for (const extra of [{ days: 91 }, { token: 'no' }, { repository: 'another' }])
      expect(DelegationCommand.safeParse({ ...grant, ...extra }).success).toBe(false);
  });
});
