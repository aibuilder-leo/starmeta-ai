import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthIdentity, AuthRepository, LoginChallenge } from './repository';
import type { OidcClient } from './oidc';
import { loginReturnTo } from './return-to';
import { workbenchPath } from '../workbench-path';

export const AUTH_SESSION_COOKIE = '__Host-rd-session';
export const AUTH_LOGIN_COOKIE = '__Host-rd-login-tx';
const LOGIN_SECONDS = 10 * 60;
const SESSION_SECONDS = 8 * 60 * 60;
const SECRET_BYTES = 32;
const COOKIE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const iso = (milliseconds: number) => new Date(milliseconds).toISOString();

const AUTH_ERRORS = {
  auth_required: '登录会话或登录请求已失效，请重新登录',
  auth_unavailable: '公司登录暂不可用，请稍后重试',
  forbidden: '当前请求未通过安全校验',
  validation: '登录跳转地址无效',
} as const;

export class AuthError extends Error {
  constructor(readonly code: keyof typeof AUTH_ERRORS, readonly clearTransactionCookie = false) {
    super(AUTH_ERRORS[code]);
    this.name = 'AuthError';
  }
}

export function readAuthCookie(header: string | undefined, name: string): string | undefined {
  let token: string | undefined;
  for (const cookie of (header ?? '').split(';')) {
    const separator = cookie.indexOf('=');
    if (separator === -1 || cookie.slice(0, separator).trim() !== name) continue;
    const value = cookie.slice(separator + 1).trim();
    if (token !== undefined || !COOKIE_TOKEN.test(value)) return undefined;
    token = value;
  }
  return token;
}

