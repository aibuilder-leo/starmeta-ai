import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { repositoryOptionsFromEnv } from '../src/repositories/connections';
import { GithubUserAuth } from '../src/connectors/github';

afterEach(() => {
  vi.useRealTimers();
});

it('keeps the device secret on the server, honors slow_down, and isolates cancellation and polling by login', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const deviceCode = randomBytes(20).toString('hex');
  const config = { clientId: 'example', device: true as const };
  let polls = 0;
  const auth = new GithubUserAuth(
    config,
    async (url, init) => {
      if (String(url).endsWith('/device/code'))
        return Response.json({
          device_code: deviceCode,
          user_code: 'ABCD-1234',
          interval: 5,
          expires_in: 900,
          verification_uri: 'https://github.com/login/device',
        });
      expect(new URLSearchParams(String(init?.body)).get('device_code')).toBe(deviceCode);
      polls++;
      return Response.json({ error: polls === 1 ? 'slow_down' : 'authorization_pending' });
    },
    'https://rd.example.test'
  );
  const login = await auth.start('owner', null);
  if (login.flow !== 'device') throw Error('expected device flow');
  expect(JSON.stringify(login)).not.toContain(deviceCode);
  const { challenge } = login;
  const bind = vi.fn(async () => {});
  const poll = () => auth.poll('owner', challenge, bind);
  auth.cancel('stranger', challenge);
  await expect(auth.poll('stranger', challenge, bind)).rejects.toMatchObject({ code: 'unauthorized_action' });
  await poll();
  expect(polls).toBe(0);
  vi.setSystemTime(Date.now() + 5000);
  expect(await poll()).toEqual({ interval: 10 });
  vi.setSystemTime(Date.now() + 5100);
  await poll();
  expect(polls).toBe(1);
  vi.setSystemTime(Date.now() + 5000);
  await poll();
  expect(polls).toBe(2);
  expect(bind).not.toHaveBeenCalled();
  auth.cancel('owner', challenge);
  await expect(poll()).rejects.toMatchObject({ code: 'unauthorized_action' });
});

it('checks cancellation again after user verification and before persisting a device grant', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const config = { clientId: 'example', device: true as const };
  const auth = new GithubUserAuth(
    config,
    async (url) =>
      Response.json(
        String(url).endsWith('/device/code')
          ? {
              device_code: randomBytes(20).toString('hex'),
              user_code: 'ABCD-1234',
              interval: 5,
              expires_in: 900,
              verification_uri: 'https://github.com/login/device',
            }
          : { access_token: randomBytes(20).toString('hex') }
      ),
    'https://rd.example.test'
  );
  const login = await auth.start('owner', null);
  if (login.flow !== 'device') throw Error('expected device flow');
  vi.setSystemTime(Date.now() + 5000);
  await expect(
    auth.poll('owner', login.challenge, async (_, __, check) => {
      auth.cancel('owner', login.challenge);
      check();
    })
  ).rejects.toMatchObject({ code: 'unauthorized_action' });
});

it('uses only the public client ID for device flow and refresh, while web login requires a secret', async () => {
  const env = { STARMATE_GITHUB_USER_CLIENT_ID: 'example' };
  const options = (extra: NodeJS.ProcessEnv) => repositoryOptionsFromEnv(extra, '', 'http://rd.example.test', false);
  expect(() => options(env)).toThrow('Incomplete GitHub user authorization');
  expect(() => options({ STARMATE_GITHUB_USER_DEVICE_FLOW: '1' })).toThrow('Incomplete GitHub user authorization');
  const { githubUser } = options({ ...env, STARMATE_GITHUB_USER_DEVICE_FLOW: '1' });
  expect(githubUser?.device).toBe(true);
  const refresh = randomBytes(20).toString('hex');
  const token = randomBytes(20).toString('hex');
  const auth = new GithubUserAuth(
    githubUser!,
    async (_, init) => {
      const fields = Object.fromEntries(new URLSearchParams(String(init?.body)));
      expect(fields).toEqual({ client_id: 'example', grant_type: 'refresh_token', refresh_token: refresh });
      return Response.json({ access_token: token, expires_in: 3600 });
    },
    ''
  );
  const result = await auth.refresh({ provider: 'github', token, oauth: { clientId: 'example', refresh } });
  expect(result?.token).toBe(token);
});

it('keeps the same device challenge on a temporary disconnect and backs off until authorized', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const code = randomBytes(20).toString('hex');
  let starts = 0;
  let polls = 0;
  const auth = new GithubUserAuth(
    { clientId: 'example', device: true },
    async (url, init) => {
      if (String(url).endsWith('/device/code')) {
        if (++starts === 1) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
        return Response.json({
          device_code: code,
          user_code: 'ABCD-1234',
          interval: 5,
          expires_in: 899,
          verification_uri: 'https://github.com/login/device',
        });
      }
      expect(new URLSearchParams(String(init?.body)).get('device_code')).toBe(code);
      if (++polls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      if (polls === 2) return new Response(null, { status: 503 });
      return Response.json({ access_token: randomBytes(20).toString('hex') });
    },
    ''
  );
  const login = await auth.start('owner', null);
  if (login.flow !== 'device') throw Error('expected device flow');
  const bind = vi.fn(async () => {});
  const poll = () => auth.poll('owner', login.challenge, bind);
  vi.setSystemTime(Date.now() + 5000);
  expect(await poll()).toEqual({ interval: 10, reconnecting: true });
  vi.setSystemTime(Date.now() + 6000);
  await poll();
  expect(polls).toBe(1);
  vi.setSystemTime(Date.now() + 4000);
  expect(await poll()).toEqual({ interval: 20, reconnecting: true });
  vi.setSystemTime(Date.now() + 20000);
  await poll();
  expect(starts).toBe(2);
  expect(bind).toHaveBeenCalledOnce();
});
