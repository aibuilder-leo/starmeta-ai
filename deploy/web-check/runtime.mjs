// Runs in the disposable application container. No network, registry fetches,
// credentials, host profiles or shell commands supplied by the model.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const env = {
  HOME: '/tmp/home', PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
  CI: '1', NO_COLOR: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
};
const read = file => JSON.parse(readFileSync(file, 'utf8'));
// The same enumeration builds the image manifest and checks the checkout.
// In particular, a new patch is a dependency change even if the pin did not move.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function dependencyInputs(mode, cwd = root) {
  if (!['dsh', 'asgi'].includes(mode)) throw Error('Unknown runtime');
  const base = realpathSync(cwd);
  const checked = name => {
    const file = resolve(base, name);
    if (!file.startsWith(base + '/') || file !== realpathSync(file)) throw Error('Invalid dependency path');
    return file;
  };
  const bytes = name => {
    const file = checked(name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 33554432) throw Error('Invalid dependency input');
    return readFileSync(file);
  };
  const names = mode === 'asgi' ? ['pyproject.toml', 'uv.lock'] : ['package.json', 'pnpm-lock.yaml', 'dsh-pin.json'];
  if (mode === 'dsh') {
    if (existsSync(join(base, 'pnpm-workspace.yaml'))) names.push('pnpm-workspace.yaml');
    const patch = JSON.parse(bytes('dsh-pin.json')).patchDirectory;
    if (existsSync(join(base, 'patches'))) {
      for (const name of readdirSync(checked('patches'))) if (name.endsWith('.patch')) names.push('patches/' + name);
    }
    if (patch) {
      if (!/^patches\/[\w.-]+$/.test(patch) || patch.includes('..')) throw Error('Invalid patch source');
      for (const name of readdirSync(checked(patch))) names.push(patch + '/' + name);
    }
  }
  if (names.length > 512) throw Error('Too many inputs');
  return Object.fromEntries(names.sort().map(name => [name, digest(bytes(name))]));
}

export function selectPack(mode, cwd = root, store = '/opt/runtime') {
  const expected = dependencyInputs(mode, cwd);
  const base = join(store, mode === 'dsh' ? 'dsh' : 'python');
  const key = digest(JSON.stringify(expected));
  for (const dir of [join(base, 'packs', key), base]) {
    const name = join(dir, 'inputs.json');
    if (!existsSync(name)) continue;
    const files = read(name);
    if (Object.keys(files).length === Object.keys(expected).length &&
        Object.entries(expected).every(([file, hash]) => files[file] === hash)) return dir;
  }
  throw Error('No matching dependency pack');
}

function webHost(cache) {
  const pkg = read('package.json');
  const build = pkg.scripts?.prepack || pkg.scripts?.['build:client'];
  if (!/^(@[\w.-]+\/)?[\w-][\w.-]*$/.test(pkg.name) || pkg.name.includes('..') ||
    !pkg.dsh?.bundle || pkg.dsh?.client?.platform !== 'web' || typeof build !== 'string') throw Error('Invalid web bundle');
  mkdirSync('node_modules');
  cpSync(join(cache, 'plugin_modules'), 'node_modules', { recursive: true, verbatimSymlinks: true });
  const buildEnv = { ...env, PATH: join(root, 'node_modules/.bin') + ':' + env.PATH };
  const result = spawnSync('/bin/sh', ['-c', build], { env: buildEnv, stdio: 'ignore', timeout: 90000 });
  if (result.status !== 0) throw Error('Offline build failed');
  const home = '/tmp/dsh';
  const profile = join(home, 'profiles/preview');
  const target = join(profile, 'node_modules', pkg.name);
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(root, target);
  const manifest = { name: 'dsh-profile-preview', private: true, dependencies: { [pkg.name]: 'file:' + root },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', pkg.name] } } };
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest));
  for (const file of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, file), '[]\n');
  const child = spawn(process.execPath, [join(cache, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
    '--profile', 'preview', '--host', '127.0.0.1', '--no-open', '--port', '5173'], {
    cwd: cache, env: { ...env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  // Keep the ephemeral launch token in this pod. Never write it to the
  // workspace, stdout, task command, evidence or control plane.
  let pending = '';
  child.stdout.on('data', chunk => {
    if (pending === undefined) return;
    pending = (pending + chunk).slice(-4096);
    const match = pending.match(/dsh web: http:\/\/127\.0\.0\.1:5173\/\?token=([\w-]{16,256})(?:\s|$)/);
    if (!match) return;
    pending = undefined;
    const broker = createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== '/launch' || req.headers.host !== '127.0.0.1:5174') return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(match[1]);
      broker.close();
    }).listen(5174, '127.0.0.1');
    child.once('exit', () => broker.close());
  });
  child.on('exit', () => { process.exitCode = 1; });
}

export function launch(mode) {
  mkdirSync(env.HOME, { recursive: true });
  const cache = selectPack(mode);
  if (mode === 'dsh') return webHost(cache);
  const child = spawn('/usr/bin/python3', ['-IB', '/opt/starmate/asgi.py', join(cache, 'lib')], {
    env: { ...env, DATABASE_URL: 'sqlite+aiosqlite:////tmp/preview.db', ENVIRONMENT: 'test' }, stdio: 'ignore',
  });
  child.on('exit', () => { process.exitCode = 1; });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , command, mode, cwd] = process.argv;
  if (command === 'inputs') process.stdout.write(JSON.stringify(dependencyInputs(mode, cwd)));
  else if (command === 'check') {
    try { selectPack(mode); } catch { process.exitCode = 78; }
  } else process.exitCode = 64;
}