function authCookie(name: string, value: string, maxAge: number, secure: boolean, path = '/'): string {
  return `${name}=${value}; Path=${path}; ${secure ? 'Secure; ' : ''}HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

export function clearAuthCookie(name: typeof AUTH_SESSION_COOKIE | typeof AUTH_LOGIN_COOKIE): string {
  return authCookie(name, '', 0, true);
}

export interface AuthKeys {
  activeId: string;
  keys: Readonly<Record<string, Uint8Array>>;
}

function keyring(ring: AuthKeys): { activeId: string; key: Buffer; keys: Map<string, Buffer> } {
  const keys = new Map<string, Buffer>();
  for (const [id, key] of Object.entries(ring.keys)) {
    if (!KEY_ID.test(id) || key.byteLength !== SECRET_BYTES) throw new Error('auth_keys_invalid');
    keys.set(id, Buffer.from(key));
  }
  const key = keys.get(ring.activeId);
  if (!key) throw new Error('auth_keys_invalid');
  return { activeId: ring.activeId, key, keys };
}

export interface AuthSession {
  provider?: 'wps';
  userId: string;
  issuer: string;
  displayName: string;
  tokenHash: string;
  csrfToken: string;
  expiresAt: string;
}

export interface AuthRedirect {
  location: string;
  cookies: string[];
}

export interface AuthService {
  readonly basePath: string;
  readonly cookies: { readonly session: string; readonly login: string; readonly clearLogin: string };
  login(input: { returnTo?: string; transactionToken?: string }): Promise<AuthRedirect>;
  callback(input: { url: URL; transactionToken?: string; sessionToken?: string }): Promise<AuthRedirect>;
  authenticate(sessionToken: string | undefined): AuthSession | undefined;
  sessionActive(session: AuthSession): boolean;
  requireCsrf(session: AuthSession, token: string | undefined, origin: string | undefined): void;
  logout(session: AuthSession): string;
}

export interface AuthServiceOptions {
  repository: AuthRepository;
  oidc: OidcClient;
  publicOrigin: string;
  basePath?: string;
  challengeKeys: AuthKeys;
  csrfKeys: AuthKeys;
  allowHttpPreview?: boolean;
  allowHttpStaging?: boolean;
  now?: () => number;
  randomBytes?: (size: number) => Uint8Array;
  onIdentity?: (identity: AuthIdentity, userId: string) => void;
}

function challengeAad(stateHash: string, transactionHash: string): string {
  return `rd.oidc.challenge.v1\0${stateHash}\0${transactionHash}`;
}

function sealChallenge(key: Buffer, iv: Buffer, challenge: Pick<LoginChallenge, 'stateHash' | 'transactionHash'>, verifier: string, nonce: string): string {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(challengeAad(challenge.stateHash, challenge.transactionHash)));
  // The OIDC library requires the original nonce for verification. Keep it in the sealed envelope alongside the verifier.
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ verifier, nonce })), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

function unsealChallenge(key: Buffer, challenge: LoginChallenge): { verifier: string; nonce: string } {
  const payload = Buffer.from(challenge.verifierCiphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, 12));
  decipher.setAAD(Buffer.from(challengeAad(challenge.stateHash, challenge.transactionHash)));
  decipher.setAuthTag(payload.subarray(12, 28));
  const secret = JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8')) as { verifier: string; nonce: string };
  if (!COOKIE_TOKEN.test(secret.verifier) || !COOKIE_TOKEN.test(secret.nonce) || hash(secret.nonce) !== challenge.nonceHash) {
    throw new Error('auth_challenge_invalid');
  }
  return secret;
}

export function createAuthService(options: AuthServiceOptions): AuthService {
  const { repository, oidc } = options;
  const publicUrl = new URL(options.publicOrigin);
  const secure = publicUrl.protocol === 'https:';
  const allowHttp = options.allowHttpPreview || options.allowHttpStaging;
  if ((!secure && !(allowHttp && publicUrl.protocol === 'http:')) ||
      publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('auth_public_origin_invalid');
  }
  const httpScope = options.allowHttpStaging ? 'staging' : 'preview';
  const basePath = workbenchPath(options.basePath);
  // __Host- requires Path=/. A shared host needs a separate name and a scoped path.
  const scope = secure ? (basePath ? '__Secure-rd' : '__Host-rd') : 'rd-' + httpScope;
  const prefix = basePath ? scope + '-' + basePath.slice(1) : scope;
  const loginCookie = prefix + '-login-tx';
  const sessionCookie = prefix + '-session';
  const cookie = (name: string, value: string, seconds: number) => authCookie(name, value, seconds, secure, basePath || '/');
  const clearLoginCookie = cookie(loginCookie, '', 0);
  // Keep existing root sessions valid. Reject credentials copied from other mounts or modes.
  const namespace = (secure ? '' : `rd.auth.${httpScope}-http.v1\0`) + (basePath ? basePath + '\0' : '');
  const credentialHash = (value: string) => hash(namespace + value);
  const tokenHash = (token: string | undefined) => token && COOKIE_TOKEN.test(token) ? credentialHash(token) : undefined;
  const challengeKeys = keyring(options.challengeKeys);
  const csrfKeys = keyring(options.csrfKeys);
  for (const challengeKey of challengeKeys.keys.values()) {
    for (const csrfKey of csrfKeys.keys.values()) {
      if (timingSafeEqual(challengeKey, csrfKey)) throw new Error('auth_key_purposes_must_differ');
    }
  }
  const now = options.now ?? Date.now;
  const random = (size: number) => {
    const bytes = Buffer.from((options.randomBytes ?? randomBytes)(size));
    if (bytes.length !== size) throw new Error('auth_random_invalid');
    return bytes;
  };
  const createToken = () => random(SECRET_BYTES).toString('base64url');

  function sessionActive(session: AuthSession): boolean {
    const current = repository.findSession(session.tokenHash, iso(now()));
    return current?.userId === session.userId && csrfKeys.keys.has(current.csrfKeyId);
  }

  return {
    basePath,
    cookies: { session: sessionCookie, login: loginCookie, clearLogin: clearLoginCookie },
    async login({ returnTo, transactionToken }) {
      const target = loginReturnTo(returnTo, basePath);
      if (target === undefined) throw new AuthError('validation');
      const state = createToken();
      const nonce = createToken();
      const verifier = createToken();
      const transaction = createToken();
      const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
      let location: string;
      try { location = await oidc.authorize({ state, nonce, codeChallenge }); }
      catch { throw new AuthError('auth_unavailable'); }
      const started = now();
      const hashes = { stateHash: credentialHash(state), transactionHash: credentialHash(transaction) };
      repository.beginChallenge({ ...hashes, nonceHash: hash(nonce),
        verifierCiphertext: sealChallenge(challengeKeys.key, random(12), hashes, verifier, nonce),
        keyId: challengeKeys.activeId, returnTo: target, expiresAt: iso(started + LOGIN_SECONDS * 1000) }, tokenHash(transactionToken), iso(started));
      return { location, cookies: [cookie(loginCookie, transaction, LOGIN_SECONDS)] };
    },

    async callback({ url, transactionToken, sessionToken }) {
      const states = url.searchParams.getAll('state');
      const state = states.length === 1 ? states[0] : undefined;
      const stateHash = tokenHash(state);
      const transactionHash = tokenHash(transactionToken);
      if (url.origin !== publicUrl.origin || !state || !stateHash || !transactionHash) throw new AuthError('auth_required');
      const challenge = repository.claimChallenge(stateHash, transactionHash, iso(now()));
      if (!challenge) throw new AuthError('auth_required');
      const key = challengeKeys.keys.get(challenge.keyId);
      if (!key) throw new AuthError('auth_required', true);
      try {
        const { nonce, verifier } = unsealChallenge(key, challenge);
        const location = loginReturnTo(challenge.returnTo, basePath);
        if (location === undefined) throw new Error('auth_challenge_invalid');
        const identity = await oidc.exchange({ url, state, nonce, codeVerifier: verifier });
        const issued = now();
        if (!Number.isFinite(identity.expiresAt) || identity.expiresAt <= issued) throw new Error('auth_identity_expired');
        const expiresAt = Math.min(issued + SESSION_SECONDS * 1000, identity.expiresAt);
        const token = createToken();
        const userId = repository.issueSession(identity, 'usr_' + createToken(), {
          tokenHash: credentialHash(token), csrfKeyId: csrfKeys.activeId, expiresAt: iso(expiresAt),
        }, tokenHash(sessionToken), iso(issued));
        try {
          options.onIdentity?.(identity, userId);
        } catch {
          // A valid OIDC login must remain usable if an optional post-login policy cannot be applied.
        }
        return { location, cookies: [clearLoginCookie,
          cookie(sessionCookie, token, Math.floor((expiresAt - issued) / 1000))] };
      } catch {
        // Never forward issuer errors, callback parameters, tokens or even an exception cause to the HTTP layer.
        throw new AuthError('auth_required', true);
      }
    },

    authenticate(sessionToken) {
      const digest = tokenHash(sessionToken);
      if (!digest || !sessionToken) return undefined;
      const session = repository.findSession(digest, iso(now()));
      if (!session) return undefined;
      const key = csrfKeys.keys.get(session.csrfKeyId);
      if (!key) return undefined;
      const csrfToken = createHmac('sha256', key).update('rd.csrf.v1\0').update(sessionToken).digest('base64url');
      return { userId: session.userId, issuer: session.issuer, displayName: session.displayName,
        tokenHash: digest, csrfToken, expiresAt: session.expiresAt };
    },

    sessionActive,

    requireCsrf(session, token, origin) {
      if (origin !== publicUrl.origin || !token || !COOKIE_TOKEN.test(token) || token.length !== session.csrfToken.length ||
        !timingSafeEqual(Buffer.from(token), Buffer.from(session.csrfToken))) throw new AuthError('forbidden');
    },

    logout(session) {
      repository.revokeSession(session.tokenHash, iso(now()));
      return cookie(sessionCookie, '', 0);
    },
  };
}
