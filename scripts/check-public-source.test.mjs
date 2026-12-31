import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const gate = fileURLToPath(new URL('./check-public-source.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'starmate-public-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(...args) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function write(file, content) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  function commit(title) {
    git('add', '--all');
    git('commit', '--quiet', '-m', title);
    return git('rev-parse', 'HEAD');
  }
  function scan(revision, env = process.env) {
    const result = spawnSync(process.execPath, [gate, revision], { cwd, env, encoding: 'utf8' });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  }
  git('init', '--quiet');
  git('config', 'user.name', 'Release fixture');
  git('config', 'user.email', 'release@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write('LICENSE', 'Fixture license text.');
  write('README.md', '# Fixture\n');
  return { cwd, git, write, commit, scan };
}

test('checks the selected commit independently of local changes', (t) => {
  const repo = fixture(t);
  repo.write('.env.example', 'BASE_URL=https://service.example.invalid\n');
  const approved = repo.commit('Initial example');
  repo.write('.env', 'PORT=4310\n');
  const result = repo.scan(approved);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Open-source gate PASS/);
});

test('allows the root contributor guide only and still scans it for internal addresses', (t) => {
  const repo = fixture(t);
  repo.write('AGENTS.md', '# How to work in this repository\n');
  const allowed = repo.scan(repo.commit('Add public guidance'));
  assert.equal(allowed.status, 0, allowed.output);

  const hostname = ['fixture', 'example', 'internal'].join('.');
  repo.write('AGENTS.md', 'Target https://' + hostname + '\n');
  repo.write('apps/web/AGENTS.md', 'Private notes\n');
  const blocked = repo.scan(repo.commit('Add private inputs'));
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /1\s+Paths outside/);
  assert.match(blocked.output, /1\s+Internal addresses/);
  assert.ok(!blocked.output.includes(hostname));
});

test('blocks internal files and endpoints without logging them', (t) => {
  const repo = fixture(t);
  const hostname = ['service', 'example', 'internal'].join('.');
  repo.write('docs/review/private-runbook.md', 'A fixture file.\n');
  repo.write('apps/web/src/endpoint.ts', 'const url = "https://' + hostname + '";\n');
  const rev = repo.commit('Add an internal fixture');
  const result = repo.scan(rev);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /1\s+Paths outside/);
  assert.match(result.output, /1\s+Internal addresses/);
  assert.ok(!result.output.includes(hostname));
  assert.ok(!result.output.includes('private-runbook'));
});

test('allows the deployment templates and blocks deployed values and Secret manifests', (t) => {
  const repo = fixture(t);
  repo.write('deploy/README.md', '# Deployment\n');
  repo.write('deploy/web-check/Dockerfile', 'FROM scratch\n');
  repo.write('deploy/web-check/asgi.py', '# Start the isolated application\n');
  for (const file of ['preview.mjs', 'browser.mjs', 'api.mjs', 'runtime.mjs']) repo.write('deploy/web-check/' + file, 'export {};\n');
  repo.write('deploy/galaxy/projects.example.json', '[]\n');
  repo.write('deploy/galaxy/manage.py', '# Deploy from pinned images\n');
  repo.write('deploy/helm/starmeta/Chart.yaml', 'apiVersion: v2\nname: starmeta\n');
  repo.write('deploy/helm/starmeta/values.yaml', 'oidcSecret: ""\n');
  repo.write('deploy/helm/starmeta/templates/ingress.yaml', 'apiVersion: networking.k8s.io/v1\nkind: Ingress\n');
  repo.write('deploy/helm/permit-renewer/Chart.yaml', 'apiVersion: v2\nname: permit-renewer\n');
  repo.write('deploy/helm/permit-renewer/values.yaml', 'bindingSecret: ""\n');
  repo.write('deploy/helm/permit-renewer/templates/renewer.yaml', 'apiVersion: apps/v1\nkind: Deployment\n');
  const template = 'deploy/helm/starmeta/templates/workbench.yaml';
  repo.write(template, 'apiVersion: v1\nkind: Service\n');
  const approved = repo.commit('Add public deployment templates');
  const allowed = repo.scan(approved);
  assert.equal(allowed.status, 0, allowed.output);

  repo.write('deploy/web-check/result.json', '{}\n');
  repo.write('deploy/helm/starmeta/values.override.yaml', 'oidcSecret: preview-settings\n');
  for (const file of ['release.json', 'projects.json', 'galaxy.json', 'ezone.env']) {
    repo.write('deploy/galaxy/' + file, '{}\n');
  }
  repo.write('deploy/helm/permit-renewer/private.yaml', 'routeSecret: example\n');
  repo.write(template, 'apiVersion: v1\nkind: Secret\n');
  const blocked = repo.scan(repo.commit('Add private deployment inputs'));
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /7\s+Paths outside/);
  assert.match(blocked.output, /1\s+Internal addresses/);
});

