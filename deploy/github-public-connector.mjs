import { createServer } from 'node:http';
import { once } from 'node:events';

const port = Number(process.env.PORT || 4011);
const token = String(process.env.CONNECTOR_TOKEN || '');
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('connector token invalid');
const maxBody = 2 * 1024 * 1024;
const maxResponse = 128 * 1024 * 1024;
const upstreamTimeout = 15 * 60_000;
const githubHeaders = { accept: 'application/vnd.github+json', 'user-agent': 'starmeta-public-github-connector' };

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function unauthorized(res) { json(res, 401, { error: 'connector_auth_required' }); }
function bad(res) { json(res, 400, { error: 'invalid_public_repository' }); }

function repoFrom(req) {
  const match = /^\/github\/public\/([^/]+)\/([^/]+)(?:\/|$)/.exec(new URL(req.url, 'http://connector').pathname);
  if (!match || !/^[A-Za-z0-9_.-]+$/.test(match[1]) || !/^[A-Za-z0-9_.-]+$/.test(match[2])) return;
  if (match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') return;
  return { owner: match[1], repo: match[2], name: match[1] + '/' + match[2] };
}

async function readJson(url) {
  const response = await fetch(url, { headers: githubHeaders, redirect: 'error', signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error('github api request failed');
  return response.json();
}

async function head(name) {
  const api = 'https://api.github.com/repos/' + name;
  const repo = await readJson(api);
  if (repo?.full_name?.toLowerCase() !== name.toLowerCase() || repo.private === true || repo.visibility !== 'public' ||
      !Number.isSafeInteger(repo.id) || repo.id <= 0 || !Number.isSafeInteger(repo.size) || repo.size < 0 || repo.size > 65536 ||
      typeof repo.default_branch !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(repo.default_branch) ||
      repo.default_branch.includes('..') || repo.default_branch.includes('//') || repo.default_branch.endsWith('/') || repo.default_branch.endsWith('.')) {
    throw new Error('repository not public');
  }
  const branch = await readJson(api + '/branches/' + encodeURIComponent(repo.default_branch));
  const sha = branch?.commit?.sha;
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('default branch unavailable');
  return { repository: name, branch: repo.default_branch, sha, providerId: repo.id };
}

function check(req, res) {
  if (req.method === 'GET' && new URL(req.url, 'http://connector').pathname === '/healthz') {
    json(res, 200, { ok: true });
    return true;
  }
  if (req.headers.authorization !== 'Bearer ' + token) {
    unauthorized(res);
    return true;
  }
  return false;
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new Error('request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function readGitResponse(req, url, method, payload) {
  const caller = new AbortController();
  const close = () => caller.abort();
  req.once('aborted', close);
  try {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const headers = method === 'POST' ? { 'content-type': 'application/x-git-upload-pack-request' } : {};
        // Deliberately omit Git-Protocol. GitHub then serves protocol v0, which is
        // reliable on the dedicated egress and still supports a complete clone.
        const response = await fetch(url, {
          method,
          headers,
          body: method === 'POST' ? payload : undefined,
          redirect: 'error',
          signal: AbortSignal.any([caller.signal, AbortSignal.timeout(upstreamTimeout)]),
        });
        const contentType = method === 'GET' ? 'application/x-git-upload-pack-advertisement' : 'application/x-git-upload-pack-result';
        if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== contentType) {
          throw new Error('git upstream failed');
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > maxResponse) throw new Error('git response too large');
        return { contentType, bytes };
      } catch (error) {
        lastError = error;
        if (caller.signal.aborted || attempt === 3) throw error;
        await sleep(attempt * 1000);
      }
    }
    throw lastError ?? new Error('git upstream failed');
  } finally {
    req.off('aborted', close);
  }
}

async function sendGitResponse(req, res, url, method, payload) {
  try {
    const { contentType, bytes } = await readGitResponse(req, url, method, payload);
    res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store', 'content-length': bytes.length });
    res.end(bytes);
  } catch (error) {
    if (!res.headersSent) json(res, 502, { error: 'github_connector_upstream_failed' });
    else res.destroy(error instanceof Error ? error : undefined);
  }
}

const server = createServer(async (req, res) => {
  try {
    if (check(req, res)) return;
    const url = new URL(req.url, 'http://connector');
    const info = repoFrom(req);
    if (!info) return bad(res);
    if (url.pathname === `/github/public/${info.owner}/${info.repo}/head` && req.method === 'GET') {
      return json(res, 200, await head(info.name));
    }
    const gitBase = `/github/public/${info.owner}/${info.repo}/git`;
    if (url.pathname === gitBase + '/info/refs' && req.method === 'GET' && url.searchParams.get('service') === 'git-upload-pack') {
      return sendGitResponse(req, res, `https://github.com/${info.name}.git/info/refs?service=git-upload-pack`, 'GET');
    }
    if (url.pathname === gitBase + '/git-upload-pack' && req.method === 'POST') {
      return sendGitResponse(req, res, `https://github.com/${info.name}.git/git-upload-pack`, 'POST', await body(req));
    }
    return json(res, 404, { error: 'not_found' });
  } catch {
    if (!res.headersSent) json(res, 502, { error: 'github_connector_upstream_failed' });
    else res.destroy();
  }
});

server.listen(port, '0.0.0.0');
await once(server, 'listening');
process.stdout.write(`GitHub public connector listening on ${port}\n`);
