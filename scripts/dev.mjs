import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRequire = createRequire(new URL('../apps/web/package.json', import.meta.url));
const viteCli = join(dirname(webRequire.resolve('vite/package.json')), 'bin/vite.js');
const token = process.env.STARMATE_DEV_SESSION || randomBytes(24).toString('hex');
const env = { ...process.env, STARMATE_HOST: '127.0.0.1', STARMATE_DEV_SESSION: token, VITE_STARMATE_DEV_SESSION: token };
const serverPort = Number(env.STARMATE_PORT || 4010);
env.STARMATE_URL ||= `http://127.0.0.1:${serverPort}`;
const children = [
  spawn(process.execPath, ['--import', 'tsx', 'apps/rd-server/src/main.ts'], { cwd: root, env, stdio: 'inherit' }),
  spawn(process.execPath, [viteCli, '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { cwd: join(root, 'apps/web'), env, stdio: 'inherit' }),
];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  const timer = setTimeout(() => { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); }, 5000);
  timer.unref();
  process.exitCode = code;
}
for (const child of children) {
  child.on('error', () => { process.stderr.write('Unable to start development service.\n'); stop(1); });
  child.on('exit', (code) => { stop(code ?? 1); });
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
process.stdout.write('StarMeta AI: http://127.0.0.1:5173/ (local development only)\n');
