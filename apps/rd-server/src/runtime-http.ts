import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { sandboxPlatform } from './runtime-sandbox';

export async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array); size += bytes.length;
    if (size > 8 * 1024 * 1024) throw new Error('request too large');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
export function json(res: ServerResponse, status: number, value: unknown) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); }
export function authorized(header: string | undefined, token: string): boolean {
  const provided = Buffer.from(header ?? ''); const expected = Buffer.from(`Bearer ${token}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function openRuntimeListener(home: string | undefined, handler: RequestListener) {
  const server = createServer(handler);
  let unixServer: ReturnType<typeof createServer> | undefined;
  let socketPath: string | undefined;
  const stop = async (listener: ReturnType<typeof createServer>) => {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  };
  const close = async () => {
    await stop(server);
    if (unixServer) await stop(unixServer);
    if (socketPath) rmSync(socketPath, { force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('runtime.proxy_bind_failed');
    if (home && (sandboxPlatform() === 'linux-bwrap' || process.env.STARMATE_FORCE_UNIX_PROXY === '1')) {
      socketPath = join(home, `proxy-${randomBytes(6).toString('hex')}.sock`);
      const local = createServer(handler);
      unixServer = local;
      await new Promise<void>((resolve, reject) => { local.once('error', reject); local.listen(socketPath!, resolve); });
      chmodSync(socketPath, 0o600);
    }
    return { port: address.port, socketPath, close };
  } catch (error) {
    await close();
    throw error;
  }
}
