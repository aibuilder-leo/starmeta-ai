import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ErrorCodes, RdError, type GitHubLogin } from '@starmeta-ai/contracts/rd';
import { readBoundedJson } from '../bounded-json';

export const githubCallback = '/api/me/connectors/github/callback';
export type GithubUserConfig =
  | { clientId: string; device: true }
  | { clientId: string; clientSecret: string; device?: false };
const credential = z.string().regex(/^[!-~]{8,4096}$/);
const lifetime = z
  .int()
  .positive()
  .max(366 * 86400);
const response = z.object({
  access_token: credential,
  expires_in: lifetime.optional(),
  refresh_token: credential.optional(),
  refresh_token_expires_in: lifetime.optional(),
});
export const GithubUserSecret = z.strictObject({
  provider: z.literal('github'),
  token: credential,
  oauth: z.strictObject({
    clientId: z.string().min(1),
    expires: z.int().optional(),
    refresh: credential.optional(),
    refreshExpires: z.int().optional(),
  }),
});
type Grant = z.infer<typeof GithubUserSecret>;
type Pending = { session: string; version: string | null; expires: number } & (
  | { flow: 'web'; verifier: string }
  | { flow: 'device'; code: string; interval: number; next: number; busy: boolean }
);
const expired = () => new RdError(ErrorCodes.unauthorized_action, 'GitHub 授权已失效，请重新连接');
const unavailable = () => new RdError(ErrorCodes.not_ready, 'GitHub 授权暂不可用，请稍后重试');

export function githubWebLogin(clientId: string, redirect: string) {
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirect);
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  return { url, verifier };
}

// Only the short-lived authorization handshake lives in memory. Never expose device codes or tokens to the browser.
export class GithubUserAuth {
  private readonly pending = new Map<string, Pending>();
  readonly flow: GitHubLogin['flow'];
  constructor(
    private readonly config: GithubUserConfig,
    private readonly request: typeof fetch,
    private readonly redirect: string
  ) {
    this.flow = config.device ? 'device' : 'web';
  }
  private async post(
    path: 'device/code' | 'oauth/access_token',
    params: Record<string, string>,
    attempt = 0
  ): Promise<Record<string, unknown>> {
    try {
      const res = await this.request('https://github.com/login/' + path, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(12_000),
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.config.clientId, ...params }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        if (params.device_code && res.status >= 500 && !res.headers.has('retry-after'))
          return { error: 'temporarily_unavailable' };
        throw unavailable();
      }
      return z.record(z.string(), z.unknown()).parse(await readBoundedJson(res, 32768));
    } catch (error) {
      // A cold relay can time out before the TLS handshake. Never replay an
      // authorization code exchange or rotate a refresh token twice.
      if (error instanceof RdError) throw error;
      const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
      if (path === 'device/code' && cause?.code === 'UND_ERR_CONNECT_TIMEOUT' && attempt < 2)
        return this.post(path, params, attempt + 1);
      if (
        params.device_code &&
        (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'))
      )
        return { error: 'temporarily_unavailable' };
      throw unavailable();
    }
  }
  private grant(value: unknown): Grant {
    const parsed = response.safeParse(value);
    if (!parsed.success) throw expired();
    const data = parsed.data;
    return {
      provider: 'github',
      token: data.access_token,
      oauth: {
        clientId: this.config.clientId,
        expires: data.expires_in && Date.now() + data.expires_in * 1000,
        refresh: data.refresh_token,
        refreshExpires: data.refresh_token_expires_in && Date.now() + data.refresh_token_expires_in * 1000,
      },
    };
  }
  async start(session: string, version: string | null): Promise<GitHubLogin> {
    for (const [id, p] of this.pending) {
      if (p.expires <= Date.now() || p.session === session) this.pending.delete(id);
    }
    if (this.pending.size >= 500) throw unavailable();
    if (this.flow === 'web') {
      const { url, verifier } = githubWebLogin(this.config.clientId, this.redirect);
      const state = randomBytes(32).toString('base64url');
      this.pending.set(state, { flow: 'web', session, version, verifier, expires: Date.now() + 600_000 });
      url.searchParams.set('state', state);
      return { flow: 'web', url: url.href };
    }
    const res = z
      .object({
        verification_uri: z.literal('https://github.com/login/device'),
        device_code: credential,
        user_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
        interval: z.int().min(1).max(60),
        expires_in: z.int().min(1).max(900),
      })
      .safeParse(await this.post('device/code', {}));
    if (!res.success) throw unavailable();
    const challenge = randomUUID(),
      expires = Date.now() + res.data.expires_in * 1000;
    const interval = res.data.interval;
    this.pending.set(challenge, {
      flow: 'device',
      session,
      version,
      expires,
      code: res.data.device_code,
      interval,
      next: Date.now() + interval * 1000,
      busy: false,
    });
    return { flow: 'device', challenge, userCode: res.data.user_code, expiresAt: expires, interval };
  }
  private get(session: string, id: string) {
    const p = this.pending.get(id);
    if (!p || p.session !== session || p.expires <= Date.now()) throw expired();
    return p;
  }
  async finish(session: string, state: string, code: string) {
    const p = this.get(session, state);
    this.pending.delete(state);
    if (p.flow !== 'web' || this.config.device || !code) throw expired();
    const secret = this.grant(
      await this.post('oauth/access_token', {
        client_secret: this.config.clientSecret,
        code,
        code_verifier: p.verifier,
        redirect_uri: this.redirect,
      })
    );
    return { secret, version: p.version };
  }
  cancel(session: string, id: string) {
    if (this.pending.get(id)?.session === session) this.pending.delete(id);
  }
  async poll(
    session: string,
    id: string,
    bind: (secret: Grant, version: string | null, check: () => void) => Promise<void>
  ) {
    const p = this.get(session, id);
    if (p.flow !== 'device') throw expired();
    if (p.busy || Date.now() < p.next) return { interval: p.interval };
    p.busy = true;
    try {
      const result = await this.post('oauth/access_token', {
        device_code: p.code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      this.get(session, id);
      if (result.error === 'temporarily_unavailable') {
        p.interval = Math.max(p.interval, Math.min(60, p.interval * 2));
        return { interval: p.interval, reconnecting: true };
      }
      if (result.error === 'slow_down') p.interval += 5;
      if (result.error === 'slow_down' || result.error === 'authorization_pending') return { interval: p.interval };
      try {
        if (result.error === 'access_denied') throw new RdError(ErrorCodes.unauthorized_action, '已取消 GitHub 授权');
        // Cancellation during the identity probe must still block the final database write.
        await bind(this.grant(result), p.version, () => this.get(session, id));
      } finally {
        this.pending.delete(id);
      }
    } finally {
      p.next = Date.now() + p.interval * 1000;
      p.busy = false;
    }
  }
  matches(secret: Grant) {
    return secret.oauth.clientId === this.config.clientId;
  }
  async refresh(secret: Grant) {
    if (!this.matches(secret) || !secret.oauth.refresh || (secret.oauth.refreshExpires ?? Infinity) <= Date.now())
      throw expired();
    const result = await this.post('oauth/access_token', {
      ...(this.config.device ? {} : { client_secret: this.config.clientSecret }),
      grant_type: 'refresh_token',
      refresh_token: secret.oauth.refresh,
    });
    if (result.error === 'bad_refresh_token') return null;
    return this.grant(result);
  }
}
