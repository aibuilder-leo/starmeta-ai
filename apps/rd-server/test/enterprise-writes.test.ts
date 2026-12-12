import type * as FastifyModule from 'fastify';
import { it, expect, vi } from 'vitest';
import { allowedEnterpriseWrite } from '../src/p1/http';
import { openPair } from './p1-pair';
import { removeTestDir } from './helpers';

const routes = vi.hoisted(() => new Set<string>());
vi.mock('fastify', async importOriginal => {
  const actual = await importOriginal<typeof FastifyModule>();
  return { ...actual, default(options: FastifyModule.FastifyServerOptions) {
    const app = actual.default(options);
    app.addHook('onRoute', route => {
      if (!route.url.startsWith('/api/')) return;
      for (const method of [route.method].flat()) if (['POST','PUT','DELETE','PATCH'].includes(method))
        routes.add(method + ' ' + route.url);
    });
    return app;
  } };
});

it('enumerates every enterprise API write and confirms that unlisted handlers never receive authenticated requests', async () => {
  const { dir, server, signIn } = openPair();
  try {
    await server.ready;
    const operator = await signIn('alice');
    expect(routes.size).toBeGreaterThan(50);
    for (const path of ['/api/groups','/api/meetings','/api/speech/transcribe','/api/chats/:id/task-card','/api/chats/:id/review',
      '/api/sessions/:id/design-handoff/retry','/api/employees/:id/evaluations']) {
      expect(routes.has('POST ' + path),path).toBe(true);
      expect(allowedEnterpriseWrite('POST',path),path).toBe(true);
    }
    expect(allowedEnterpriseWrite('POST','/api/sessions/:id/derive')).toBe(false);
    for (const entry of routes) {
      const [method,path] = entry.split(' ') as ['POST'|'DELETE'|'PATCH'|'PUT',string];
      if (allowedEnterpriseWrite(method,path)) continue;
      const result=await operator.write(method,path.slice(4).replace(/:[^/]+/g,'absent'),{},'unlisted');
      expect(result.statusCode, entry).toBe(404);
    }
  } finally { await server.release(); removeTestDir(dir); }
});
