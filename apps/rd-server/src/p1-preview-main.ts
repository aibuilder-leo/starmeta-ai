import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewAuthConfigFromEnv } from './p1/preview-auth-config';
import { openP1PreviewServer } from './p1/preview-server';

const env = process.env;
const shadowDir = env.STARMATE_P1_PREVIEW_DIR;
const host = env.STARMATE_HOST || '127.0.0.1';
const port = Number(env.STARMATE_PORT || env.PORT || 4010);
const staticDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');

try {
  if (!shadowDir) throw new Error('p1_preview_boot_missing_dir');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('p1_preview_boot_invalid_port');
  const server = openP1PreviewServer({ shadowDir, staticDir, ...previewAuthConfigFromEnv(env) });
  try { await server.app.listen({ host, port }); }
  catch (error) { await server.release(); throw error; }
  process.stdout.write('starmate p1 read-only preview is listening\n');
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await server.release();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
} catch (error) {
  const safe = error instanceof Error && /^p1_preview_(?:auth_config_invalid:[A-Z_]+|[a-z_]+)$/.test(error.message);
  process.stderr.write((safe ? (error as Error).message : 'p1_preview_boot_failed') + '\n');
  process.exitCode = 1;
}
