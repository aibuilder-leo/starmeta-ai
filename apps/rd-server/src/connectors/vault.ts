import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ConnectorSecret,
  ErrorCodes,
  RdError,
  requestHash,
  type CallerContext,
  type ConnectorProvider,
  type ConnectorsView,
  type GalaxyScope,
  type ProjectDelegations,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { recordP1Audit } from '../p1/project-access';
import { githubRead } from '../repositories/github-transport';
import { readGalaxyApi } from '../intake/galaxy-api';
import { readBoundedJson } from '../bounded-json';

export const connectedActor = 'connected:';
export const denied = (): never => {
  throw new RdError(ErrorCodes.forbidden, '连接未授权或已失效，请由本人重新核对');
};
export const changed = (): never => {
  throw new RdError(ErrorCodes.version_conflict, '连接或授权已变更，请刷新后重试');
};
export const invalid = (message: string): never => {
  throw new RdError(ErrorCodes.validation, message);
};
type Provider = ConnectorProvider;
type Entry = {
  user_id: string;
  provider: Provider;
  origin: string;
  account: string;
  version: string;
  sealed: string;
  verified_at: string;
};
export type Grant = {
  origin: string;
  project_id: string;
  provider: Provider;
  user_id: string;
  version: string;
  credential: string;
  expires_at: string;
  publish: number;
  resource: string;
  config: string;
  issuer: string;
  display_name: string;
};
export type GalaxyConfig = { scope: GalaxyScope; repairPaths?: string[] };
const ready = z.strictObject({ issuer: z.string(), sub: z.string(), expiresAt: z.iso.datetime(), secret: ConnectorSecret });
const now = () => new Date().toISOString();
const unavailable = () => new RdError(ErrorCodes.not_ready, '无法验证连接，请核对平台、凭据权限和网络');
const schema = `
CREATE TABLE IF NOT EXISTS personal_connectors(
 user_id TEXT NOT NULL REFERENCES auth_users(id),provider TEXT NOT NULL,origin TEXT NOT NULL,
 version TEXT UNIQUE NOT NULL, account TEXT NOT NULL, sealed TEXT NOT NULL, verified_at TEXT NOT NULL,
 PRIMARY KEY(user_id,provider));
CREATE TABLE IF NOT EXISTS project_connector_grants(
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 provider TEXT NOT NULL,user_id TEXT NOT NULL, version TEXT NOT NULL UNIQUE,
 credential TEXT NOT NULL REFERENCES personal_connectors(version) ON DELETE CASCADE,
 expires_at TEXT NOT NULL,publish INTEGER NOT NULL,resource TEXT NOT NULL,config TEXT NOT NULL,
 PRIMARY KEY(project_id,provider));
CREATE TABLE IF NOT EXISTS connector_task_grants(
 task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, grant_version TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS connector_task_created AFTER INSERT ON tasks
 BEGIN INSERT INTO connector_task_grants SELECT new.id,version FROM project_connector_grants
 WHERE project_id=new.project_id AND provider IN ('github','ezone'); END;
CREATE TRIGGER IF NOT EXISTS connector_owner_removed AFTER DELETE ON p1_project_members
 BEGIN DELETE FROM project_connector_grants WHERE project_id=old.project_id AND user_id=old.user_id; END;
CREATE TRIGGER IF NOT EXISTS connector_owner_changed AFTER UPDATE OF role ON p1_project_members WHEN new.role!='owner'
 BEGIN DELETE FROM project_connector_grants WHERE project_id=old.project_id AND user_id=old.user_id; END;
CREATE TRIGGER IF NOT EXISTS connector_source_removed AFTER DELETE ON project_connector_grants WHEN old.provider='github'
 BEGIN UPDATE github_source_subscriptions SET enabled=0 WHERE project_id=old.project_id; END;
CREATE TRIGGER IF NOT EXISTS connector_intake_removed AFTER DELETE ON project_connector_grants WHEN old.provider='galaxy'
 BEGIN UPDATE intake_bindings SET enabled=0,version=version+1,rule_json=NULL,grant_hash=NULL,valid_until=NULL
 WHERE project_id=old.project_id AND enabled=1; END;
CREATE TRIGGER IF NOT EXISTS connector_code_removed AFTER DELETE ON project_connector_grants WHEN old.provider IN ('ezone','github')
 BEGIN DELETE FROM project_connector_grants WHERE project_id=old.project_id AND provider='galaxy'; END;
`;

export function galaxyProfile(origin: string, scope: GalaxyScope) {
  const { spaceId, processorId, project, requirement, assignee } = scope;
  return {
    origin,
    project,
    requirement,
    assignee,
    maxAgeMinutes: 15,
    watch: { processorId, api: { spaceId, utcOffsetMinutes: 480 } },
  };
}

export class ConnectorVault {
  constructor(
    readonly db: Db,
    private readonly key: Buffer,
    readonly secure: boolean,
    private readonly origins: Partial<Record<Provider, string>>,
    private readonly request: typeof fetch,
    private readonly inbox?: string
  ) {
    db.exec(schema);
  }

