import { afterEach, expect, it, vi } from 'vitest';
import { errorSummary, log, redact } from '../src/log';
import { Scheduler } from '../src/scheduler';
import { removeTestDir, tempServer } from './helpers';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('redacts credentials before any error text reaches the log', () => {
  expect(redact('call failed: Authorization Bearer abcdefghijklmnop')).toBe('call failed: Authorization Bearer [redacted]');
  expect(redact('GET https://user:secret@git.example.test/repo.git?token=abc123')).toBe('GET https://[redacted]@git.example.test/repo.git?token=[redacted]');
  expect(redact('key ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('key [redacted]');
  expect(errorSummary(Object.assign(new Error('boom'), { code: 'not_ready' }))).toEqual({ name: 'Error', code: 'not_ready', message: 'boom' });
});

it('writes one JSON line per event at or above the configured level', () => {
  vi.stubEnv('STARMATE_LOG_LEVEL', 'warn');
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  log.info('ignored');
  log.error('scheduler_tick_failed', { failures: [errorSummary(new Error('x'))] });
  expect(out).not.toHaveBeenCalled();
  const line = JSON.parse(String(err.mock.calls[0]?.[0]));
  expect(line).toMatchObject({ level: 'error', service: 'starmate-server', event: 'scheduler_tick_failed', failures: [{ name: 'Error', message: 'x' }] });
});

it('reports every failed scheduler task and exposes readiness separately from liveness', async () => {
  vi.stubEnv('STARMATE_LOG_LEVEL', 'error');
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const server = tempServer();
  try {
    await server.ready;
    const scheduler = new Scheduler(server.cp);
    vi.spyOn(server.cp, 'reconcileExecutions').mockRejectedValue(new Error('first failure'));
    vi.spyOn(server.cp, 'reconcileSandboxes').mockRejectedValue(new Error('second failure'));
    await expect(scheduler.tick(new Date())).rejects.toThrow('first failure');
    const line = JSON.parse(String(err.mock.calls.at(-1)?.[0]));
    expect(line.failures.map((failure: { message: string }) => failure.message)).toEqual(['first failure', 'second failure']);
    expect(scheduler.health()).toMatchObject({ consecutiveFailures: 1 });

    const live = await server.app.inject({ url: '/healthz' });
    expect(live.statusCode).toBe(200);
    const ready = await server.app.inject({ url: '/readyz' });
    expect(ready.statusCode, ready.body).toBe(200);
    expect(ready.json()).toMatchObject({ ok: true, checks: { database: { ok: true }, startup: { ok: true } } });
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});

it('reports not ready when the scheduler has not succeeded recently even without new failures', async () => {
  const server = tempServer({ backgroundTasks: true });
  try {
    await server.ready;
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    vi.spyOn(server.scheduler, 'health').mockReturnValue({ running: true, lastTickAt: stale, lastSuccessAt: stale, consecutiveFailures: 0 });
    const ready = await server.app.inject({ url: '/readyz' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json().checks.scheduler.ok).toBe(false);
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});
