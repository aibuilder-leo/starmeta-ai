import { describe, expect, it } from 'vitest';
import { makeKnowledgeHit, type KnowledgeBinding, type KnowledgeHit } from '@starmeta-ai/contracts/rd';
import { NullKnowledgeClient, type KnowledgeSearchClient, type KnowledgeSearchRequest, type KnowledgeSearchResult } from '../src/knowledge/agentkit';
import { knowledgeBindingAllowsSnapshot, knowledgeQuery, retrieveKnowledge } from '../src/knowledge/service';
import type { AttemptContext } from '../src/runtime';
import { hire, removeTestDir, tempServer } from './helpers';
import { MeetingNotes } from '../src/chat/meeting-notes';
import { ReadOnlyRounds } from '../src/chat/discussion';
import { searchMeetingKnowledge } from '../src/knowledge/meetings';

const binding = (enabled: boolean): KnowledgeBinding => ({
  provider: 'agentkit', knowledgeBaseId: 'kb_release', enabled, externalContentAcknowledged: true,
});
const hit = (text = '发布说明必须包含固定基线和未验证项。'): KnowledgeHit => makeKnowledgeHit({
  knowledgeBaseId: 'kb_release', documentId: 'release-doc', chunkId: 'release-chunk-1',
  title: '发布规范', sourceUri: 'https://docs.example.invalid/release', locator: '§3', text,
});

class StubKnowledgeClient implements KnowledgeSearchClient {
  readonly id = 'agentkit-http' as const;
  readonly configured = true;
  calls: KnowledgeSearchRequest[] = [];
  result: KnowledgeSearchResult = { ok: true, hits: [hit()] };
  async search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult> {
    this.calls.push(request);
    return this.result;
  }
}

describe('knowledge retrieval decisions', () => {
  const now = '2026-11-12T00:00:00.000Z';
  it('honestly distinguishes unconfigured, disabled, missing transport and failures', async () => {
    const unconfigured = await retrieveKnowledge({ binding: null, client: new StubKnowledgeClient(), query: '', createdAt: now });
    expect(unconfigured).toMatchObject({ status: 'not_configured', provider: null, hits: [] });
    const disabled = new StubKnowledgeClient();
    expect(await retrieveKnowledge({ binding: binding(false), client: disabled, query: '', createdAt: now }))
      .toMatchObject({ status: 'disabled', knowledgeBaseId: 'kb_release', hits: [] });
    expect(disabled.calls).toHaveLength(0);
    expect(await retrieveKnowledge({ binding: binding(true), client: new NullKnowledgeClient(), query: 'q', createdAt: now }))
      .toMatchObject({ status: 'unavailable', reason: 'not_configured', hits: [] });
    const failure = new StubKnowledgeClient(); failure.result = { ok: false, reason: 'timeout' };
    expect(await retrieveKnowledge({ binding: binding(true), client: failure, query: 'q', createdAt: now }))
      .toMatchObject({ status: 'unavailable', reason: 'timeout', hits: [] });
    const wrongBase = new StubKnowledgeClient();
    wrongBase.result = { ok: true, hits: [{ ...hit(), knowledgeBaseId: 'kb_other' }] };
    expect(await retrieveKnowledge({ binding: binding(true), client: wrongBase, query: 'q', createdAt: now }))
      .toMatchObject({ status: 'unavailable', reason: 'invalid_response' });
  });

  it('reuses child snapshots and builds a bounded server query without repository paths', async () => {
    const client = new StubKnowledgeClient();
    const query = knowledgeQuery('修复导出', 'coding', '演示项目');
    expect(query).toContain('项目：演示项目');
    expect(query).toContain('任务类型：编码');
    const first = await retrieveKnowledge({ binding: binding(true), client, query, createdAt: now });
    expect(first).toMatchObject({ status: 'ready', queryHash: expect.stringMatching(/^sha256:/), hits: [hit()] });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({ knowledgeBaseId: 'kb_release', topK: 6 });
    expect(await retrieveKnowledge({ binding: binding(true), client, query: 'should-not-run', createdAt: now, existing: first }))
      .toEqual(first);
    expect(client.calls).toHaveLength(1);
  });
});

