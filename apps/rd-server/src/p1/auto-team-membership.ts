import { randomUUID } from 'node:crypto';
import type { AuthIdentity } from '../auth';
import type { Db } from '../db';
import { recordP1Audit } from './project-access';

export interface AutoTeamMembershipPolicy {
  issuer: string;
  projectIds: readonly string[];
  groups: readonly string[];
  departments: readonly string[];
  directory?: readonly TeamDirectoryMember[];
}

export interface TeamDirectoryMember {
  id: string;
  displayName: string;
  login: string;
  /** 可选的企业目录邮箱。配置后用于 WPS/GitHub 等外部身份核验。 */
  email?: string;
}

function list(env: NodeJS.ProcessEnv, key: string): string[] {
  return (env[key] ?? '').split(',').map(value => value.trim()).filter(Boolean);
}

export function autoTeamMembershipFromEnv(env: NodeJS.ProcessEnv): AutoTeamMembershipPolicy | undefined {
  const projectIds = list(env, 'STARMATE_P1_AUTO_MEMBER_PROJECTS');
  const groups = list(env, 'STARMATE_P1_AUTO_MEMBER_GROUPS');
  const departments = list(env, 'STARMATE_P1_AUTO_MEMBER_DEPARTMENTS');
  if (!projectIds.length || (!groups.length && !departments.length)) return undefined;
  const issuer = env.STARMATE_P1_OIDC_ISSUER?.trim();
  if (!issuer) throw new Error('p1_auto_member_issuer_missing');
  let directory: TeamDirectoryMember[] | undefined;
  const rawDirectory = env.STARMATE_P1_TEAM_DIRECTORY?.trim();
  if (rawDirectory) {
    let parsed: unknown;
    try { parsed = JSON.parse(rawDirectory); } catch { throw new Error('p1_team_directory_invalid_json'); }
    if (!Array.isArray(parsed)) throw new Error('p1_team_directory_invalid_shape');
    directory = parsed.map((item, index) => {
      if (!item || typeof item !== 'object') throw new Error(`p1_team_directory_invalid_item_${index}`);
      const record = item as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id.trim() : '';
      const displayName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
      const login = typeof record.login === 'string' ? record.login.trim() : '';
      const email = typeof record.email === 'string' ? record.email.trim().toLowerCase() : undefined;
      if (!id || !displayName || !login) throw new Error(`p1_team_directory_invalid_item_${index}`);
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email)) throw new Error(`p1_team_directory_invalid_email_${index}`);
      return { id, displayName, login, ...(email ? { email } : {}) };
    });
  }
  return { issuer, projectIds, groups, departments, ...(directory ? { directory } : {}) };
}

export class AutoTeamMembership {
  constructor(private readonly db: Db, private readonly policy: AutoTeamMembershipPolicy) {
    this.seedDirectory();
  }

  private seedDirectory(): void {
    if (!this.policy.directory?.length) return;
    this.db.tx(() => {
      for (const member of this.policy.directory!) {
        const placeholderSub = `directory:${member.login}`;
        const realUser = this.db.get<{ id: string }>(
          `SELECT id FROM auth_users
             WHERE issuer=? AND sub NOT LIKE 'directory:%'
               AND (sub IN (?,?) OR display_name=?)`,
          this.policy.issuer, member.login, `${member.login}@kingsoft.com`, member.displayName,
        );
        const directoryUserId = `directory_${member.id}`;
        // 目录种子可能来自旧版本或前一次启动。先按稳定 ID 查找，避免
        // 已有同 ID 但 issuer/sub 不同的记录触发主键冲突并阻断服务启动。
        const existingDirectoryUser = this.db.get<{ id: string }>(
          'SELECT id FROM auth_users WHERE id=?', directoryUserId,
        );
        const userId = realUser?.id ?? existingDirectoryUser?.id ?? directoryUserId;
        if (realUser) {
          this.db.run('UPDATE auth_users SET display_name=? WHERE id=?', member.displayName, realUser.id);
        } else if (existingDirectoryUser) {
          this.db.run('UPDATE auth_users SET display_name=? WHERE id=?', member.displayName, existingDirectoryUser.id);
        } else {
          this.db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)',
            userId, this.policy.issuer, placeholderSub, member.displayName);
        }
        if (member.email && this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_directory_emails'")) {
          this.db.run(`INSERT INTO auth_directory_emails(user_id,email) VALUES (?,?)
            ON CONFLICT(user_id) DO UPDATE SET email=excluded.email`, userId, member.email);
        }
        for (const projectId of this.policy.projectIds) {
          const project = this.db.get<{ membership_version: number }>('SELECT membership_version FROM projects WHERE id=?', projectId);
          if (!project || this.db.get('SELECT 1 FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, userId)) continue;
          const version = project.membership_version + 1;
          this.db.run('UPDATE projects SET membership_version=? WHERE id=? AND membership_version=?', version, projectId, project.membership_version);
          this.db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'member')", projectId, userId);
          recordP1Audit(this.db, { kind: 'user', issuer: this.policy.issuer, subjectId: userId, traceId: randomUUID() }, {
            projectId, targetType: 'member', targetId: userId, action: 'member.directory_seed', version, summary: '按团队目录预置项目成员',
          }, new Date().toISOString());
        }
      }
    });
  }

  apply(identity: AuthIdentity, userId: string): void {
    if (identity.issuer !== this.policy.issuer) return;
    const groups = new Set(identity.groups ?? []);
    const departments = new Set(identity.departments ?? []);
    if (!this.policy.groups.some(value => groups.has(value)) && !this.policy.departments.some(value => departments.has(value))) return;
    const at = new Date().toISOString();
    this.db.tx(() => {
      for (const projectId of this.policy.projectIds) {
        const project = this.db.get<{ membership_version: number }>('SELECT membership_version FROM projects WHERE id=?', projectId);
        if (!project) continue;
        const existing = this.db.get<{ role: string }>('SELECT role FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, userId);
        if (existing) continue;
        const version = project.membership_version + 1;
        this.db.run('UPDATE projects SET membership_version=? WHERE id=? AND membership_version=?', version, projectId, project.membership_version);
        this.db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'member')", projectId, userId);
        recordP1Audit(this.db, { kind: 'user', issuer: identity.issuer, subjectId: userId, traceId: randomUUID() }, {
          projectId, targetType: 'member', targetId: userId, action: 'member.auto_grant', version, summary: '按 OIDC 组织策略自动加入项目',
        }, at);
      }
    });
  }
}
