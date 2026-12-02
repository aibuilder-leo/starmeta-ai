import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  knowledgeQueryHash, makeKnowledgeHit, makeKnowledgeSnapshot,
} from '@starmeta-ai/contracts/rd';
import { Db, openDatabase } from '../src/db';
import { migrateRdConfiguration, migrateV2Sessions, migrateV3Triggers, migrateV4Runners, migrateV5Knowledge, migrateV6KnowledgeSnapshots } from '../src/migrations';
import { SCHEMA } from '../src/schema';
import { KnowledgeSnapshotStore } from '../src/knowledge-snapshot-store';
import { tempServer } from './helpers';

function snapshot() {
  const query = '发布说明需要包含哪些证据？';
  return makeKnowledgeSnapshot({
    status: 'ready', provider: 'agentkit', knowledgeBaseId: 'kb_release', query, queryHash: knowledgeQueryHash(query),
    hits: [makeKnowledgeHit({ knowledgeBaseId: 'kb_release', documentId: 'doc-1', chunkId: 'chunk-1',
      title: '发布规范', sourceUri: 'https://docs.example.invalid/release', locator: '§3',
      text: '发布说明必须包含固定基线、候选 SHA 和未验证项。', score: 0.88 })],
    createdAt: '2026-11-12T00:00:00.000Z',
  });
}

describe('v7 knowledge snapshot migration', () => {
  it('backs up populated v6 data and applies the migration once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'knowledge-snapshot-migration-'));
    const path = join(dir, 'starmate.sqlite');
    const db = new Db(new DatabaseSync(path));
    try {
      db.exec(SCHEMA); migrateRdConfiguration(db); migrateV2Sessions(db); migrateV3Triggers(db); migrateV4Runners(db); migrateV5Knowledge(db);
      db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp','name','t','ready','p',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
      migrateV6KnowledgeSnapshots(db); migrateV6KnowledgeSnapshots(db);
      expect(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_snapshots'")?.name).toBe('knowledge_snapshots');
      expect(db.all('SELECT version FROM schema_migrations').map((row) => (row as { version: number }).version)).toContain(7);
      expect(readdirSync(join(dir, 'backups')).filter((item) => item.startsWith('pre-v7-'))).toHaveLength(1);
    } finally {
      db.raw.close(); rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('immutable knowledge snapshots', () => {
  it('stores one frozen snapshot per task and rejects overwrite or tampering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'knowledge-snapshot-store-'));
    try {
      const db = openDatabase(join(dir, 'starmate.sqlite'));
      const store = new KnowledgeSnapshotStore(db);
      const value = snapshot();
      const stored = store.insert('task_1', 'project_1', value);
      expect(stored.snapshot.snapshotHash).toBe(value.snapshotHash);
      expect(store.forTask('task_1')).toMatchObject({ taskId: 'task_1', projectId: 'project_1', snapshot: value });
      expect(() => store.insert('task_1', 'project_1', value)).toThrow(/已冻结/);
      db.run("UPDATE knowledge_snapshots SET snapshot_json = '{}' WHERE task_id = 'task_1'");
      expect(() => store.forTask('task_1')).toThrow();
      db.raw.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('only exposes bindings after explicit acknowledgement and keeps them versioned', async () => {
    const opened = tempServer();
    try {
      expect(opened.cp.listProjects().projects[0]).toMatchObject({ knowledge: null });
      await expect(opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: 1, knowledgeBaseId: 'kb_release', enabled: true, acknowledgeExternalContent: true,
      }, 'knowledge-bind')).resolves.toMatchObject({ status: 200, body: { project: { knowledge: {
        provider: 'agentkit', knowledgeBaseId: 'kb_release', enabled: true, externalContentAcknowledged: true,
      } } } });
      const version = opened.cp.listProjects().projects[0]!.version;
      await expect(opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: version, knowledgeBaseId: 'kb_other', enabled: true,
      }, 'knowledge-rebind-no-ack')).rejects.toMatchObject({ code: 'unauthorized_action' });
      await expect(opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: version, knowledgeBaseId: 'kb_other', enabled: true, acknowledgeExternalContent: true,
      }, 'knowledge-rebind')).resolves.toMatchObject({ status: 200 });
      const reboundVersion = opened.cp.listProjects().projects[0]!.version;
      await expect(opened.cp.updateProjectKnowledge('prj_demo', {
        expectedVersion: reboundVersion, knowledgeBaseId: null, enabled: false,
      }, 'knowledge-unbind')).resolves.toMatchObject({ status: 200, body: { project: { knowledge: null } } });
    } finally {
      await opened.release(); rmSync(opened.dir, { recursive: true, force: true });
    }
  });

  it('persists the binding through the versioned HTTP API', async () => {
    const opened = tempServer();
    try {
      const response = await opened.app.inject({ method: 'POST', url: '/api/projects/prj_demo/knowledge',
        headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'knowledge-http-binding' },
        payload: { expectedVersion: 1, knowledgeBaseId: 'kb.support', enabled: true, acknowledgeExternalContent: true } });
      expect(response.statusCode).toBe(200);
      expect(response.json().project.knowledge).toEqual({ provider: 'agentkit', knowledgeBaseId: 'kb.support',
        enabled: true, externalContentAcknowledged: true });
      expect(response.body).not.toContain('credential');
    } finally {
      await opened.release(); rmSync(opened.dir, { recursive: true, force: true });
    }
  });
});
