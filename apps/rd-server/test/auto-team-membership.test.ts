import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Db } from '../src/db';
import { AutoTeamMembership } from '../src/p1/auto-team-membership';

function database() {
  const db = new Db(new DatabaseSync(':memory:'));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE auth_users(id TEXT PRIMARY KEY, issuer TEXT NOT NULL, sub TEXT NOT NULL, display_name TEXT NOT NULL);
    CREATE TABLE projects(id TEXT PRIMARY KEY, membership_version INTEGER NOT NULL);
    CREATE TABLE p1_project_members(project_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(project_id,user_id));
    CREATE TABLE audit_log(at TEXT, action TEXT, task_id TEXT, employee_id TEXT, summary TEXT, project_id TEXT, actor_kind TEXT,
      actor_subject_id TEXT, trace_id TEXT, target_type TEXT, target_id TEXT, target_version INTEGER);
  `);
  return db;
}

describe('OIDC team auto-membership', () => {
  it('adds a matching identity as a member without changing existing roles', () => {
    const db = database();
    try {
      db.run('INSERT INTO auth_users VALUES (?,?,?,?)', 'usr-1', 'https://issuer.test', 'sub-1', 'User');
      db.run('INSERT INTO projects VALUES (?,?)', 'prj_demo', 1);
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', 'prj_demo', 'owner', 'owner');
      const sync = new AutoTeamMembership(db, {
        issuer: 'https://issuer.test', projectIds: ['prj_demo'], groups: [], departments: ['Agentkit研发部'],
      });
      sync.apply({ issuer: 'https://issuer.test', sub: 'sub-1', displayName: 'User', departments: ['Agentkit研发部'] }, 'usr-1');
      expect(db.get('SELECT role FROM p1_project_members WHERE project_id=? AND user_id=?', 'prj_demo', 'usr-1')).toEqual({ role: 'member' });
      expect(db.get('SELECT membership_version FROM projects WHERE id=?', 'prj_demo')).toEqual({ membership_version: 2 });
      sync.apply({ issuer: 'https://issuer.test', sub: 'sub-2', displayName: 'Other', departments: ['Other'] }, 'usr-2');
      expect(db.get('SELECT COUNT(*) AS count FROM p1_project_members WHERE project_id=?', 'prj_demo')).toEqual({ count: 2 });
    } finally { db.raw.close(); }
  });
});
