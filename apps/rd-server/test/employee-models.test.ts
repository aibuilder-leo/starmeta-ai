import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateEmployeeV3Body } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import { removeTestDir } from './helpers';

import { DshChatRuntime } from '../src/chat/runtime';
import { DshCodingRuntime, modelConfigFromEnv } from '../src/dsh-coding';
import { EmployeeModels, modelLimits } from '../src/employee-models';
import { EmployeeModelUpdate } from '@starmeta-ai/contracts/rd';

it('limits model overrides to visible employees and owners, freezes both actors, and never leaks gateway settings', async () => {
  const origin = 'https://rd.example.test';
  const issuer = 'https://id.example.test';
  const at = '2027-01-01T12:00:00Z';
  const dir = mkdtempSync(join(tmpdir(), 'rd-ops-'));
  const config = modelConfigFromEnv({ STARMATE_MODEL_NAME: 'primary', STARMATE_MODEL_BASE_URL: 'https://gateway.invalid',
    STARMATE_MODEL_PRICE_MILLI_PER_1K_INPUT: '7', STARMATE_MODEL_API_KEY: 'private-test-value',
    STARMATE_EMPLOYEE_MODELS: '["secondary"]', STARMATE_REASONING_MODELS: '["secondary"]' });
  const chatRuntime = new DshChatRuntime(dir, config);
  const probes: string[] = [];
  chatRuntime.probeModel = async route => { probes.push(route.model); return true; };
  const server = openServer(dir, { chatRuntime, p1: createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    platformAdmins: [{ issuer, sub: 'admin' }],
    existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({ repository, publicOrigin: origin, now: () => Date.parse(at),
      challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 9) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 10) } },
      oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
    }),
  }) });
  try {
    await server.ready;
    const db = server.cp.store.database;
    const sign = async (sub: string, fill: number) => {
      const token = Buffer.alloc(32, fill).toString('base64url');
      new SqliteAuthRepository(db).issueSession({ issuer, sub, displayName: sub }, sub + '-fallback', {
        tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: '2027-01-02T00:00:00Z',
      }, undefined, at);
      const cookie = AUTH_SESSION_COOKIE + '=' + token;
      const me = (await server.app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } })).json();
      return { cookie, me };
    };
    const admin = await sign('admin', 41);
    const owner = await sign('owner', 42);
    const outsider = await sign('outsider', 43);
    expect(admin.me).toMatchObject({ platformAdmin: true, features: { killSwitch: true, employeeState: true } });
    expect(owner.me.platformAdmin).toBe(false);
    const post = (who: { cookie: string; me: { csrfToken: string } }, url: string, payload: Record<string, unknown>, key: string) => server.app.inject({
      method: 'POST', url: '/rd-api' + url, payload,
      headers: { cookie: who.cookie, origin, 'idempotency-key': key, 'x-csrf-token': who.me.csrfToken },
    });

    const { store } = server.cp;
    new DshCodingRuntime(config).bindModels(store);
    const routes = store.employeeModels!;
    const hire = async (name: string) => {
      const hired = await server.cp.createEmployee(CreateEmployeeV3Body.parse({ requestId: name, name,
        responsibility: '研发', skills: ['code'], projectIds: ['prj_demo'] }), name);
      return store.mustEmployee(hired.body.employee.id);
    };
    const employee = await hire('engineer');
    const peer = await hire('tester');
    const url = '/api/employees/' + employee.id + '/model';
    const get = (cookie: string) => server.app.inject({ url: '/rd-api' + url, headers: { cookie } });
    expect((await get(outsider.cookie)).statusCode).toBe(404);
    const initial = await get(owner.cookie);
    expect(initial.json()).toMatchObject({ editable: true, defaultModel: 'primary', models: ['primary','secondary'], choice: { model: null } });
    expect(initial.body).not.toMatch(/gateway|private-test-value/);
    const choice = { model: 'secondary', reasoning: 'high', maxTokens: 2048 };
    const update = { expectedVersion: employee.version, choice };
    expect((await post(outsider, url, update, 'no')).statusCode).toBe(404);
    expect((await post(owner, url, { ...update, choice: { ...choice, apiKey: 'x' } }, 'fields')).statusCode).toBe(400);
    expect((await post(owner, url, { ...update, choice: { ...choice, model: 'unlisted' } }, 'unlisted')).statusCode).toBeGreaterThanOrEqual(400);
    expect((await post(outsider, url + '/test', update, 'deny')).statusCode).toBe(404);
    expect(probes).toEqual([]);
    expect((await post(owner, url + '/test', update, 'check')).json()).toEqual({ ok: true, model: 'secondary' });
    expect(probes).toEqual(['secondary']);
    expect((await get(owner.cookie)).json()).toEqual(initial.json());
    routes.freeze('first', employee.id);
    const saved = await post(owner, url, update, 'save');
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ choice, version: employee.version + 1 });
    expect((await post(owner, url, update, 'save')).json()).toEqual(saved.json());
    expect((await post(owner, url, update, 'stale')).statusCode).toBe(409);
    expect(routes.route(employee.id, 'legacy').model).toBe('primary');
    expect(routes.route(employee.id, 'first').model).toBe('primary');
    expect(routes.route(peer.id).model).toBe('primary');
    routes.freeze('second', peer.id);
    routes.freeze('second', employee.id);
    const selected = routes.route(employee.id);
    expect(selected.model).toBe('secondary');
    expect(modelLimits(selected)).toEqual({ max_tokens: 2048, reasoning_effort: 'high' });
    expect(selected.priceMilliPer1kInput).toBeUndefined();
    const reset = await post(owner, url, { expectedVersion: employee.version + 1, choice: initial.json().choice }, 'reset');
    expect(reset.statusCode).toBe(200);
    expect(routes.route(employee.id).model).toBe('primary');
    expect(routes.route(employee.id, 'second').model).toBe('secondary');
    expect(routes.route(peer.id, 'second').model).toBe('primary');
    routes.freeze('delegated-child', employee.id, 'second');
    expect(routes.route(employee.id, 'delegated-child').model).toBe('secondary');
    expect(() => routes.freeze('unbound-child', employee.id, 'missing-parent')).toThrow();
    expect(() => routes.freeze('second', employee.id)).toThrow();
    const withdrawn = new EmployeeModels(store, { ...config, catalog: { models: [], reasoningModels: [] } });
    expect(() => withdrawn.freeze('withdrawn-child', employee.id, 'second')).toThrow();
    expect(() => withdrawn.route(employee.id, 'second')).toThrow();
    expect(JSON.stringify(db.all("SELECT value_json FROM settings WHERE key LIKE '%.model.v1.%'"))).not.toMatch(/gateway|private-test-value/);
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});

it('rejects endpoint, credential, excessive output and unsupported reasoning configuration', () => {
  for (const model of ['https://host.invalid','sk-test','x?y','a b','secret@url']) {
    expect(EmployeeModelUpdate.safeParse({ expectedVersion: 1, choice: { model, reasoning: 'default', maxTokens: 4096 } }).success).toBe(false);
  }
  expect(EmployeeModelUpdate.safeParse({ expectedVersion: 1, choice: { model: null, reasoning: 'default', maxTokens: 32769 } }).success).toBe(false);
  expect(() => modelConfigFromEnv({ STARMATE_MODEL_BASE_URL: 'https://gateway.invalid', STARMATE_MODEL_NAME: 'primary',
    STARMATE_REASONING_MODELS: '["unlisted"]' })).toThrow();
});
