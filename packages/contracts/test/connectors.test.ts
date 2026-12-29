import { describe, it, expect } from 'vitest';
import { ConnectorCommand, DelegationCommand } from '../src/rd';
describe('connector boundary', () => {
  it('does not accept a caller, chosen host or token in a grant', () => {
    const version = '64a2f6c3-ca90-4ce0-9b7f-4ebcd96f2167';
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
