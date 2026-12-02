import { createHash } from 'node:crypto';
import { createAuthService, createOidcClient, type AuthKeys, type AuthRepository, type AuthService } from '../auth';

const settings = {
  origin: 'STARMATE_P1_PREVIEW_PUBLIC_ORIGIN',
  issuer: 'STARMATE_P1_PREVIEW_OIDC_ISSUER',
  clientId: 'STARMATE_P1_PREVIEW_OIDC_CLIENT_ID',
  clientSecret: 'STARMATE_P1_PREVIEW_OIDC_CLIENT_SECRET',
  challengeKey: 'STARMATE_P1_PREVIEW_CHALLENGE_KEY',
  csrfKey: 'STARMATE_P1_PREVIEW_CSRF_KEY',
} as const;
type Setting = (typeof settings)[keyof typeof settings];

function invalid(setting: Setting): Error {
  return new Error(`p1_preview_auth_config_invalid:${setting}`);
}

function required(env: NodeJS.ProcessEnv, setting: Setting): string {
  const value = env[setting];
  if (!value || value.trim() !== value || Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw invalid(setting);
  }
  return value;
}

function httpsUrl(value: string, setting: typeof settings.origin | typeof settings.issuer): URL {
  const syntax = /^https:\/\/([^/\\?#\s@%]+)(\/[^\\?#\s]*)?$/iu.exec(value);
  const pathname = syntax?.[2] ?? '/';
  if (!syntax || (setting === settings.origin && pathname !== '/')) throw invalid(setting);
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(setting); }
  if (!url.hostname || url.pathname !== pathname) throw invalid(setting);
  return url;
}

function readKey(env: NodeJS.ProcessEnv, setting: typeof settings.challengeKey | typeof settings.csrfKey): Buffer {
  const text = required(env, setting);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(text)) throw invalid(setting);
  const key = Buffer.from(text, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== text) throw invalid(setting);
  return key;
}

function keyring(key: Buffer): AuthKeys {
  // The same configured key works across restarts. Replacing it retires old preview state for that purpose.
  const activeId = `preview-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
  return { activeId, keys: { [activeId]: key } };
}

export function previewAuthConfigFromEnv(env: NodeJS.ProcessEnv): {
  redirectUri: URL;
  auth(repository: AuthRepository): AuthService;
} {
  const publicOrigin = httpsUrl(required(env, settings.origin), settings.origin).origin;
  const issuer = required(env, settings.issuer);
  httpsUrl(issuer, settings.issuer);
  const clientId = required(env, settings.clientId);
  const clientSecret = required(env, settings.clientSecret);
  const challengeKey = readKey(env, settings.challengeKey);
  const csrfKey = readKey(env, settings.csrfKey);
  if (challengeKey.equals(csrfKey)) throw invalid(settings.csrfKey);

  const redirectUri = new URL('/rd-api/api/auth/callback', publicOrigin);
  const oidc = createOidcClient({ issuer, clientId, clientSecret, redirectUri: redirectUri.href });
  const challengeKeys = keyring(challengeKey);
  const csrfKeys = keyring(csrfKey);
  return {
    redirectUri,
    auth: (repository) => createAuthService({ repository, oidc, publicOrigin, challengeKeys, csrfKeys }),
  };
}
