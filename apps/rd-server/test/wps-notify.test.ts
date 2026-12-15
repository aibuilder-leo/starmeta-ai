import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth';
import { AutomationStore } from '../src/automation-store';
import { openDatabase, type Db } from '../src/db';
import { OutboxCancelledError, OutboxRetryableError, OutboxUnknownError, OutboxWorker } from '../src/outbox';
import { migrateProjectAccess } from '../src/p1/project-access';
import { WpsNotifications } from '../src/p1/wps-notify';

const databases: Db[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.raw.isOpen) db.raw.close();
});

const at = '2026-10-21T00:00:00.000Z';
const issuer = 'https://identity.invalid';
const caller = (subjectId: string): CallerContext => ({ subjectId, issuer, kind: 'user', traceId: 'trace' });
type Notify = ConstructorParameters<typeof WpsNotifications>[3];

function setup(override?: Notify, path = ':memory:') {
  const db = openDatabase(path);
  databases.push(db);
  db.tx(() => { migrateAuth(db); migrateProjectAccess(db); });
  for (const project of ['pilot', 'elsewhere']) {
    db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
      VALUES (?,?,'local://fixture','main','/fixture','[]','[]')`, project, project);
  }
  for (const [id, role] of [['alice', 'owner'], ['bob', 'approver'], ['charlie', 'owner']] as const) {
    db.run('INSERT INTO auth_users VALUES (?,?,?,?)', id, issuer, id, id);
    for (const project of ['pilot', 'elsewhere']) db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES(?,?,?)', project, id, role);
  }
  function add(id: string, state = 'running', project = 'pilot', parent: string | null = null) {
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at,responsible_user_id,created_by_user_id,initiator_user_id,parent_task_id)
      VALUES(?,?,'private title','private goal','employee',?,?,?,'trace','{}',?,?,'alice','alice','alice',?)`,
    id, 'T-' + id, project, state, id, at, at, parent);
  }
  function update(id: string, state: string, reason: string | null = null) {
    db.run('UPDATE tasks SET state=?,wait_reason=?,updated_at=? WHERE id=?', state, reason, at, id);
  }
  add('1');
  add('2', 'review');
  add('3', 'done');
  const users = [caller('alice'), caller('bob')];
  const messages: { user: string; summary: string; path: string }[] = [];
  const send: Notify = override ?? (async (user, card, stillAllowed) => {
    if (!stillAllowed()) throw new OutboxCancelledError();
    messages.push({ user: user.subjectId, ...card });
    return { messageId: 'm-' + messages.length };
  });
  const watch = () => new WpsNotifications(db, 'pilot', () => users, send);
  const channel = watch();
  const store = new AutomationStore(db, () => at);
  const worker = new OutboxWorker(store, [channel]);
  const rows = () => db.all<{ state: string; last_error: string | null }>('SELECT * FROM outbox ORDER BY rowid');
  return { db, channel, watch, add, update, users, messages, worker, rows };
}

