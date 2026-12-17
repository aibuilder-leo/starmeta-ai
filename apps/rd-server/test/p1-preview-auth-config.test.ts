import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { migrateAuth, SqliteAuthRepository } from '../src/auth';
import { Db } from '../src/db';
import { p1AuthConfigFromEnv, previewAuthConfigFromEnv } from '../src/p1/preview-auth-config';

const valid = {
  STARMATE_P1_PREVIEW_PUBLIC_ORIGIN: 'https://preview.example.test:8443/',
  STARMATE_P1_PREVIEW_OIDC_ISSUER: 'https://login.example.test/oidc/team',
  STARMATE_P1_PREVIEW_OIDC_CLIENT_ID: 'preview-synthetic-client',
  STARMATE_P1_PREVIEW_OIDC_CLIENT_SECRET: 'preview-synthetic-secret',
  STARMATE_P1_PREVIEW_CHALLENGE_KEY: Buffer.alloc(32, 1).toString('base64url'),
  STARMATE_P1_PREVIEW_CSRF_KEY: Buffer.alloc(32, 2).toString('base64url'),
} satisfies NodeJS.ProcessEnv;
const writable = Object.fromEntries(Object.entries(valid).map(([name, value]) => [name.replace('P1_PREVIEW_', 'P1_'), value]));

