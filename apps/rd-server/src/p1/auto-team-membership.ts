import { randomUUID } from 'node:crypto';
import type { AuthIdentity } from '../auth';
import type { Db } from '../db';
import { recordP1Audit } from './project-access';

export interface AutoTeamMembershipPolicy {
  issuer: string;
  projectIds: readonly string[];
  groups: readonly string[];
  departments: readonly string[];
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
  return { issuer, projectIds, groups, departments };
}

export class AutoTeamMembership {
  constructor(private readonly db: Db, private readonly policy: AutoTeamMembershipPolicy) {}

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
