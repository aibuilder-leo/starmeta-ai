import { createServer, connect } from 'node:net';

const socketPath = process.env.STARMATE_PROXY_SOCKET;
const port = Number(process.env.STARMATE_PROXY_PORT || 0);

if (socketPath && Number.isInteger(port) && port > 0) {
  // Linux profiles may live on a noexec volume. Load the pinned native add-on
  // directly from the read-only installation instead of copying it there.
  process.env.NARB_DISABLE_NATIVE_CACHE = '1';
  const bridge = createServer((client) => {
    const upstream = connect(socketPath);
    const cleanup = () => { client.destroy(); upstream.destroy(); };
    client.on('error', cleanup);
    upstream.on('error', cleanup);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    bridge.once('error', reject);
    bridge.listen(port, '127.0.0.1', () => { bridge.unref(); resolve(); });
  });
}
