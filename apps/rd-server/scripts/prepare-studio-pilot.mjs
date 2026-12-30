import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// A trusted operator provisions the Mac once. No checkout, installation,
// credential lookup, app registration or modification of the supplied app.
const { values } = parseArgs({ options: {
  isolated: { type: 'boolean' }, studio: { type: 'string' }, electron: { type: 'string' },
  dependencies: { type: 'string' }, base: { type: 'string' }, out: { type: 'string' },
  project: { type: 'string', default: 'prj_demo' },
} });
if (!values.isolated || !values.studio || !values.electron || !values.dependencies || !values.out || !/^[a-f0-9]{40}$/.test(values.base ?? '')) {
  throw Error('Expected --isolated --studio <Studio.app> --electron <Electron.app> --dependencies <Studio source> --base <full pinned SHA> --out <new directory> [--project <id>]');
}
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('Requires an isolated Apple Silicon Mac');
const studio = realpathSync(values.studio);
const electron = realpathSync(values.electron);
const modules = realpathSync(join(values.dependencies, 'node_modules'));
const output = resolve(values.out);
const asar = createRequire(join(modules, '..', 'package.json'))('@electron/asar');
const source = join(studio, 'Contents/Resources');
const archive = join(source, 'app.asar');
const host = join('dsh', 'node_modules/@kingsoftcloud/agentkit-studio');
const pin = JSON.parse(asar.extractFile(archive, join(host, 'dsh-pin.json')).toString('utf8'));
const version = file => JSON.parse(readFileSync(file, 'utf8')).version;
if (pin.version !== '0.4.0-rc.1' || version(join(modules, '@deepseek-ai/dsh-util-values/package.json')) !== pin.version)
  throw Error('Expected Studio and build modules for DSH 0.4.0-rc.1');
const shell = join(electron, 'Contents/MacOS/Electron');
const macVersion = path => execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleVersion', 'raw', '-o', '-', path], { encoding: 'utf8' }).trim();
const framework = 'Contents/Frameworks/Electron Framework.framework/Resources/Info.plist';
const shellVersion = macVersion(join(electron, framework));
const studioVersion = macVersion(join(studio, framework));
if (!existsSync(shell) || shellVersion.split('.')[0] !== studioVersion.split('.')[0])
  throw Error('Expected a development Electron shell of the same major version');
console.log('Studio Electron', studioVersion, 'development Electron', shellVersion);
if (!existsSync(join(source, 'runtime/primary-runtime'))) throw Error('Missing primary runtime');
mkdirSync(output, { mode: 0o700 });
const app = join(output, 'Studio.app');
const resources = join(app, 'Contents/Resources');
const clone = (from, to) => execFileSync('/bin/cp', ['-cR', from, to]);
clone(electron, app);
clone(join(source, 'runtime'), join(resources, 'runtime'));
asar.extractAll(archive, join(resources, 'app'));
const config = { projectId: values.project, baseSha: values.base, app, modules, isolated: true };
const file = join(output, 'pilot.json');
writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(file);