describe('previewAuthConfigFromEnv', () => {
  it('builds the shared-host callback from a trusted origin and a separate path', () => {
    const env = { ...writable, STARMATE_P1_PUBLIC_ORIGIN: 'http://office.example.test',
      STARMATE_P1_STAGING_ALLOW_HTTP: '1', STARMATE_P1_BASE_PATH: '/starmeta' };
    const config = p1AuthConfigFromEnv(env, 'writable');
    expect(config.redirectUri.href).toBe('http://office.example.test/starmeta/rd-api/api/auth/callback');
    expect(previewAuthConfigFromEnv({ ...valid, STARMATE_P1_BASE_PATH: '/starmeta' }).redirectUri.href)
      .toBe('https://preview.example.test:8443/starmeta/rd-api/api/auth/callback');
    expect(() => p1AuthConfigFromEnv({ ...env, STARMATE_P1_STAGING_ALLOW_HTTP: '0' }, 'writable')).toThrow('PUBLIC_ORIGIN');
    for (const path of ['/', '//other.test', '/a/..', '/%2f', '/starmeta/', '/x?y', '/a#x', '/bad;', '/a"b', '/healthz', '/readyz']) {
      expect(() => p1AuthConfigFromEnv({ ...env, STARMATE_P1_BASE_PATH: path }, 'writable')).toThrow('STARMATE_P1_BASE_PATH');
    }
  });

  it('constructs the fixed same-origin callback and auth service locally', () => {
    const outbound = vi.spyOn(globalThis, 'fetch');
    const db = new Db(new DatabaseSync(':memory:'));
    try {
      const config = previewAuthConfigFromEnv({ ...valid, STARMATE_P1_PREVIEW_OIDC_REDIRECT_URI: 'https://other.example.test/' });
      expect(config.redirectUri.href).toBe('https://preview.example.test:8443/rd-api/api/auth/callback');
      db.tx(() => migrateAuth(db));
      expect(config.auth(new SqliteAuthRepository(db)).authenticate(undefined)).toBeUndefined();
      expect(outbound).not.toHaveBeenCalled();
      expect(JSON.stringify(config)).not.toContain(valid.STARMATE_P1_PREVIEW_OIDC_CLIENT_SECRET);
    } finally {
      db.raw.close();
      outbound.mockRestore();
    }
  });

  it.each(Object.keys(valid))('fails closed when %s is absent', (name) => {
    expect(() => previewAuthConfigFromEnv({ ...valid, [name]: undefined }))
      .toThrow(`p1_preview_auth_config_invalid:${name}`);
  });

  it('scopes the preview HTTP opt-in to the preview profile and requires an HTTPS issuer', () => {
    const env = { ...valid, STARMATE_P1_PREVIEW_ALLOW_HTTP: '1', STARMATE_P1_PREVIEW_PUBLIC_ORIGIN: 'http://preview.example.test:8080' };
    expect(previewAuthConfigFromEnv(env).redirectUri.href).toBe('http://preview.example.test:8080/rd-api/api/auth/callback');
    expect(() => previewAuthConfigFromEnv({ ...env, STARMATE_P1_PREVIEW_OIDC_ISSUER: 'http://login.example.test/oidc' }))
      .toThrow('p1_preview_auth_config_invalid:STARMATE_P1_PREVIEW_OIDC_ISSUER');
    expect(() => p1AuthConfigFromEnv({ ...writable, STARMATE_P1_PUBLIC_ORIGIN: env.STARMATE_P1_PREVIEW_PUBLIC_ORIGIN,
      STARMATE_P1_PREVIEW_ALLOW_HTTP: env.STARMATE_P1_PREVIEW_ALLOW_HTTP }, 'writable'))
      .toThrow('p1_auth_config_invalid:STARMATE_P1_PUBLIC_ORIGIN');
  });

  it('accepts the writable HTTP callback only with the staging opt-in and an HTTPS issuer', () => {
    const origin = 'http://rd.example.test';
    const env = { ...writable, STARMATE_P1_PUBLIC_ORIGIN: origin };
    expect(() => p1AuthConfigFromEnv(env, 'writable')).toThrow('p1_auth_config_invalid:STARMATE_P1_PUBLIC_ORIGIN');
    const staged = { ...env, STARMATE_P1_STAGING_ALLOW_HTTP: '1' };
    expect(p1AuthConfigFromEnv(staged, 'writable').redirectUri.href).toBe(origin + '/rd-api/api/auth/callback');
    expect(() => p1AuthConfigFromEnv({ ...staged, STARMATE_P1_OIDC_ISSUER: 'http://login.example.test' }, 'writable'))
      .toThrow('p1_auth_config_invalid:STARMATE_P1_OIDC_ISSUER');
    expect(() => previewAuthConfigFromEnv({ ...valid, STARMATE_P1_PREVIEW_PUBLIC_ORIGIN: origin,
      STARMATE_P1_STAGING_ALLOW_HTTP: '1' })).toThrow('p1_preview_auth_config_invalid:STARMATE_P1_PREVIEW_PUBLIC_ORIGIN');
  });

  it.each([
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'http://127.0.0.1:8443'],
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'https://preview.example.test/path'],
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'https://preview.example.test/%2e'],
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'https://preview.example.test?'],
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'https://preview.example.test#'],
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'https://@preview.example.test'],
    ['STARMATE_P1_PREVIEW_PUBLIC_ORIGIN', 'https://preview.example.test\\path'],
    ['STARMATE_P1_PREVIEW_OIDC_ISSUER', 'http://login.example.test/oidc'],
    ['STARMATE_P1_PREVIEW_OIDC_ISSUER', 'https://login.example.test/oidc/../team'],
    ['STARMATE_P1_PREVIEW_OIDC_ISSUER', 'https://login.example.test/oidc?tenant=anything'],
    ['STARMATE_P1_PREVIEW_OIDC_ISSUER', 'https://login.example.test/oidc#tenant'],
    ['STARMATE_P1_PREVIEW_OIDC_CLIENT_ID', '  '],
    ['STARMATE_P1_PREVIEW_OIDC_CLIENT_SECRET', 'synthetic-secret\n'],
    ['STARMATE_P1_PREVIEW_CHALLENGE_KEY', Buffer.alloc(31, 4).toString('base64url')],
    ['STARMATE_P1_PREVIEW_CHALLENGE_KEY', `${valid.STARMATE_P1_PREVIEW_CHALLENGE_KEY}=`],
    ['STARMATE_P1_PREVIEW_CSRF_KEY', `${'A'.repeat(42)}B`],
    ['STARMATE_P1_PREVIEW_CSRF_KEY', valid.STARMATE_P1_PREVIEW_CHALLENGE_KEY],
  ])('rejects invalid %s input', (name, value) => {
    expect(() => previewAuthConfigFromEnv({ ...valid, [name]: value }))
      .toThrow(`p1_preview_auth_config_invalid:${name}`);
  });

  it('keeps raw URL parsing errors and supplied credentials out of errors', () => {
    const attempt = () => previewAuthConfigFromEnv({
      ...valid, STARMATE_P1_PREVIEW_OIDC_ISSUER: 'https://[synthetic-confidential-marker',
    });
    expect(attempt).toThrow(new Error('p1_preview_auth_config_invalid:STARMATE_P1_PREVIEW_OIDC_ISSUER'));
    try { attempt(); } catch (error) {
      expect(String(error)).not.toContain('synthetic-confidential-marker');
      expect(error).not.toHaveProperty('input');
      expect(error).not.toHaveProperty('cause');
    }
  });
});