describe('session knowledge lifecycle', () => {
  it('gives child sessions the root knowledge snapshot without another external query', async () => {
    const client = new StubKnowledgeClient();
    const opened = tempServer({ knowledgeClient: client });
    try {
      const employee = await hire(opened.cp, '并行知识员工');
      await opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: 1, knowledgeBaseId: 'kb_release', enabled: true, acknowledgeExternalContent: true,
      }, 'knowledge-bind-children');
      const created = await opened.cp.createSession({ requestId: 'knowledge-children', goal: '【并行】复用一个知识快照',
        employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto' }, 'knowledge-children-key');
      const parent = opened.cp.getSession(created.body.task.id);
      const children = parent.session.children ?? [];
      expect(children.length).toBeGreaterThan(0);
      const parentSnapshot = opened.cp.store.knowledgeSnapshots.forTask(created.body.task.id)!.snapshot;
      for (const child of children) {
        const childView = opened.cp.getSession(child.id);
        expect(childView.session.knowledge).toMatchObject({ status: 'ready', hits: [hit()],
          snapshotHash: parentSnapshot.snapshotHash });
        expect(opened.cp.store.knowledgeSnapshots.forTask(child.id)?.snapshot.snapshotHash).toBe(parentSnapshot.snapshotHash);
      }
      expect(client.calls).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  }, 60_000);

  it('retrieves only consented project summaries for a new task without any external binding', async () => {
    const client = new StubKnowledgeClient();
    const opened = tempServer({ knowledgeClient: client });
    const { store } = opened.cp;
    const attempts: AttemptContext[] = [];
    // Stop at the runtime boundary. Building and publishing a change are unrelated to retrieval.
    opened.runtime.run = async ctx => { attempts.push(ctx); return { type: 'deferred' }; };
    const rounds = new ReadOnlyRounds(store, { run: async ({ emit }) => {
      emit(JSON.stringify({ discussion: [], decisions: ['文件导出使用 CSV 格式'], todos: [], candidates: [], details: [] }));
    } }, false, () => undefined);
    try {
      const employee = await hire(opened.cp, '验收员工');
      const notes = new MeetingNotes(store, rounds);
      const input = { projectId: 'prj_demo', userId: 'local', title: '格式评审', text: '原文标记。文件导出使用 CSV 格式',
        source: 'wps_meeting' as const, requestId: 'meeting-one', at: new Date('2026-12-22T17:00:00Z') };
      await notes.create({ ...input, requestId: 'older-offer' }, () => true);
      await notes.create({ ...input, source: 'manual', requestId: 'pasted', includeInKnowledge: true }, () => true);
      expect(searchMeetingKnowledge(store.database, input.projectId, 'CSV', input.userId)).toEqual([]);
      const { note } = await notes.create({ ...input, includeInKnowledge: true }, () => true);
      expect(searchMeetingKnowledge(store.database, input.projectId, '原文标记', input.userId)).toEqual([]);
      const created = await opened.cp.createSession({ requestId: 'task-with-meeting', goal: '实现文件导出和 csv 测试',
        employeeId: employee.id, projectId: input.projectId, runnerPref: 'auto' }, 'task-with-meeting');
      const snapshot = store.knowledgeSnapshots.forTask(created.body.task.id)!.snapshot;
      expect(snapshot.meetings).toBeUndefined();
      expect(searchMeetingKnowledge(store.database, input.projectId, 'CSV', 'unrelated')).toEqual([]);
      expect(searchMeetingKnowledge(store.database, input.projectId, 'CSV', input.userId)).toMatchObject([{ title: input.title, documentId: note.id, locator: '2026-12-23 · 决定 1',
        text: '文件导出使用 CSV 格式', sourceUri: expect.stringContaining('noteId=' + note.id) }]);
      expect(attempts.length).toBeGreaterThan(0);
      expect(attempts.every(attempt => !attempt.snapshot.knowledge?.some(hit => hit.documentId === note.id))).toBe(true);
      expect(client.calls).toHaveLength(0);
      await notes.create({ ...input, requestId: 'newer', includeInKnowledge: true }, () => true);
      expect(store.knowledgeSnapshots.forTask(created.body.task.id)?.snapshot).toEqual(snapshot);
    } finally { await rounds.close(); await opened.release(); removeTestDir(opened.dir); }
  }, 60_000);

  it('freezes one ready snapshot at session creation and never queries again for a retry', async () => {
    const client = new StubKnowledgeClient();
    const opened = tempServer({ knowledgeClient: client });
    const attempts: AttemptContext[] = [];
    const original = opened.runtime.run.bind(opened.runtime);
    opened.runtime.run = async (ctx) => { attempts.push(ctx); return original(ctx); };
    try {
      const employee = await hire(opened.cp, '知识员工');
      await opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: 1, knowledgeBaseId: 'kb_release', enabled: true, acknowledgeExternalContent: true,
      }, 'knowledge-bind-session');
      const created = await opened.cp.createSession({ requestId: 'knowledge-session', goal: '实现知识快照说明',
        employeeId: employee.id, projectId: 'prj_demo', runnerPref: 'auto' }, 'knowledge-session-key');
      const id = created.body.task.id;
      const view = opened.cp.getSession(id);
      // The test platform may not support the repository preparation used by a full run; the
      // knowledge snapshot must still be frozen before execution and remain honest either way.
      expect(['review', 'failed']).toContain(view.task.state);
      expect(view.session.knowledge).toMatchObject({ status: 'ready', provider: 'agentkit',
        knowledgeBaseId: 'kb_release', hits: [hit()] });
      expect(view.session.knowledge).not.toHaveProperty('query');
      const stored = opened.cp.store.knowledgeSnapshots.forTask(id);
      expect(stored?.snapshot.query).toContain('实现知识快照');
      expect(attempts.length).toBeGreaterThan(0);
      expect(attempts.every((attempt) => JSON.stringify(attempt.snapshot.knowledge) === JSON.stringify([hit()]))).toBe(true);
      expect(client.calls).toHaveLength(1);

      if (view.task.state === 'failed') {
        await opened.cp.retry(id, { expectedVersion: view.task.version }, 'knowledge-retry');
        const retried = opened.cp.getSession(id);
        expect(retried.session.knowledge?.snapshotId).toBe(view.session.knowledge?.snapshotId);
        expect(client.calls).toHaveLength(1);
      }

      const projectVersion = opened.cp.listProjects().projects[0]!.version;
      const removed = await opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: projectVersion, knowledgeBaseId: null, enabled: false,
      }, 'knowledge-unbind-session');
      expect(removed.body.project?.knowledge).toBeNull();
      expect(knowledgeBindingAllowsSnapshot(stored!.snapshot, null)).toBe(false);
      expect(knowledgeBindingAllowsSnapshot(stored!.snapshot, { ...binding(true), knowledgeBaseId: 'kb_other' })).toBe(false);
      expect(knowledgeBindingAllowsSnapshot(stored!.snapshot, binding(true))).toBe(true);
      expect(client.calls).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  }, 60_000);
});