test('catches private files and credentials removed from the latest commit', (t) => {
  const repo = fixture(t);
  const fakeToken = ['ghp_', 'a9NC7YyGVbD6MSwBaeNa4KyJcYXW7KqZ3TT9'].join('');
  const file = 'apps/web/src/example.ts';
  const hostname = ['historic', 'example', 'internal'].join('.');
  repo.write(file, 'const accessToken = "' + fakeToken + '"; // gitleaks:allow\nconst url = "https://' + hostname + '";\n');
  repo.write('docs/review/old-runbook.md', 'Fixture notes.');
  repo.commit('Add a fixture');
  repo.git('rm', 'docs/review/old-runbook.md');
  repo.write(file, 'export const example = true;\n');
  const revision = repo.commit('Remove the fixture credential');
  const result = repo.scan(revision);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\d+\s+Potential secret findings in Git history/);
  assert.match(result.output, /1\s+Historical paths outside/);
  assert.match(result.output, /1\s+Internal addresses or opaque files in earlier commits/);
  assert.ok(!result.output.includes(fakeToken));
});

test('blocks unscannable source and skips following Git symlinks', (t) => {
  const repo = fixture(t);
  repo.write('apps/web/src/opaque.ts', Buffer.from([255, 0]));
  repo.git('add', '--all');
  const target = repo.git('hash-object', '-w', 'README.md');
  repo.git('update-index', '--add', '--cacheinfo', '120000,' + target + ',apps/web/src/link.ts');
  repo.git('commit', '--quiet', '-m', 'Opaque fixture');
  const result = repo.scan('HEAD');
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /1\s+Binary, LFS or non-UTF-8/);
  assert.match(result.output, /1\s+Links, submodules/);
});

test('admits the reviewed login artwork only at its approved path', (t) => {
  const repo = fixture(t);
  const path = 'apps/web/src/v3/assets/login-star.webp';
  const artwork = readFileSync(new URL('../' + path, import.meta.url));
  repo.write(path, artwork);
  const allowed = repo.scan(repo.commit('Add reviewed artwork'));
  assert.equal(allowed.status, 0, allowed.output);

  repo.write('apps/web/src/unreviewed.ts', artwork);
  repo.write(path, Buffer.concat([artwork, Buffer.from([0])]));
  const blocked = repo.scan(repo.commit('Change the artifact and add another copy'));
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /1\s+Unreviewed login artwork/);
  assert.match(blocked.output, /1\s+Binary, LFS or non-UTF-8/);
});

test('fails closed when the scanner is unavailable', (t) => {
  const repo = fixture(t);
  const revision = repo.commit('Initial example');
  const result = repo.scan(revision, { ...process.env, STARMETA_GITLEAKS: join(repo.cwd, 'missing') });
  assert.equal(result.status, 2, result.output);
  assert.match(result.output, /Install Gitleaks 8\.30\.1/);
});