  audit(c: CallerContext, provider: Provider, action: string, projectId: string | null = null) {
    recordP1Audit(
      this.db,
      c,
      {
        projectId,
        action: 'connector.' + action,
        targetType: 'connector',
        targetId: provider,
        summary: provider + ' · ' + action,
      },
      now()
    );
  }
  private file(c: CallerContext, provider: Provider) {
    return this.inbox && join(this.inbox, requestHash([c.issuer, c.subjectId, provider]) + '.json');
  }
  // The administrator can stage a short-lived, owner-only file over a trusted channel.
  // No filename, owner or service origin can be chosen by the web client.
  staged(c: CallerContext, provider: Provider, consume = false) {
    const path = this.file(c, provider);
    if (!path) return;
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.() || info.size > 16384) return;
      const obj = ready.parse(JSON.parse(readFileSync(path, 'utf8')));
      const user = this.db.get<{ sub: string }>('SELECT sub FROM auth_users WHERE id=? AND issuer=?', c.subjectId, c.issuer);
      const ttl = Date.parse(obj.expiresAt) - Date.now();
      if (obj.issuer !== c.issuer || obj.sub !== user?.sub || obj.secret.provider !== provider || ttl <= 0 || ttl > 900000)
        return;
      if (consume) unlinkSync(path);
      return obj.secret;
    } catch {
      return;
    }
  }
  entry(user: string, provider: Provider) {
    return this.db.get<Entry>(
      'SELECT * FROM personal_connectors WHERE user_id=? AND provider=? AND origin=?',
      user,
      provider,
      this.origins[provider] ?? ''
    );
  }
  check(user: string, provider: Provider, expected: string | null) {
    const row = this.entry(user, provider);
    if ((row?.version ?? null) !== expected) changed();
    return row;
  }
  private aad(row: Omit<Entry, 'verified_at' | 'sealed'>) {
    return Buffer.from(JSON.stringify(['personal/v1', row.user_id, row.provider, row.origin, row.version, row.account]));
  }
  secret(user: string, provider: Provider, version: string) {
    const row = this.check(user, provider, version) ?? denied();
    try {
      const value = Buffer.from(row.sealed, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
      decipher.setAAD(this.aad(row));
      decipher.setAuthTag(value.subarray(12, 28));
      const raw = Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]);
      return ConnectorSecret.parse(JSON.parse(raw.toString()));
    } catch {
      throw new RdError(ErrorCodes.not_ready, '连接凭据不可用，请重新绑定');
    }
  }
  list(c: CallerContext): ConnectorsView {
    return {
      secure: this.secure,
      connectors: Object.entries(this.origins).flatMap(([key, origin]) => {
        if (!origin) return [];
        const provider = key as Provider;
        const row = this.entry(c.subjectId, provider);
        const projects = this.db
          .all<{ name: string }>(
            `SELECT p.name FROM projects p JOIN project_connector_grants g ON g.project_id=p.id
        WHERE g.credential=? AND g.expires_at>?`,
            row?.version ?? '',
            now()
          )
          .map((p) => p.name);
        const s = row && provider === 'galaxy' ? this.secret(c.subjectId, provider, row.version) : null;
        return [
          {
            provider,
            origin,
            importReady: !!this.staged(c, provider),
            bound: row
              ? {
                  account: row.account,
                  verifiedAt: row.verified_at,
                  version: row.version,
                  projects,
                  ...(s?.provider === 'galaxy' ? { scope: s.scope } : {}),
                }
              : null,
          },
        ];
      }),
    };
  }
  private async json(url: string, headers: Record<string, string>) {
    try {
      const response = url.startsWith('https://api.github.com/')
        ? await githubRead(this.request, url, { headers, credentials: 'omit' })
        : await this.request(url, {
        headers,
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw unavailable();
      }
      return await readBoundedJson(response, 2 * 1024 * 1024);
    } catch {
      throw unavailable();
    }
  }
  async probe(secret: ConnectorSecret, repo?: string, publish = false) {
    const origin = this.origins[secret.provider] ?? denied();
    if (secret.provider === 'galaxy') {
      try {
        const rows = await readGalaxyApi(galaxyProfile(origin, secret.scope), AbortSignal.timeout(25000), this.request, {
          origin,
          token: secret.token,
        });
        return { account: secret.scope.assignee, count: rows.issues.length };
      } catch {
        throw unavailable();
      }
    }
    if (secret.provider === 'github') {
      const headers = { authorization: 'Bearer ' + secret.token, accept: 'application/vnd.github+json' };
      const user = z
        .object({ login: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/) })
        .safeParse(await this.json(origin + '/user', headers));
      if (!user.success) throw unavailable();
      if (repo) {
        const result = z
          .object({
            id: z.int().positive(),
            full_name: z.string(),
            permissions: z.object({ pull: z.literal(true), push: z.boolean().optional() }),
          })
          .safeParse(await this.json(origin + '/repos/' + repo, headers));
        if (
          !result.success ||
          result.data.full_name.toLowerCase() !== repo.toLowerCase() ||
          (publish && !result.data.permissions.push)
        )
          return denied();
        return { account: user.data.login, repoId: String(result.data.id) };
      }
      return { account: user.data.login };
    }
    const prefix = secret.company + '/';
    if (repo && !repo.startsWith(prefix)) return invalid('仓库地址与绑定的 EzOne 企业不一致');
    const path = repo ? '/' + encodeURIComponent(repo.slice(prefix.length)) : '?filter=MY_ALL&pageNumber=1&pageSize=1';
    const res = await this.json(origin + '/v1/code/v2/repos' + path, {
      access_token: secret.token,
      'x-company-name': secret.company,
    });
    const result = z.object({ code: z.literal(0), data: z.unknown() }).safeParse(res);
    if (!result.success) throw unavailable();
    if (repo) {
      const item = z
        .object({ id: z.union([z.int().positive(), z.string().regex(/^\d+$/)]), cloneUrl: z.object({ http: z.string() }) })
        .safeParse(result.data.data);
      if (!item.success || item.data.cloneUrl.http !== origin + '/' + repo + '.git') return denied();
      return { account: secret.username, repoId: String(item.data.id) };
    }
    if (!Array.isArray(result.data.data)) throw unavailable();
    return { account: secret.username };
  }
  async bind(c: CallerContext, secret: ConnectorSecret, expected: string | null, guard: () => void) {
    const { provider } = secret;
    this.check(c.subjectId, provider, expected);
    const { account } = await this.probe(secret);
    const row = { user_id: c.subjectId, provider, version: randomUUID(), origin: this.origins[provider]!, account };
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(this.aad(row));
    const data = Buffer.concat([cipher.update(JSON.stringify(secret)), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
    this.db.tx(() => {
      guard();
      this.check(c.subjectId, provider, expected);
      this.drop(c.subjectId, provider);
      this.db.run(
        'INSERT INTO personal_connectors(user_id,provider,origin,version,account,sealed,verified_at) VALUES(?,?,?,?,?,?,?)',
        c.subjectId,
        provider,
        row.origin,
        row.version,
        account,
        sealed,
        now()
      );
      this.audit(c, provider, expected ? 'rotate' : 'bind');
    });
  }
  drop(user: string, provider: Provider) {
    this.db.run('DELETE FROM project_connector_grants WHERE user_id=? AND provider=?', user, provider);
    this.db.run('DELETE FROM personal_connectors WHERE user_id=? AND provider=?', user, provider);
  }
  grants(id?: string) {
    return this.db
      .all<Grant>(
        `SELECT g.*,u.issuer,u.display_name,s.origin FROM project_connector_grants g
      JOIN auth_users u ON u.id=g.user_id JOIN p1_project_members m ON m.user_id=u.id AND m.project_id=g.project_id AND m.role='owner'
      JOIN personal_connectors s ON s.version=g.credential AND s.user_id=u.id AND s.provider=g.provider
      WHERE g.expires_at>? AND (? IS NULL OR g.project_id=?)`,
        now(),
        id ?? null,
        id ?? null
      )
      .filter((g) => this.origins[g.provider] === g.origin);
  }
  assertTask(taskId: string, grant: Grant) {
    if (!this.db.get('SELECT 1 FROM connector_task_grants WHERE task_id=? AND grant_version=?', taskId, grant.version))
      throw new RdError(ErrorCodes.fenced, '任务对应的仓库授权已变更，请重新派活');
  }
  grant(id: string, provider: Provider) {
    return this.grants(id).find((g) => g.provider === provider);
  }
  require(id: string, provider: Provider, resource: string, publish = false) {
    const grant = this.grant(id, provider);
    if (
      !grant ||
      grant.resource !== resource ||
      (publish && !grant.publish) ||
      this.db.get("SELECT 1 FROM settings WHERE key='kill_switch' AND value_json='true'")
    )
      return denied();
    return grant;
  }
  view(id: string): ProjectDelegations['grants'] {
    return this.grants(id).map((g) => ({
      provider: g.provider,
      version: g.version,
      owner: g.display_name,
      expiresAt: g.expires_at,
      publish: !!g.publish,
      ...(JSON.parse(g.config) as Partial<GalaxyConfig>),
    }));
  }
  write(
    c: CallerContext,
    id: string,
    provider: Provider,
    version: string | null,
    credential: string,
    days: number,
    resource: string,
    publish: boolean,
    config?: GalaxyConfig
  ) {
    this.check(c.subjectId, provider, credential);
    if ((this.grant(id, provider)?.version ?? null) !== version) changed();
    this.db.run('DELETE FROM project_connector_grants WHERE project_id=? AND provider=?', id, provider);
    this.db.run(
      'INSERT INTO project_connector_grants VALUES(?,?,?,?,?,?,?,?,?)',
      id,
      provider,
      c.subjectId,
      randomUUID(),
      credential,
      new Date(Date.now() + days * 86400000).toISOString(),
      Number(publish),
      resource,
      JSON.stringify(config ?? {})
    );
    this.audit(c, provider, publish ? 'delegate_write' : 'delegate_read', id);
  }
}
