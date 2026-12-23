import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Db } from '../src/db';
import { AutoTeamMembership } from '../src/p1/auto-team-membership';
import { SqliteAuthRepository } from '../src/auth/repository';

function database() {
  const db = new Db(new DatabaseSync(':memory:'));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE auth_users(id TEXT PRIMARY KEY, issuer TEXT NOT NULL, sub TEXT NOT NULL, display_name TEXT NOT NULL, UNIQUE(issuer, sub));
    CREATE TABLE auth_sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf_key_id TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT);
    CREATE TABLE auth_directory_emails(user_id TEXT PRIMARY KEY, email TEXT NOT NULL);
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

  it('shows directory members and reconciles the placeholder on first OIDC login', () => {
    const db = database();
    try {
      db.run('INSERT INTO auth_users VALUES (?,?,?,?)', 'usr-real', 'https://issuer.test', 'xiayu@kingsoft.com', '夏雨');
      db.run('INSERT INTO projects VALUES (?,?)', 'prj_demo', 1);
      new AutoTeamMembership(db, {
        issuer: 'https://issuer.test', projectIds: ['prj_demo'], groups: [], departments: ['Agentkit研发部'],
        directory: [
          { id: '36734', displayName: '夏雨', login: 'xiayu', email: 'xiayu@kingsoft.com' },
          { id: '37356', displayName: '刘彬', login: 'liubin9', email: 'liubin9@kingsoft.com' },
        ],
      });
      expect(db.get('SELECT COUNT(*) AS count FROM auth_users WHERE issuer=?', 'https://issuer.test')).toEqual({ count: 2 });
      expect(db.get('SELECT COUNT(*) AS count FROM p1_project_members WHERE project_id=?', 'prj_demo')).toEqual({ count: 2 });
      expect(db.get('SELECT id, sub, display_name AS displayName FROM auth_users WHERE id=?', 'directory_37356')).toEqual({
        id: 'directory_37356', sub: 'directory:liubin9', displayName: '刘彬',
      });
      expect(db.get('SELECT email FROM auth_directory_emails WHERE user_id=?', 'directory_37356')).toEqual({ email: 'liubin9@kingsoft.com' });
      const repository = new SqliteAuthRepository(db);
      const userId = repository.issueSession({ issuer: 'https://issuer.test', sub: 'liubin9@kingsoft.com', displayName: '刘彬' }, 'unused', {
        tokenHash: 'token', csrfKeyId: 'csrf', expiresAt: '2099-01-01T00:00:00.000Z',
      }, undefined, '2026-12-21T00:00:00.000Z');
      expect(userId).toBe('directory_37356');
      expect(db.get('SELECT sub FROM auth_users WHERE id=?', userId)).toEqual({ sub: 'liubin9@kingsoft.com' });
    } finally { db.raw.close(); }
  });

  it('is idempotent when a directory placeholder already exists with a legacy identity', () => {
    const db = database();
    try {
      db.run('INSERT INTO auth_users VALUES (?,?,?,?)', 'directory_37356', 'https://legacy.test', 'legacy:liubin9', '旧刘彬');
      db.run('INSERT INTO projects VALUES (?,?)', 'prj_demo', 1);
      new AutoTeamMembership(db, {
        issuer: 'https://issuer.test', projectIds: ['prj_demo'], groups: [], departments: ['Agentkit研发部'],
        directory: [{ id: '37356', displayName: '刘彬', login: 'liubin9', email: 'liubin9@kingsoft.com' }],
      });
      expect(db.get('SELECT COUNT(*) AS count FROM auth_users')).toEqual({ count: 1 });
      expect(db.get('SELECT display_name AS displayName FROM auth_users WHERE id=?', 'directory_37356')).toEqual({ displayName: '刘彬' });
      expect(db.get('SELECT email FROM auth_directory_emails WHERE user_id=?', 'directory_37356')).toEqual({ email: 'liubin9@kingsoft.com' });
      expect(db.get('SELECT role FROM p1_project_members WHERE project_id=? AND user_id=?', 'prj_demo', 'directory_37356')).toEqual({ role: 'member' });
    } finally { db.raw.close(); }
  });
});
