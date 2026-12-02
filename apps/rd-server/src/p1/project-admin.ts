import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CreateProjectBody, requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { ProjectAccessError, recordP1Audit, type ProjectOwnerClaim } from './project-access';

const principal = z.strictObject({
  issuer: z.string().url().max(2048),
  sub: z.string().min(1).max(255),
});
export type PlatformAdmin = z.infer<typeof principal>;
const registration = CreateProjectBody.safeExtend({ firstOwner: principal });

export function projectAdminsFromEnv(env: NodeJS.ProcessEnv): PlatformAdmin[] {
  const raw = env.STARMATE_P1_PLATFORM_ADMINS;
  if (raw === undefined) return [];
  try {
    return z.array(principal).parse(JSON.parse(raw));
  } catch {
    throw new Error('p1_platform_admin_config_invalid');
  }
}

export function existingProjectOwnersFromEnv(env: NodeJS.ProcessEnv): ProjectOwnerClaim[] {
  const raw = env.STARMATE_P1_PROJECT_OWNERS;
  if (raw === undefined) return [];
  try {
    const claims = z.array(principal.extend({ projectId: z.string().min(1).max(255) })).parse(JSON.parse(raw));
    if (claims.some(claim => claim.issuer !== env.STARMATE_P1_OIDC_ISSUER) ||
      new Set(claims.map(claim => claim.projectId)).size !== claims.length) throw new Error();
    return claims;
  } catch {
    throw new Error('p1_project_owner_config_invalid');
  }
}

export function canRegisterProject(db: Db, caller: CallerContext, admins: readonly PlatformAdmin[]): boolean {
  if (caller.kind !== 'user' || !admins.length) return false;
  const user = db.get<{ sub: string }>('SELECT sub FROM auth_users WHERE id=? AND issuer=?', caller.subjectId, caller.issuer);
  return Boolean(user && admins.some(admin => admin.issuer === caller.issuer && admin.sub === user.sub));
}

export function registerOwnedProject(cp: ControlPlane, caller: CallerContext, admins: readonly PlatformAdmin[], rawBody: unknown, key: string) {
  const db = cp.store.database;
  return db.tx(() => {
    if (!canRegisterProject(db, caller, admins)) throw new ProjectAccessError('forbidden');
    const { firstOwner, ...project } = registration.parse(rawBody);
    if (firstOwner.issuer !== caller.issuer) throw new ProjectAccessError('validation');
    const hash = requestHash({ firstOwner, project });
    const prior = db.get<{ request_hash: string; response_json: string }>(
      "SELECT request_hash,response_json FROM p1_membership_requests WHERE issuer=? AND subject_id=? AND operation='create_project' AND request_key=?",
      caller.issuer, caller.subjectId, key);
    if (prior) {
      if (prior.request_hash !== hash) throw new ProjectAccessError('idempotency_conflict');
      return { status: 201, body: JSON.parse(prior.response_json) as unknown };
    }

    const id = 'prj_' + randomUUID();
    const { project: created } = cp.registerProject(id, project);
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?) ON CONFLICT(issuer,sub) DO NOTHING',
      randomUUID(), firstOwner.issuer, firstOwner.sub, '待登录的项目负责人');
    const owner = db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', firstOwner.issuer, firstOwner.sub)!;
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'owner')", id, owner.id);
    db.run('UPDATE projects SET membership_version=1 WHERE id=?', id);
    const at = new Date().toISOString();
    recordP1Audit(db, caller, { projectId: id, targetType: 'project', targetId: id, action: 'project.created', version: 1, summary: '接入项目' }, at);
    recordP1Audit(db, caller, { projectId: id, targetType: 'member', targetId: owner.id, action: 'member.claim', version: 1, summary: '登记首任项目负责人' }, at);
    const response = { project: { id, name: created.name }, ownerUserId: owner.id, membershipVersion: 1 };
    db.run(`INSERT INTO p1_membership_requests(issuer,subject_id,project_id,operation,target_id,request_key,request_hash,response_json)
      VALUES (?,?,?,'create_project',?,?,?,?)`, caller.issuer, caller.subjectId, id, owner.id, key, hash, JSON.stringify(response));
    return { status: 201, body: response };
  });
}
