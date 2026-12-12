import { describe, expect, it } from 'vitest';
import { openServer } from '../src/boot';
import { formatSse } from '../src/http';
import { hire, removeTestDir, tempServer, toPlan } from './helpers';

describe('HTTP API', () => {
  it('pages employee history deterministically across equal timestamps and preserves the legacy list', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp, '阿程');
      const other = await hire(opened.cp, '阿岚');
      const at = '2026-12-01T00:00:00.000Z';
      for (const [id, employeeId, state] of [
        ['t-a', employee.id, 'done'], ['t-b', employee.id, 'queued'], ['t-c', employee.id, 'stopped'], ['t-d', other.id, 'done'],
      ] as const) {
        opened.cp.store.database.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
          created_at,updated_at) VALUES (?,?,?,?,?,'prj_demo',?,?,?,'{}',?,?)`, id, `W-${id}`, id, id, employeeId, state, id, id, at, at);
      }

      const headers = { authorization: 'Bearer dev-session' };
      const legacy = await opened.app.inject({ url: '/api/sessions?view=recent', headers });
      expect(legacy.statusCode).toBe(200);
      expect(legacy.json().tasks.map((item: { id: string }) => item.id).sort()).toEqual(['t-a', 't-d']);
      expect(legacy.json()).not.toHaveProperty('nextBefore');

      const url = `/api/sessions?view=all&employeeId=${employee.id}&limit=2`;
      const first = await opened.app.inject({ url, headers });
      expect(first.statusCode).toBe(200);
      expect(first.json().tasks.map((item: { id: string }) => item.id)).toEqual(['t-c', 't-b']);
      const second = await opened.app.inject({ url: `${url}&before=${encodeURIComponent(first.json().nextBefore)}`, headers });
      expect(second.statusCode).toBe(200);
      expect(second.json().tasks.map((item: { id: string }) => item.id)).toEqual(['t-a']);
      expect(second.json().nextBefore).toBeNull();

      for (const invalid of ['/api/sessions?view=all&limit=101', '/api/sessions?view=all&before=invalid', '/api/metrics?days=0']) {
        expect((await opened.app.inject({ url: invalid, headers })).statusCode).toBe(400);
      }
      expect((await opened.app.inject({ url: '/api/metrics' })).statusCode).toBe(401);
      expect((await opened.app.inject({ url: '/api/metrics', headers })).json()).toMatchObject({ windowDays: 7, acceptedCount: 0 });
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('走通派活、澄清、确认、待验收，并支持 SSE 续传', async () => {
    const opened = tempServer();
    try {
      const missing = await opened.app.inject({ method: 'GET', url: '/api/projects' });
      expect(missing.statusCode).toBe(401);

      const employee = await opened.app.inject({
        method: 'POST',
        url: '/api/employees',
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'http_emp', 'content-type': 'application/json' },
        payload: {
          requestId: 'http_emp',
          name: '阿程',
          templateId: 'backend-engineer',
          scopeText: '后端',
          projectId: 'prj_demo',
          environmentId: 'env_local',
        },
      });
      expect(employee.statusCode).toBe(201);
      const employeeId = employee.json().employee.id as string;

      const created = await opened.app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'http_task', 'content-type': 'application/json' },
        payload: { goal: '修复导出', employeeId, projectId: 'prj_demo', requestId: 'http_task' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.headers['x-starmate-api']).toBe('1');
      const body = created.json();
      const answered = await opened.app.inject({
        method: 'POST',
        url: `/api/tasks/${body.task.id}/answers`,
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'http_ans', 'content-type': 'application/json' },
        payload: { expectedVersion: body.task.version, answers: [{ questionId: 'q_delivery', optionId: 'merge_request' }] },
      });
      expect(answered.statusCode).toBe(200);
      expect(answered.json().task.runId).toBe(body.task.runId);
      const started = await opened.app.inject({
        method: 'POST',
        url: `/api/tasks/${body.task.id}/start`,
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'http_start', 'content-type': 'application/json' },
        payload: { expectedVersion: answered.json().task.version, planVersionId: answered.json().plan.id },
      });
      expect(started.statusCode).toBe(200);
      expect(started.json().task.state).toBe('review');
      expect(started.json().task.runId).toBe(body.task.runId);

      const inbox = await opened.app.inject({
        method: 'GET',
        url: '/api/tasks?view=inbox',
        headers: { authorization: 'Bearer dev-session' },
      });
      const recent = await opened.app.inject({
        method: 'GET',
        url: '/api/tasks?view=recent',
        headers: { authorization: 'Bearer dev-session' },
      });
      expect(inbox.json().tasks.map((task: { id: string }) => task.id)).toContain(body.task.id);
      expect(recent.json().tasks.map((task: { id: string }) => task.id)).not.toContain(body.task.id);

      const firstEvent = started.json().timeline[0].eventId as number;
      const stream = await opened.app.inject({
        method: 'GET',
        url: `/api/tasks/${body.task.id}/stream?replay=1`,
        headers: { authorization: 'Bearer dev-session', 'last-event-id': String(firstEvent) },
      });
      expect(stream.statusCode).toBe(200);
      expect(stream.body).not.toContain(`id: ${firstEvent}\n`);
      expect(stream.body).toContain('event: plan.confirmed');
      expect(stream.headers['content-type']).toContain('text/event-stream');

      const overviewStream = await opened.app.inject({
        method: 'GET', url: '/api/sessions/stream?replay=1', headers: { authorization: 'Bearer dev-session' },
      });
      expect(overviewStream.statusCode).toBe(200);
      expect(overviewStream.headers['content-type']).toContain('text/event-stream');
      expect(overviewStream.body).toMatch(/^id: \d+\nevent: sessions\.updated\ndata: \{\}\n\n$/);
      expect((await opened.app.inject({ method: 'GET', url: '/api/sessions/stream?replay=1' })).statusCode).toBe(401);

      const token = await opened.app.inject({
        method: 'POST',
        url: '/api/settings/connections/gitlab',
        headers: { authorization: 'Bearer dev-session', 'content-type': 'application/json' },
        payload: { token: 'should-not-accept' },
      });
      expect(token.statusCode).toBe(400);
      const connections = await opened.app.inject({
        method: 'GET',
        url: '/api/settings/connections',
        headers: { authorization: 'Bearer dev-session' },
      });
      expect(connections.json().gitlab.tokenPresent).toBe(false);
      expect(JSON.stringify(connections.json())).not.toContain('should-not-accept');
    } finally {
      await opened.release();
    }
  });

  it('streams a coalesced, content-free overview signal for changes in multiple sessions', async () => {
    const opened = tempServer();
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const employee = await hire(opened.cp);
      const backend = await opened.app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${backend}/api/sessions/stream`, {
        headers: { authorization: 'Bearer dev-session' }, signal: controller.signal,
      });
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      const frame = async () => {
        let text = '';
        while (!text.includes('\n\n')) {
          const item = await reader!.read();
          if (item.done) throw new Error('overview stream closed');
          text += new TextDecoder().decode(item.value);
        }
        expect(text).toMatch(/event: sessions\.updated\ndata: \{\}\n\n/);
        return { text, id: Number(/id: (\d+)/.exec(text)?.[1]) };
      };
      const initial = await frame();
      await opened.cp.createSession({ goal: '第一个合成会话', employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto', requestId: 'overview-1' }, 'overview-1');
      const first = await frame();
      await opened.cp.createSession({ goal: '第二个合成会话', employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto', requestId: 'overview-2' }, 'overview-2');
      const second = await frame();
      expect(first.id).toBeGreaterThan(initial.id);
      expect(second.id).toBeGreaterThan(first.id);
      expect(first.text + second.text).not.toContain('合成会话');
    } finally {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
      await opened.release();
      removeTestDir(opened.dir);
    }
  }, 30000);

  it('ends live session streams on shutdown so a replacement can lock the same database', async () => {
    const opened = tempServer();
    const controller = new AbortController();
    let shutdown: Promise<void> | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    try {
      const backend = await opened.app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(backend + '/api/sessions/stream', {
        headers: { authorization: 'Bearer dev-session' }, signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      fallback = setTimeout(() => controller.abort(), 3000);
      shutdown = opened.release();
      await shutdown;
      expect(controller.signal.aborted).toBe(false);
      expect((await reader.read()).done).toBe(true);
      const next = openServer(opened.dir);
      try { await next.ready; expect(next.cp.store.mustProject('prj_demo').id).toBe('prj_demo'); }
      finally { await next.release(); }
    } finally {
      clearTimeout(fallback);
      controller.abort();
      await (shutdown ?? opened.release());
      removeTestDir(opened.dir);
    }
  });

  it('SSE 格式带 id，便于 Last-Event-ID', () => {
    const text = formatSse([{ id: 12, type: 'verify.finished', payload: { taskId: 'tsk_01', simulated: false } }]);
    expect(text).toContain('id: 12\n');
    expect(text).toContain('event: verify.finished\n');
  });

  it('岗位模板接口返回全部已登记模板，并接受全栈模板、拒绝未知模板', async () => {
    const opened = tempServer();
    try {
      const templates = await opened.app.inject({
        method: 'GET', url: '/api/templates', headers: { authorization: 'Bearer dev-session' },
      });
      expect(templates.statusCode).toBe(200);
      const list = templates.json().templates as Array<{ id: string; name: string; version: string }>;
      expect(list.map((item) => item.id).sort()).toEqual(['architect', 'backend-engineer', 'fullstack-engineer', 'review-engineer']);
      expect(list.find((item) => item.id === 'fullstack-engineer')).toMatchObject({ name: '全栈研发', version: '2.1.0' });

      const created = await opened.app.inject({
        method: 'POST', url: '/api/employees',
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'api_fullstack', 'content-type': 'application/json' },
        payload: { requestId: 'api_fullstack', name: '全栈同事', templateId: 'fullstack-engineer', projectIds: ['prj_demo'], environmentId: 'env_local' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().employee).toMatchObject({ templateId: 'fullstack-engineer', state: 'ready' });
      expect(created.json().employee.configuration.manifest).toMatchObject({ templateId: 'fullstack-engineer', templateVersion: '2.1.0' });

      const unknown = await opened.app.inject({
        method: 'POST', url: '/api/employees',
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'api_unknown_template', 'content-type': 'application/json' },
        payload: { requestId: 'api_unknown_template', name: '未知岗位', templateId: 'not-registered', projectIds: ['prj_demo'], environmentId: 'env_local' },
      });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().error).toMatchObject({ message: '岗位模板不存在' });
      expect(opened.cp.store.listEmployees()).toHaveLength(1);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});

describe('列表去重辅助', () => {
  it('待验收不进最近交付', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '列表里的任务');
      await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'list_start');
      const inbox = opened.cp.listTasks('inbox').tasks.map((task) => task.id);
      const recent = opened.cp.listTasks('recent').tasks.map((task) => task.id);
      expect(inbox.filter((id) => id === planned.taskId)).toHaveLength(1);
      expect(recent).not.toContain(planned.taskId);
      expect(opened.cp.pending().count).toBeGreaterThan(0);
    } finally {
      await opened.release();
    }
  });
});
