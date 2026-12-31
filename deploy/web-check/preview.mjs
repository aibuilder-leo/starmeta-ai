// Runs only inside the disposable, egress-denied application container.
// The verifier has its own read-only image, temporary directory and process namespace.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const root = process.cwd();
const mode = process.argv[2];
const cache = '/app';
const regular = path => lstatSync(path, { throwIfNoEntry: false })?.isFile();
const equal = name => regular(name) && regular(join(cache, name)) &&
  readFileSync(name).equals(readFileSync(join(cache, name)));
function offlineModules() {
  if (!equal('pnpm-lock.yaml') || !equal('package.json')) return;
  for (const relative of ['.', ...['apps', 'packages'].flatMap(p => existsSync(join(cache, p)) ?
    readdirSync(join(cache, p)).map(dir => join(p, dir)) : [])]) {
    const source = join(cache, relative, 'node_modules');
    const target = join(relative, 'node_modules');
    if (!existsSync(source) || !equal(join(relative, 'package.json')) || existsSync(target) ||
        realpathSync(relative) !== resolve(relative)) continue;
    mkdirSync(target);
    for (const entry of readdirSync(source)) {
      const path = join(source, entry);
      const dest = join(target, entry);
      if (entry === '.pnpm') symlinkSync(path, dest);
      else cpSync(path, dest, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    }
  }
}

if (mode === 'static') {
  const index = process.argv[3] ?? 'index.html';
  if (index.length > 120 || index.includes('..') || !/^(?:[\w-][\w.-]*\/){0,6}index\.html$/.test(index))
    throw Error('Invalid static entry');
  const base = dirname(resolve(root, index));
  if (realpathSync(base) !== base || !regular(join(base, 'index.html'))) throw Error('Invalid static directory');
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
    '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };
  createServer((req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const file = join(base, path, path.endsWith('/') ? 'index.html' : '');
      const type = mime[extname(file)];
      if (req.method !== 'GET' || !type || path.split('/').some(p => p.startsWith('.')) ||
          !file.startsWith(base + sep) || realpathSync(file) !== file || !regular(file)) throw Error();
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      createReadStream(file).on('error', () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end(); }
  }).listen(5173, '127.0.0.1');
} else if (mode === 'dev') {
  offlineModules();
  const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts.dev;
  const child = spawn('/bin/sh', ['-c', script], { stdio: 'ignore', env: {
    HOME: '/tmp', LANG: 'C.UTF-8', PATH: root + '/node_modules/.bin:/usr/local/bin:/usr/bin:/bin',
    HOST: '127.0.0.1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: root,
  } });
  child.on('exit', () => process.exitCode = 1);
} else {
  const { launch } = await import('./runtime.mjs');
  launch(mode);
}
