import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CreateProjectBody, DirectoryAccounts, DirectoryQuery, FirstProjectOwner, OidcPrincipal, requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import type { RegisterRepository } from '../repositories/connections';
import { ProjectAccessError, recordP1Audit, type ProjectOwnerClaim } from './project-access';

export type PlatformAdmin = z.infer<typeof OidcPrincipal>;
const registration = CreateProjectBody.safeExtend({ firstOwner: FirstProjectOwner });
const loggedIn = 'EXISTS (SELECT 1 FROM auth_sessions s WHERE s.user_id=u.id)';

export function hasSignedInPlatformAdmin(db: Db, admins: readonly PlatformAdmin[]) {
  return admins.some(({ issuer, sub }) => db.get(
    `SELECT 1 FROM auth_users u WHERE u.issuer=? AND u.sub=? AND ${loggedIn}`, issuer, sub));
}

export function projectAdminsFromEnv(env: NodeJS.ProcessEnv): PlatformAdmin[] {
  const raw = env.STARMATE_P1_PLATFORM_ADMINS;
  if (raw === undefined) return [];
  try {
    return z.array(OidcPrincipal).parse(JSON.parse(raw));
  } catch {
    throw new Error('p1_platform_admin_config_invalid');
  }
}

export function existingProjectOwnersFromEnv(env: NodeJS.ProcessEnv): ProjectOwnerClaim[] {
  const raw = env.STARMATE_P1_PROJECT_OWNERS;
  if (raw === undefined) return [];
  try {
    const claims = z.array(OidcPrincipal.extend({ projectId: z.string().min(1).max(255) })).parse(JSON.parse(raw));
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

export function projectOwnerDirectory(db: Db, caller: CallerContext, admins: readonly PlatformAdmin[], rawQuery: unknown) {
  if (!canRegisterProject(db, caller, admins)) throw new ProjectAccessError('forbidden');
  const { query } = DirectoryQuery.parse(rawQuery);
  const prefix = query.replace(/[!%_]/g, '!$&') + '%';
  const addressPrefix = query.includes('@');
  const limit = 20;
  const candidates = db.raw.prepare(`SELECT u.id AS userId,u.display_name AS displayName,u.issuer,
      e.email LIKE ? ESCAPE '!' AS matchedEmail
    FROM auth_users u LEFT JOIN auth_directory_emails e ON e.user_id=u.id
    WHERE u.issuer=? AND ${loggedIn} AND (u.display_name LIKE ? ESCAPE '!' OR e.email LIKE ? ESCAPE '!')
    ORDER BY u.display_name COLLATE NOCASE,u.id LIMIT ?`);
  const users = [];
  for (const { matchedEmail, ...account } of candidates.iterate(prefix, caller.issuer, prefix, prefix, addressPrefix ? -1 : limit)) {
    // Names can contain @. A name that is itself an address must match the verified index for address searches.
    if (addressPrefix && !matchedEmail && typeof account.displayName === 'string' && z.regexes.email.test(account.displayName)) continue;
    users.push(account);
    if (users.length === limit) break;
  }
  return DirectoryAccounts.parse({ users });
}

function createOwnedProject(cp: ControlPlane, caller: CallerContext, project: CreateProjectBody, firstOwner: PlatformAdmin,
  saveConnection?: (projectId: string) => void) {
  const db = cp.store.database;
  const id = 'prj_' + randomUUID();
  const { project: created } = cp.registerProject(id, project);
  saveConnection?.(id);
  db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?) ON CONFLICT(issuer,sub) DO NOTHING',
    randomUUID(), firstOwner.issuer, firstOwner.sub, '待登录的项目负责人');
  const owner = db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', firstOwner.issuer, firstOwner.sub)!;
  db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'owner')", id, owner.id);
  db.run('UPDATE projects SET membership_version=1 WHERE id=?', id);
  const at = new Date().toISOString();
  recordP1Audit(db, caller, { projectId: id, targetType: 'project', targetId: id, action: 'project.created', version: 1, summary: '接入项目' }, at);
  recordP1Audit(db, caller, { projectId: id, targetType: 'member', targetId: owner.id, action: 'member.claim', version: 1, summary: '登记首任项目负责人' }, at);
  return { project: { id, name: created.name }, ownerUserId: owner.id, membershipVersion: 1 };
}

/** Only callable with a verified server checkout. The owner is always the active OIDC principal. */
export function registerPersonalCheckout(cp: ControlPlane, caller: CallerContext, guard: () => void, complete: () => void): RegisterRepository {
  const db = cp.store.database;
  return (body, save) => db.tx(() => {
    guard();
    const owner = db.get<PlatformAdmin>('SELECT issuer,sub FROM auth_users WHERE id=? AND issuer=?', caller.subjectId, caller.issuer);
    if (caller.kind !== 'user' || !owner || body.firstOwner) throw new ProjectAccessError('forbidden');
    const result = createOwnedProject(cp, caller, CreateProjectBody.parse(body), owner, save);
    if (result.ownerUserId !== caller.subjectId) throw new ProjectAccessError('forbidden');
    complete();
    return result.project;
  });
}

export function registerProvisionedRepository(cp: ControlPlane, firstOwner: ProjectOwnerClaim, actor: string): RegisterRepository {
  const db = cp.store.database;
  return (body, save) => db.tx(() => {
    const owner = db.get(`SELECT 1 FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id
      WHERE m.project_id=? AND m.role='owner' AND u.issuer=? AND u.sub=?`, firstOwner.projectId, firstOwner.issuer, firstOwner.sub);
    if (!owner) throw new Error('repository_enrollment_owner_claim_inactive');
    const caller: CallerContext = { kind: 'service', issuer: 'starmate', subjectId: actor, traceId: randomUUID() };
    return createOwnedProject(cp, caller, body, firstOwner, save).project;
  });
}

export function registerOwnedProject(cp: ControlPlane, caller: CallerContext, admins: readonly PlatformAdmin[], rawBody: unknown, key: string,
  saveConnection?: (projectId: string) => void) {
  const db = cp.store.database;
  return db.tx(() => {
    if (!canRegisterProject(db, caller, admins)) throw new ProjectAccessError('forbidden');
    const { firstOwner: reference, ...project } = registration.parse(rawBody);
    const firstOwner = 'userId' in reference
      ? db.get<PlatformAdmin>(`SELECT u.issuer,u.sub FROM auth_users u WHERE u.issuer=? AND u.id=? AND ${loggedIn}`, caller.issuer, reference.userId)
      : reference;
    if (!firstOwner || firstOwner.issuer !== caller.issuer) throw new ProjectAccessError('validation');
    const hash = requestHash({ firstOwner, project });
    const prior = db.get<{ request_hash: string; response_json: string }>(
      "SELECT request_hash,response_json FROM p1_membership_requests WHERE issuer=? AND subject_id=? AND operation='create_project' AND request_key=?",
      caller.issuer, caller.subjectId, key);
    if (prior) {
      if (prior.request_hash !== hash) throw new ProjectAccessError('idempotency_conflict');
      return { status: 201, body: JSON.parse(prior.response_json) as unknown };
    }

    const response = createOwnedProject(cp, caller, project, firstOwner, saveConnection);
    db.run(`INSERT INTO p1_membership_requests(issuer,subject_id,project_id,operation,target_id,request_key,request_hash,response_json)
      VALUES (?,?,?,'create_project',?,?,?,?)`,
      caller.issuer, caller.subjectId, response.project.id, response.ownerUserId, key, hash, JSON.stringify(response));
    return { status: 201, body: response };
  });
}
