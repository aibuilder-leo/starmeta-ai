import { createHash } from 'node:crypto';
import { createAuthService, createOidcClient, type AuthKeys, type AuthRepository, type AuthService } from '../auth';
import type { AuthIdentity } from '../auth';
import { workbenchPath } from '../workbench-path';

function invalid(setting: string): Error {
  const scope = setting.startsWith('STARMATE_P1_PREVIEW_') ? 'p1_preview' : 'p1';
  return new Error(`${scope}_auth_config_invalid:${setting}`);
}

function required(env: NodeJS.ProcessEnv, setting: string): string {
  const value = env[setting];
  if (!value || value.trim() !== value || Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw invalid(setting);
  }
  return value;
}

function authUrl(value: string, setting: string, allowHttp = false): URL {
  const syntax = /^https?:\/\/([^/\\?#\s@%]+)(\/[^\\?#\s]*)?$/iu.exec(value);
  const pathname = syntax?.[2] ?? '/';
  if (!syntax || (setting.endsWith('_PUBLIC_ORIGIN') && pathname !== '/')) throw invalid(setting);
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(setting); }
  if (!url.hostname || url.pathname !== pathname || (url.protocol === 'http:' && !allowHttp)) throw invalid(setting);
  return url;
}

function readKey(env: NodeJS.ProcessEnv, setting: string): Buffer {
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

export function p1AuthConfigFromEnv(env: NodeJS.ProcessEnv, mode: 'preview' | 'writable'): {
  redirectUri: URL;
  auth(repository: AuthRepository, hooks?: { onIdentity?: (identity: AuthIdentity, userId: string) => void }): AuthService;
} {
  const prefix = mode === 'preview' ? 'STARMATE_P1_PREVIEW_' : 'STARMATE_P1_';
  const settings = {
    origin: prefix + 'PUBLIC_ORIGIN', issuer: prefix + 'OIDC_ISSUER', clientId: prefix + 'OIDC_CLIENT_ID',
    clientSecret: prefix + 'OIDC_CLIENT_SECRET', challengeKey: prefix + 'CHALLENGE_KEY', csrfKey: prefix + 'CSRF_KEY',
  };
  const allowHttpPreview = mode === 'preview' && env.STARMATE_P1_PREVIEW_ALLOW_HTTP === '1';
  const allowHttpStaging = mode === 'writable' && env.STARMATE_P1_STAGING_ALLOW_HTTP === '1';
  const allowHttpRedirect = allowHttpPreview || allowHttpStaging;
  const publicOrigin = authUrl(required(env, settings.origin), settings.origin, allowHttpRedirect).origin;
  const issuer = required(env, settings.issuer);
  authUrl(issuer, settings.issuer);
  const clientId = required(env, settings.clientId);
  const clientSecret = required(env, settings.clientSecret);
  const challengeKey = readKey(env, settings.challengeKey);
  const csrfKey = readKey(env, settings.csrfKey);
  if (challengeKey.equals(csrfKey)) throw invalid(settings.csrfKey);

  const basePath = workbenchPath(env.STARMATE_P1_BASE_PATH);
  const redirectUri = new URL(basePath + '/rd-api/api/auth/callback', publicOrigin);
  const oidc = createOidcClient({ issuer, clientId, clientSecret, redirectUri: redirectUri.href, allowHttpRedirect });
  const challengeKeys = keyring(challengeKey);
  const csrfKeys = keyring(csrfKey);
  return {
    redirectUri,
    auth: (repository, hooks) => createAuthService({ repository, oidc, publicOrigin, basePath, challengeKeys, csrfKeys, allowHttpPreview, allowHttpStaging, ...hooks }),
  };
}

export function previewAuthConfigFromEnv(env: NodeJS.ProcessEnv) {
  return p1AuthConfigFromEnv(env, 'preview');
}
