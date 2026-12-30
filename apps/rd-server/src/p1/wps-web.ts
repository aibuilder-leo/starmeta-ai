import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { type CallerContext, WpsMeetingGrant, WpsMeetingGrantInfo, WpsMeetingGrantResult, WpsWebLogin, WpsWebSession, WpsWebStart } from '@starmeta-ai/contracts/rd';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthError, readAuthCookie, type AuthSession } from '../auth';
import type { WpsMeetingJobs } from './wps-meeting-jobs';
import type { WpsPilotBridge } from './wps-pilot';

const startPath = '/api/auth/wps/start';
const loginPath = '/api/auth/wps/login';
const grantPath = '/api/wps/meeting-grant';
const grantQuery = WpsMeetingGrant.pick({ projectId: true });
const sessionName = '__Host-rd-wps';
const transactionName = '__Host-rd-wps-tx';
const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const cookie = (name: string, value = '', seconds = 0) =>
  name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
type Proof = NonNullable<Awaited<ReturnType<WpsPilotBridge['webLogin']>>>;
type Entry = { session: AuthSession; proof: Proof; validUntil: number; expires: number };

/** This pilot is single-instance. Forget all grants on restart or rollback. */
export class WpsWebAuth {
  private readonly pending = new Map<string, { challenge: string; expires: number; claimed: boolean }>();
  private readonly redeemed = new Map<string, number>();
  private readonly sessions = new Map<string, Entry>();
  private readonly host: string;

  constructor(private readonly web: { origin: string; appId: string }, private readonly bridge: Pick<WpsPilotBridge, 'webLogin' | 'hasMeetingGrant' | 'importMeeting'>,
    private readonly basePath: string) {
    const url = new URL(web.origin);
    if (url.protocol !== 'https:' || url.origin !== web.origin) throw new Error('wps_web_origin_invalid');
    this.host = url.host;
  }

  importMeeting(...args: Parameters<WpsPilotBridge['importMeeting']>) {
    return this.bridge.importMeeting(...args);
  }

  meetingEntry(caller: CallerContext, projectId: string) {
    if (!/^[\w.-]+$/.test(projectId) || !this.bridge.hasMeetingGrant(caller, projectId)) return null;
    const url = this.web.origin + this.basePath + '/?wps=1#/v3/meetings/' + projectId + '?shell=3';
    const params = new URLSearchParams({ app_id: this.web.appId, mode: 'window', url });
    return 'ksoxz://xz.wps.cn/webapp?' + params;
  }

