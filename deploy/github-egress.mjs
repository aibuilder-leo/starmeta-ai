// Dedicated ClusterIP relay. Keep TLS and authentication end-to-end at the Git/API clients.
import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

export const idleMs = 660_000;

// Some routes accept TCP and TLS but stall on the first HTTP request. This
// anonymous check sends no repository, identity, or user request to the origin.
function measure(host, ip) {
  if (host === 'github.com')
    return new Promise((resolve) => {
      const start = performance.now();
      const req = https.request({
        hostname: ip,
        servername: host,
        port: 443,
        rejectUnauthorized: true,
        agent: false,
        method: 'HEAD',
        path: '/robots.txt',
        headers: { host, 'user-agent': 'starmate-egress' },
      });
      const deadline = setTimeout(() => req.destroy(), 3500);
      req.once('response', (res) => {
        if (res.statusCode === 200) resolve(performance.now() - start);
        res.resume();
      });
      req.on('error', () => resolve(Infinity));
      req.once('close', () => {
        clearTimeout(deadline);
        resolve(Infinity);
      });
      req.end();
    });
  return new Promise((resolve) => {
    const start = performance.now();
    const s = tls.connect({ host: ip, port: 443, servername: host, rejectUnauthorized: true });
    const finish = (cost) => {
      clearTimeout(deadline);
      s.destroy();
      resolve(cost);
    };
    const deadline = setTimeout(() => finish(Infinity), 3500);
    s.once('secureConnect', () => finish(performance.now() - start));
    s.once('error', () => finish(Infinity));
    s.once('close', () => finish(Infinity));
  });
}

const resolver = new Resolver({ timeout: 1500, tries: 2 });
export function endpoints(host, lookup = resolver.resolve4.bind(resolver), probe = measure, now = Date.now) {
  const entries = new Map();
  let refresh;
  const live = () => {
    for (const [ip, row] of entries) if (row.expires <= now()) entries.delete(ip);
    return [...entries.values()];
  };
  async function update() {
    const records = await lookup(host, { ttl: true });
    live();
    for (const { address, ttl } of records) {
      if (!net.isIPv4(address)) continue;
      const row = entries.get(address) ?? { ip: address, cost: Infinity, checked: 0, retryAt: 0 };
      row.until = now() + Math.max(1, Math.min(ttl, 60)) * 1000;
      // The resolver may rotate a single answer. Keep recent Git candidates
      // briefly, but require a fresh authenticated HTTPS check beyond DNS TTL.
      row.expires = host === 'github.com' ? now() + 300000 : row.until;
      entries.set(address, row);
    }
  }
  return {
    refresh() {
      refresh ??= update()
        .catch(() => {})
        .finally(() => {
          refresh = undefined;
        });
      return refresh;
    },
    async candidates() {
      if (!live().some((row) => row.until > now())) await this.refresh();
      const rows = live()
        .sort((a, b) => a.retryAt - b.retryAt || b.until - a.until)
        .slice(0, 6);
      const valid = rows.filter((row) => row.retryAt <= now());
      const choices = valid.length ? valid : rows;
      await Promise.all(
        choices.map(async (row) => {
          if (Number.isFinite(row.cost) && row.checked && row.until > now() && now() - row.checked < 12000) return;
          row.pending ??= probe(host, row.ip).then((cost) => {
            row.cost = cost;
            row.retryAt = Number.isFinite(cost) ? 0 : now() + 20000;
            row.checked = now();
            row.pending = undefined;
          });
          await row.pending;
        })
      );
      return choices
        .filter((row) => row.expires > now() && Number.isFinite(row.cost))
        .sort((a, b) => a.cost - b.cost || a.retryAt - b.retryAt)
        .map((row) => row.ip);
    },
    // A cold resolver can return a single unreachable address for an entire TTL.
    // Wait through DNS rotation before spending a Git retry. No client bytes
    // have been forwarded. API calls retain their own short response budget.
    async ready(closed, wait = delay) {
      let addresses = await this.candidates();
      if (host !== 'github.com') return addresses;
      for (let i = 0; i < 7 && !addresses.length && !closed(); i++) {
        await wait(6500);
        if (closed()) return [];
        addresses = await this.candidates();
      }
      return addresses;
    },
    failed(ip) {
      const row = entries.get(ip);
      if (row) {
        row.retryAt = now() + 20000;
        row.cost = Infinity;
        row.checked = 0;
      }
    },
  };
}

function dial(ip) {
  return new Promise((resolve) => {
    const peer = net.connect({ host: ip, port: 443 });
    const failed = () => {
      clearTimeout(deadline);
      peer.destroy();
      resolve(null);
    };
    const deadline = setTimeout(failed, 3500);
    peer.once('error', failed);
    peer.once('connect', () => {
      clearTimeout(deadline);
      peer.off('error', failed);
      resolve(peer);
    });
  });
}

async function relay(client, pool) {
  client.setKeepAlive(true, 20000).setTimeout(idleMs, () => client.destroy());
  const addresses = await pool.ready(() => client.destroyed);
  for (const ip of addresses) {
    if (client.destroyed) return;
    const peer = await dial(ip);
    if (!peer) {
      pool.failed(ip);
      continue;
    }
    if (client.destroyed) {
      peer.destroy();
      return;
    }
    // Never replay a TLS stream. Once connected only a new, authorized read can retry.
    let lastRead = Date.now();
    peer.setKeepAlive(true, 20000).on('data', () => {
      lastRead = Date.now();
    });
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      if (!peer.bytesRead || Date.now() - lastRead > 10000) pool.failed(ip);
      peer.destroy();
      client.destroy();
    };
    const hello = setTimeout(() => {
      pool.failed(ip);
      close();
    }, 8000);
    const clear = () => clearTimeout(hello);
    peer.once('data', clear).once('close', clear).once('error', close).once('close', close).setTimeout(idleMs, close);
    client.once('close', close);
    client.pipe(peer).pipe(client);
    return;
  }
  client.destroy();
}

if (!process.argv[1] || import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [port, host] of [
    [8443, 'api.github.com'],
    [8444, 'github.com'],
  ]) {
    const pool = endpoints(host);
    void pool.refresh();
    setInterval(() => void pool.refresh(), 4000).unref();
    const server = net.createServer((client) => {
      client.on('error', () => client.destroy());
      client.setTimeout(8000, () => client.destroy());
      client.once('readable', () => {
        if (!client.readableLength) return client.destroy();
        void relay(client, pool).catch(() => client.destroy());
      });
    });
    server.maxConnections = 48;
    server.listen(port, '0.0.0.0');
  }
}
