import { expect, it } from 'vitest';
import { allowedOriginsFromEnv, corsOriginAllowed, serviceTokenFromEnv, StartupGuardError } from '../src/startup-guard';
import { buildHttp } from '../src/http';
import { removeTestDir, tempServer } from './helpers';

const strong = 'x'.repeat(40);

it('refuses to expose the default development token on a non-loopback address', () => {
  expect(serviceTokenFromEnv({}, '127.0.0.1', false)).toBe('dev-session');
  expect(serviceTokenFromEnv({}, 'localhost', false)).toBe('dev-session');
  expect(serviceTokenFromEnv({ STARMATE_AUTH_TOKEN: 'short' }, '::1', false)).toBe('short');
  for (const env of [{}, { STARMATE_AUTH_TOKEN: 'dev-session' }, { STARMATE_AUTH_TOKEN: 'too-short-token' }]) {
    expect(() => serviceTokenFromEnv(env, '0.0.0.0', false)).toThrow(StartupGuardError);
  }
  expect(serviceTokenFromEnv({ STARMATE_AUTH_TOKEN: strong }, '0.0.0.0', false)).toBe(strong);
  expect(serviceTokenFromEnv({}, '0.0.0.0', true)).toBe('dev-session');
});

it('only reflects loopback or explicitly registered origins', async () => {
  const allowed = allowedOriginsFromEnv({ STARMATE_ALLOWED_ORIGINS: 'https://rd.example.test' });
  expect(allowed).toEqual(['https://rd.example.test']);
  expect(() => allowedOriginsFromEnv({ STARMATE_ALLOWED_ORIGINS: 'https://rd.example.test/path' })).toThrow(StartupGuardError);
  expect(corsOriginAllowed('http://127.0.0.1:5173', [])).toBe(true);
  expect(corsOriginAllowed('http://[::1]:5173', [])).toBe(true);
  expect(corsOriginAllowed('https://evil.example.test', allowed)).toBe(false);
  expect(corsOriginAllowed(undefined, allowed)).toBe(false);

  const server = tempServer();
  try {
    const app = buildHttp(server.cp, 'token', { allowedOrigins: allowed });
    const headers = { authorization: 'Bearer token' };
    const foreign = await app.inject({ url: '/api/templates', headers: { ...headers, origin: 'https://evil.example.test' } });
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    const listed = await app.inject({ url: '/api/templates', headers: { ...headers, origin: 'https://rd.example.test' } });
    expect(listed.headers['access-control-allow-origin']).toBe('https://rd.example.test');
    await app.close();
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});