  // Ingress terminates TLS, preserves Host and replaces X-Forwarded-Proto.
  matches(req: FastifyRequest) {
    return req.headers.host === this.host &&
      (req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https');
  }

  allowHandshake(req: FastifyRequest) {
    if (req.method !== 'POST' || ![startPath, loginPath].includes(req.routeOptions.url ?? '')) return false;
    if (!this.matches(req) || req.headers.origin !== this.web.origin || req.headers['x-starmate-wps'] !== '1' ||
        req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || req.url.includes('?')) {
      throw new AuthError('forbidden');
    }
    return true;
  }

  private prune() {
    const now = Date.now();
    for (const [key, tx] of this.pending) if (tx.expires <= now) this.pending.delete(key);
    for (const [key, expires] of this.redeemed) if (expires <= now) this.redeemed.delete(key);
    for (const { session } of this.sessions.values()) this.sessionActive(session);
  }

  private claim(code: string) {
    const key = digest(code);
    if (this.redeemed.has(key) || this.redeemed.size >= 256) throw new AuthError('auth_required');
    const issued = Date.now();
    this.redeemed.set(key, issued + 600_000);
    return issued;
  }

  private meetingSession(req: FastifyRequest) {
    const session = this.matches(req) && this.authenticate(req);
    if (!session || session.provider !== 'wps') throw new AuthError('forbidden');
    return { session, grants: this.sessions.get(session.tokenHash)?.proof.grants };
  }

  register(app: FastifyInstance, meetingJobs: WpsMeetingJobs) {
    let checking: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (!checking) checking = this.refresh().finally(() => { checking = undefined; });
    }, 30_000).unref();
    app.addHook('onClose', async () => {
      clearInterval(timer);
      await checking;
      this.sessions.clear();
    });
    app.post(startPath, { bodyLimit: 128 }, async (req, reply) => {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length) throw new AuthError('validation');
      this.prune();
      const previous = readAuthCookie(req.headers.cookie, sessionName);
      if (previous) this.sessions.delete(digest(previous));
      const superseded = readAuthCookie(req.headers.cookie, transactionName);
      if (superseded) this.pending.delete(digest(superseded));
      if (this.pending.size >= 128) throw new AuthError('auth_unavailable');
      const tx = token(), challenge = token();
      this.pending.set(digest(tx), { challenge: digest(challenge), expires: Date.now() + 120_000, claimed: false });
      reply.header('Set-Cookie', [cookie(sessionName), cookie(transactionName, tx, 120)]);
      return WpsWebStart.parse({ appId: this.web.appId, challenge });
    });
    app.post(loginPath, { bodyLimit: 8192 }, async (req, reply) => {
      const input = WpsWebLogin.safeParse(req.body).data;
      const tx = readAuthCookie(req.headers.cookie, transactionName);
      this.prune();
      if (!input || !tx) throw new AuthError('auth_required');
      const transaction = digest(tx);
      const pending = this.pending.get(transaction);
      if (!pending || pending.claimed || pending.challenge !== digest(input.challenge)) throw new AuthError('auth_required');
      pending.claimed = true;
      const issued = this.claim(input.code);
      const proof = await this.bridge.webLogin(input.code).catch(() => undefined);
      // A newer launch in the same webview may have switched accounts while we awaited WPS.
      if (!this.pending.delete(transaction) || pending.expires <= Date.now()) throw new AuthError('auth_required');
      if (!proof || !proof.active()) throw new AuthError('auth_required');
      const expires = issued + Math.min(proof.expiresIn, 3600) * 1000;
      const remaining = Math.floor((expires - Date.now()) / 1000);
      if (remaining < 1 || this.sessions.size >= 16) throw new AuthError('auth_unavailable');
      const value = token();
      const session: AuthSession = { provider: 'wps', userId: proof.userId, issuer: proof.issuer, displayName: proof.displayName,
        tokenHash: digest(value), csrfToken: token(), expiresAt: new Date(expires).toISOString() };
      this.sessions.set(session.tokenHash, { session, proof, expires, validUntil: Date.now() + 60_000 });
      reply.header('Set-Cookie', [cookie(transactionName), cookie(sessionName, value, remaining)]);
      return WpsWebSession.parse({ ok: true });
    });
    // These are normal authenticated routes, outside the login handshake exception.
    app.get(grantPath, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { grants } = this.meetingSession(req);
      const query = grantQuery.safeParse(req.query).data;
      if (!query) throw new AuthError('validation');
      return WpsMeetingGrantInfo.parse({ appId: this.web.appId, pending: grants?.pending(query.projectId) ?? 0 });
    });
    app.post(grantPath, { bodyLimit: 8192 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { grants, session } = this.meetingSession(req);
      if (!grants) throw new AuthError('forbidden');
      const input = WpsMeetingGrant.safeParse(req.body).data;
      if (!input || req.url.includes('?') || req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new AuthError('validation');
      this.prune();
      this.claim(input.code);
      return meetingJobs.run(req, reply, session, input.projectId, async () => {
        const result = await grants.submit(input, () => this.sessionActive(session));
        if (!result || !this.sessionActive(session)) throw new AuthError('forbidden');
        return WpsMeetingGrantResult.parse(result);
      });
    });
  }

  private async refresh() {
    await Promise.all([...this.sessions.values()].map(async entry => {
      try {
        if (this.sessionActive(entry.session) && await entry.proof.recheck() && this.sessionActive(entry.session)) {
          entry.validUntil = Date.now() + 60_000;
          return;
        }
      } catch { /* Lose the grant if the enterprise directory cannot be checked. */ }
      this.sessions.delete(entry.session.tokenHash);
    }));
  }

  sessionActive(session: AuthSession) {
    const entry = this.sessions.get(session.tokenHash);
    if (entry?.session !== session) return false;
    if (Date.now() < Math.min(entry.expires, entry.validUntil) && entry.proof.active()) return true;
    this.sessions.delete(session.tokenHash);
    return false;
  }

  authenticate(req: FastifyRequest) {
    const value = readAuthCookie(req.headers.cookie, sessionName);
    const session = value && this.sessions.get(digest(value))?.session;
    return session && this.sessionActive(session) ? session : undefined;
  }

  requireCsrf(session: AuthSession, value: string | undefined, origin: string | undefined) {
    if (origin !== this.web.origin || !value || !/^[\w-]{43}$/.test(value) ||
        !timingSafeEqual(Buffer.from(session.csrfToken), Buffer.from(value))) throw new AuthError('forbidden');
  }

  logout(session: AuthSession) {
    this.sessions.delete(session.tokenHash);
    return cookie(sessionName);
  }
}
