import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ksyunClientFromEnv } from '../src/knowledge/ksyun';

const { lookup, request } = vi.hoisted(() => ({
  lookup: vi.fn(),
  request: vi.fn<(url: URL, options: RequestOptions, receive: (message: Readable) => void) => EventEmitter & { end: (body?: string) => void }>(),
}));
vi.mock('node:dns', () => ({ lookup }));
vi.mock('node:https', () => ({ request }));

const env = {
  STARMATE_KSYUN_AICP_ENDPOINT: 'https://aicp.example.invalid:8443',
  STARMATE_KSYUN_AICP_CONNECT_HOST: 'route.example.invalid',
  STARMATE_KSYUN_ACCESS_KEY_ID: 'fixture-id',
  STARMATE_KSYUN_SECRET_ACCESS_KEY: 'fixture-key',
};

function reply(statusCode: number, json: string) {
  const body = vi.fn();
  request.mockImplementationOnce((_url, _options, receive) => Object.assign(new EventEmitter(), {
    end(value?: string) {
      body(value);
      receive(Object.assign(Readable.from([Buffer.from(json)]), { statusCode, headers: { 'content-type': 'application/json' } }));
    },
  }));
  return body;
}

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AICP private DNS route', () => {
  it('accepts only DNS names, rejecting IP literals, numeric aliases, userinfo, ports and URL syntax', () => {
    for (const value of ['127.0.0.1', '127.1', '0x7f000001', '0x7f.0x0.0x0.0x1', '[::1]', 'localhost',
      'https://route.example.invalid', 'route.example.invalid:443', 'route.example.invalid/path',
      'route.example.invalid?x=1', 'route.example.invalid#hash', 'user@route.example.invalid',
      '.example.invalid', 'foo..example.invalid', '-foo.example.invalid', 'foo-.example.invalid', 'a'.repeat(64) + '.invalid']) {
      expect(() => ksyunClientFromEnv({ ...env, STARMATE_KSYUN_AICP_CONNECT_HOST: value })).toThrow(/CONNECT_HOST/);
    }
    expect(() => ksyunClientFromEnv({ ...env, STARMATE_KSYUN_AICP_ENDPOINT: 'https://127.0.0.1' })).toThrow(/域名/);
    expect(request).not.toHaveBeenCalled();
  });

  it('changes DNS alone and signs the original origin, keeping the server name, port and certificate checks intact', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-02-04T07:09:11Z') });
    const post = reply(200, '{"Records":[]}');
    const params = { Query: 'test', DatasetId: 'demo' };
    await expect(ksyunClientFromEnv(env)!.call('RetrieveKnowledge', params)).resolves.toEqual({ Records: [] });
    const [target, options] = request.mock.calls[0]!;
    expect(target.href).toBe(env.STARMATE_KSYUN_AICP_ENDPOINT + '/?Action=RetrieveKnowledge&Version=2025-11-14');
    expect(options).toMatchObject({ agent: false, method: 'POST', servername: 'aicp.example.invalid', rejectUnauthorized: true,
      headers: { host: 'aicp.example.invalid:8443' } });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const callback = vi.fn();
    options.lookup!(target.hostname, { all: true }, callback);
    expect(lookup).toHaveBeenCalledWith(env.STARMATE_KSYUN_AICP_CONNECT_HOST, { all: true }, callback);
    expect(JSON.stringify(options.headers)).not.toContain(env.STARMATE_KSYUN_AICP_CONNECT_HOST);
    const injected = vi.fn<typeof fetch>(async () => Response.json({ Records: [] }));
    await ksyunClientFromEnv(env, injected)!.call('RetrieveKnowledge', params);
    const [originalURL, original] = injected.mock.calls[0]!;
    expect(String(originalURL)).toBe(target.href);
    expect(post).toHaveBeenCalledWith(original?.body);
    expect(options.headers).toMatchObject({ authorization: new Headers(original?.headers).get('authorization') });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not follow redirects, retry over another route, or bypass the streaming response budget', async () => {
    const fallback = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fallback);
    const client = ksyunClientFromEnv(env)!;
    reply(302, '');
    await expect(client.call('ListSkillSpaces', {})).rejects.toMatchObject({ reason: 'upstream' });
    expect(request.mock.calls[0]![1].method).toBe('GET');
    reply(403, 'private failure');
    await expect(client.call('ListSkillSpaces', {})).rejects.toMatchObject({ reason: 'unauthorized' });
    reply(200, JSON.stringify({ Data: 'x'.repeat(524288) }));
    await expect(client.call('ListSkillSpaces', {})).rejects.toMatchObject({ reason: 'invalid_response' });
    expect(request).toHaveBeenCalledTimes(3);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('propagates cancellation and keeps the original fetch transport when there is no override', async () => {
    const controller = new AbortController();
    request.mockImplementationOnce((_url, options) => {
      const req = Object.assign(new EventEmitter(), { end() {} });
      options.signal!.addEventListener('abort', () => req.emit('error', new Error('private network failure')), { once: true });
      return req;
    });
    const pending = ksyunClientFromEnv(env)!.call('ListSkillSpaces', {}, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: 'timeout' });
    const original = vi.fn<typeof fetch>(async () => Response.json({ Code: 0 }));
    vi.stubGlobal('fetch', original);
    await ksyunClientFromEnv({ ...env, STARMATE_KSYUN_AICP_CONNECT_HOST: '' })!.call('ListSkillSpaces', {});
    expect(original).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });
});
