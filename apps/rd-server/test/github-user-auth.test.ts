import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { GithubUserAuth } from '../src/connectors/github';

afterEach(() => {
  vi.useRealTimers();
});

it('keeps the device secret on the server, honors slow_down, and isolates cancellation and polling by login', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const deviceCode = randomBytes(20).toString('hex');
  const config = { clientId: 'example', clientSecret: randomBytes(20).toString('hex'), device: true };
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
  const config = { clientId: 'example', clientSecret: randomBytes(20).toString('hex'), device: true };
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
