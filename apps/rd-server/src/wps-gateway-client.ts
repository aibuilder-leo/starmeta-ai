import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { P1IntegrationId, requestHash, WpsGatewayRpc, WpsPilot } from '@starmeta-ai/contracts/rd';
import type { z } from 'zod';
import { OutboxUnknownError } from './outbox';

type Rpc = typeof WpsGatewayRpc;
export type WpsTransport = {
  [K in keyof Rpc]: (input: z.infer<Rpc[K]['input']>) => Promise<z.infer<Rpc[K]['output']>>;
};
export interface WpsPilotOptions {
  gateway: WpsTransport;
  companyId: string;
  pilot: WpsPilot;
}

/** Dedicated CA and client identity. Never forward browser cookies or use system trust. */
export function wpsGatewayFromEnv(env: NodeJS.ProcessEnv): WpsPilotOptions | undefined {
  const url = env.STARMATE_WPS_GATEWAY_URL;
  if (!url && !env.STARMATE_WPS_PILOT) return;
  try {
    const dir = env.STARMATE_WPS_TLS_DIR;
    const origin = new URL(url ?? '');
    if (!dir || origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' ||
        origin.search || origin.hash || env.STARMATE_P1_MODE !== 'writable' || env.STARMATE_WPS_APP_SECRET || env.STARMATE_WPS_APP_ID) {
      throw new Error();
    }
    const companyId = P1IntegrationId.parse(env.STARMATE_WPS_COMPANY_ID);
    const pilot = WpsPilot.parse(JSON.parse(env.STARMATE_WPS_PILOT ?? ''));
    const scope = requestHash([companyId, pilot]);
    const tls = { ca: readFileSync(join(dir, 'ca.crt')), cert: readFileSync(join(dir, 'tls.crt')),
      key: readFileSync(join(dir, 'tls.key')), rejectUnauthorized: true };
    const post = (route: keyof Rpc, value: unknown) => new Promise<unknown>((resolve, reject) => {
      const body = JSON.stringify(WpsGatewayRpc[route].input.parse(value));
      const failed = () => reject(new Error('wps_gateway_unavailable'));
      const req = request(new URL('/' + route, origin), {
        ...tls, method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-starmeta-wps-scope': scope },
      }, res => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('error', failed);
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65536) res.destroy(new Error('oversize'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200 || !res.complete || size > 65536) return failed();
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { failed(); }
        });
      });
      req.on('error', failed);
      req.end(body);
    });
    return { companyId, pilot, gateway: {
      pull: async input => WpsGatewayRpc.pull.output.parse(await post('pull', input)),
      ack: async input => WpsGatewayRpc.ack.output.parse(await post('ack', input)),
      user: async input => WpsGatewayRpc.user.output.parse(await post('user', input)),
      send: async input => {
        try { return WpsGatewayRpc.send.output.parse(await post('send', input)); }
        catch { throw new OutboxUnknownError('wps_delivery_unknown'); }
      },
    } };
  } catch { throw new Error('WPS 试点需要可写工作台、应用所属企业、两名成员、网关 HTTPS 地址和双向证书'); }
}
