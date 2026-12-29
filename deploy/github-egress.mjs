// Dedicated ClusterIP relay. Keep TLS and authentication end-to-end at the Git/API clients.
import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

export const idleMs = 660_000;

function handshake(host, ip) {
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
export function endpoints(host, lookup = resolver.resolve4.bind(resolver), probe = handshake, now = Date.now) {
  const entries = new Map();
  let refresh;
  const live = () => {
    for (const [ip, row] of entries) if (row.until <= now()) entries.delete(ip);
    return [...entries.values()];
  };
  async function update() {
    const records = await lookup(host, { ttl: true });
    live();
    for (const { address, ttl } of records) {
      if (!net.isIPv4(address)) continue;
      const row = entries.get(address) ?? { ip: address, cost: Infinity, checked: 0, retryAt: 0 };
      row.until = now() + Math.max(1, Math.min(ttl, 60)) * 1000;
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
      if (!live().length) await this.refresh();
      const rows = live()
        .sort((a, b) => a.retryAt - b.retryAt)
        .slice(0, 6);
      const valid = rows.filter((row) => row.retryAt <= now());
      const choices = valid.length ? valid : rows;
      await Promise.all(
        choices.map(async (row) => {
          if (row.checked && now() - row.checked < 12000) return;
          row.pending ??= probe(host, row.ip).then((cost) => {
            row.cost = cost;
            row.checked = now();
            row.pending = undefined;
          });
          await row.pending;
        })
      );
      return choices
        .filter((row) => row.until > now())
        .sort((a, b) => a.cost - b.cost || a.retryAt - b.retryAt)
        .map((row) => row.ip);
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
  client.setTimeout(idleMs, () => client.destroy());
  const addresses = await pool.candidates();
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
    const close = () => {
      if (!peer.bytesRead || (peer.bytesRead < 6000 && Date.now() - begin > 10000)) pool.failed(ip);
      peer.destroy();
      client.destroy();
    };
    const begin = Date.now();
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