describe('WPS pilot notifications', () => {
  it('ignores existing work, unrelated changes, other projects, rolled back state and automatic child completion', async () => {
    const { db, add, update, channel, rows, worker } = setup();
    db.run("UPDATE tasks SET title='edited',updated_at=? WHERE id='2'", new Date().toISOString());
    add('4', 'failed', 'elsewhere');
    add('5', 'done', 'pilot', '1');
    expect(() => db.tx(() => { update('1', 'review'); throw new Error('rollback'); })).toThrow('rollback');
    channel.poll();
    await worker.tick(new Date());
    expect(rows()).toEqual([]);
  });

  it('sends a gate only to another trial approver, even with another owner in the project', async () => {
    const { db, update, channel, worker, messages, rows } = setup();
    db.run(`INSERT INTO gates(id,session_id,rule_id,epoch,plan_hash,action_digest,action_json,summary_json,state,created_at,initiator_user_id)
      VALUES('g','1','rule',1,'p','d','{}','{}','pending',?,'alice')`, at);
    update('1', 'waiting', 'gate');
    channel.poll();
    channel.poll();
    await worker.tick(new Date());
    await worker.tick(new Date());
    expect(messages).toEqual([{ user: 'bob', summary: 'T-1 有操作待你审批', path: '/#/v3/w/T-1' }]);
    expect(rows()).toMatchObject([{ state: 'sent', external_ref: 'm-1' }]);
    expect(JSON.stringify(rows())).not.toContain('private');
  });

  it('queues current actionable work once and sends a terminal result only to the assignee', async () => {
    const { update, watch, worker, messages, channel, db } = setup();
    update('1', 'review');
    watch().poll();
    await worker.tick(new Date());
    expect(messages.map((m) => m.user)).toEqual(['alice', 'bob']);
    update('1', 'done');
    channel.poll();
    update('1', 'done');
    db.run("UPDATE tasks SET updated_at=? WHERE id='1'", new Date().toISOString());
    channel.poll();
    await worker.tick(new Date());
    expect(messages.slice(2)).toEqual([{ user: 'alice', summary: 'T-1 已完成', path: '/#/v3/w/T-1' }]);
  });

  it('recovers a committed transition across restart and never captures work while disabled', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'starmate-notify-'));
    const path = join(directory, 'tasks.sqlite');
    try {
      const { db, update, users } = setup(undefined, path);
      update('1', 'partial');
      db.raw.close();
      const next = openDatabase(path);
      try {
        next.run("UPDATE tasks SET state='cancelled' WHERE id='2'");
        const sent: string[] = [];
        const channel = new WpsNotifications(next, 'pilot', () => users, async (_, card) => {
          sent.push(card.summary);
          return { messageId: 'message' };
        });
        channel.poll();
        await new OutboxWorker(new AutomationStore(next, () => at), [channel]).tick(new Date());
        expect(sent).toEqual(['T-1 已部分验收']);
      } finally { next.raw.close(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('invalidates superseded waits even when their timestamps and kinds match', async () => {
    const { update, channel, worker, rows, messages } = setup();
    update('1', 'waiting', 'question');
    channel.poll();
    update('1', 'running');
    update('1', 'waiting', 'question');
    channel.poll();
    await worker.tick(new Date());
    expect(rows()).toMatchObject([{ state: 'failed_final' }, { state: 'sent' }]);
    expect(messages.map((entry) => entry.user)).toEqual(['alice']);
  });

  it('fails closed for invalid persisted notices and account provider changes', async () => {
    const { update, channel, worker, db, users, rows, messages } = setup();
    update('1', 'review');
    channel.poll();
    db.run("UPDATE outbox SET payload_json='invalid' WHERE json_extract(target_json,'$.userId')='alice'");
    users[1] = { ...caller('bob'), issuer: 'https://another.invalid' };
    await worker.tick(new Date());
    expect(rows()).toMatchObject([{ state: 'failed_final' }, { state: 'failed_final' }]);
    expect(messages).toEqual([]);
  });

  it('cancels stale work, dropped trial accounts and revoked project membership before delivery', async () => {
    const { update, channel, worker, users, messages, rows, db } = setup();
    update('1', 'waiting', 'question');
    channel.poll();
    update('1', 'running');
    await worker.tick(new Date());
    update('1', 'review');
    channel.poll();
    users.pop();
    db.run("DELETE FROM p1_project_members WHERE project_id='pilot' AND user_id='alice'");
    await worker.tick(new Date());
    expect(messages).toEqual([]);
    expect(rows()).toHaveLength(3);
    expect(rows().every((row) => row.state === 'failed_final' && row.last_error === 'no_longer_applicable')).toBe(true);
  });

  it('rechecks the right to act after an asynchronous identity lookup', async () => {
    const { db, update, channel, worker, rows } = setup(async (_, _card, stillAllowed) => {
      db.run("UPDATE p1_project_members SET role='viewer' WHERE user_id='alice'");
      if (!stillAllowed()) throw new OutboxCancelledError();
      return { messageId: 'should-not-send' };
    });
    update('1', 'failed');
    channel.poll();
    await worker.tick(new Date());
    expect(rows()).toMatchObject([{ state: 'failed_final', last_error: 'no_longer_applicable' }]);
  });

  it('retries only confirmed pre-send failures and never repeats an uncertain delivery', async () => {
    let calls = 0;
    const { update, channel, worker, rows } = setup(async () => {
      if (++calls === 1) throw new OutboxRetryableError();
      throw new OutboxUnknownError();
    });
    update('1', 'waiting', 'publish');
    channel.poll();
    await worker.tick(new Date(at));
    expect(rows()).toMatchObject([{ state: 'failed_retryable' }]);
    await worker.tick(new Date(Date.parse(at) + 60_000));
    await worker.tick(new Date(Date.parse(at) + 120_000));
    expect(rows()).toMatchObject([{ state: 'unknown', attempts: 2 }]);
    expect(calls).toBe(2);
  });
});
