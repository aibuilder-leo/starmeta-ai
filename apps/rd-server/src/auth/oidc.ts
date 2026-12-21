import {
  ClientSecretBasic, allowInsecureRequests, authorizationCodeGrant, buildAuthorizationUrl, discovery,
  enableNonRepudiationChecks, type Configuration,
} from 'openid-client';
import { z } from 'zod';
import type { AuthIdentity } from './repository';

const directoryEmail = z.email().max(254);

export interface OidcClient {
  authorize(input: { state: string; nonce: string; codeChallenge: string }): Promise<string>;
  exchange(input: { url: URL; state: string; nonce: string; codeVerifier: string }): Promise<AuthIdentity & { expiresAt: number }>;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Permit an HTTP browser callback for an explicitly configured read-only preview. */
  allowHttpRedirect?: boolean;
  /** Test-only: permit HTTP for a synthetic issuer on a literal loopback address. */
  allowHttpLoopback?: boolean;
}

function oidcUrl(value: string, http?: 'loopback' | 'callback'): URL {
  const url = new URL(value);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  const allowHttp = http === 'callback' || (http === 'loopback' && loopback);
  if ((url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) || url.username || url.password || url.hash) {
    throw new Error('auth_oidc_url_invalid');
  }
  return url;
}

function displayName(...claims: unknown[]): string {
  for (const claim of claims) {
    if (typeof claim !== 'string') continue;
    const name = claim.trim();
    if (name && !Array.from(name).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      return Array.from(name).slice(0, 160).join('');
    }
  }
  return '公司用户';
}

export function createOidcClient(options: OidcConfig): OidcClient {
  const testHttp = options.allowHttpLoopback ? 'loopback' : undefined;
  const issuer = oidcUrl(options.issuer, testHttp);
  const redirect = oidcUrl(options.redirectUri, options.allowHttpRedirect ? 'callback' : undefined);
  if (issuer.search || redirect.search || !options.clientId.trim() || !options.clientSecret.trim()) {
    throw new Error('auth_oidc_config_invalid');
  }
  let configuration: Promise<Configuration> | undefined;
  function getConfiguration(): Promise<Configuration> {
    configuration ??= discovery(issuer, options.clientId, undefined, ClientSecretBasic(options.clientSecret), {
      execute: options.allowHttpLoopback ? [allowInsecureRequests, enableNonRepudiationChecks] : [enableNonRepudiationChecks],
      timeout: 10,
    }).then((client) => {
      const metadata = client.serverMetadata();
      if (metadata.issuer !== options.issuer || !metadata.authorization_endpoint || !metadata.token_endpoint || !metadata.jwks_uri ||
        (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes('S256'))) {
        throw new Error('auth_oidc_metadata_invalid');
      }
      for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) {
        const url = oidcUrl(endpoint, testHttp);
        if (options.allowHttpLoopback && url.origin !== issuer.origin) throw new Error('auth_oidc_test_origin_invalid');
      }
      return client;
    }).catch((error: unknown) => { configuration = undefined; throw error; });
    return configuration;
  }

  return {
    async authorize({ state, nonce, codeChallenge }) {
      const client = await getConfiguration();
      return buildAuthorizationUrl(client, { redirect_uri: redirect.href, response_type: 'code', response_mode: 'query', scope: 'openid profile email groups departments',
        state, nonce, code_challenge: codeChallenge, code_challenge_method: 'S256' }).href;
    },

    async exchange({ url, state, nonce, codeVerifier }) {
      if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.username || url.password || url.hash) {
        throw new Error('auth_oidc_callback_invalid');
      }
      const client = await getConfiguration();
      const tokens = await authorizationCodeGrant(client, url, { expectedState: state, expectedNonce: nonce, pkceCodeVerifier: codeVerifier });
      const claims = tokens.claims();
      if (!claims || claims.iss !== options.issuer || !claims.sub || claims.sub.length > 255 || !Number.isSafeInteger(claims.exp)) {
        throw new Error('auth_oidc_claims_invalid');
      }
      const tokenExpiresAt = tokens.expires_in === undefined ? Infinity : Date.now() + tokens.expires_in * 1000;
      const email = claims.email_verified === true ? directoryEmail.safeParse(claims.email) : undefined;
      const groups = Array.isArray(claims.groups) ? claims.groups.filter((value): value is string => typeof value === 'string') : [];
      const departments = Array.isArray(claims.departments) ? claims.departments.filter((value): value is string => typeof value === 'string') : [];
      return { issuer: claims.iss, sub: claims.sub, displayName: displayName(claims.name, claims.preferred_username),
        ...(email?.success ? { verifiedEmail: email.data } : {}),
        ...(groups.length ? { groups } : {}), ...(departments.length ? { departments } : {}),
        expiresAt: Math.min(claims.exp * 1000, tokenExpiresAt) };
    },
  };
}
