import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { secretMatches } from '../gitlab-inbound';
import { connectorIssueQuery, githubCheckoutTimeoutMs, githubItems, githubRepository } from './github-connector';

interface GithubConnectorAccess {
  repo: string;
  readAccess(): Promise<{ token: string; installationId: number }>;
}

const uploadPackRequest = 'application/x-git-upload-pack-request';
const uploadPackResult = 'application/x-git-upload-pack-result';
const uploadPackAdvertisement = 'application/x-git-upload-pack-advertisement';

export function buildGithubConnectorWorker(access: GithubConnectorAccess, secret: string, upstream = fetch) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('GitHub 连接器需要独立的内部访问密钥');
  const repositoryPath = access.repo.split('/').map(encodeURIComponent).join('/');
  const api = 'https://api.github.com/repos/' + repositoryPath;
  const git = 'https://github.com/' + repositoryPath + '.git';
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  app.addContentTypeParser(uploadPackRequest, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.addHook('onRequest', (req, reply, done) => {
    if (req.routeOptions.url !== '/healthz' && !secretMatches(req.headers.authorization ?? '', 'Bearer ' + secret)) {
      void reply.code(401).send({ error: 'connector_auth_required' });
      return;
    }
    done();
  });
  app.setErrorHandler((_error, _request, reply) => {
    void reply.code(502).send({ error: 'github_connector_upstream_failed' });
  });
  app.get('/healthz', () => ({ ok: true }));

  const githubJson = async (url: string, token: string): Promise<unknown> => {
    const response = await upstream(url, {
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(12_000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('GitHub API request failed');
    return await response.json() as unknown;
  };

  app.get('/github/repository', async () => {
    const { token, installationId } = await access.readAccess();
    const repository = githubRepository.parse(await githubJson(api, token));
    if (repository.full_name.toLowerCase() !== access.repo.toLowerCase()) throw new Error('GitHub repository mismatch');
    return { ...repository, installation_id: installationId };
  });
  app.get('/github/issues', async (req, reply) => {
    const input = connectorIssueQuery.safeParse(req.query);
    if (!input.success) return reply.code(400).send({ error: 'invalid_issue_query' });
    const { installation, since, page } = input.data;
    const { token, installationId } = await access.readAccess();
    if (installation !== installationId) return reply.code(409).send({ error: 'github_installation_changed' });
    const query = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'asc', per_page: '100', since, page: String(page) });
    return githubItems.parse(await githubJson(api + '/issues?' + query, token));
  });

  const uploadPack = async (req: FastifyRequest, reply: FastifyReply, advertise: boolean) => {
    const { token } = await access.readAccess();
    const headers: Record<string, string> = { authorization: 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64') };
    if (!advertise) headers['content-type'] = uploadPackRequest;
    if (req.headers['git-protocol'] === 'version=2') headers['git-protocol'] = 'version=2';
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    const response = await upstream(git + (advertise ? '/info/refs?service=git-upload-pack' : '/git-upload-pack'), {
      method: advertise ? 'GET' : 'POST', headers,
      ...(advertise ? {} : { body: new Uint8Array(req.body as Buffer) }),
      redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(githubCheckoutTimeoutMs)]),
    });
    const contentType = advertise ? uploadPackAdvertisement : uploadPackResult;
    if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== contentType) {
      throw new Error('GitHub checkout request failed');
    }
    return reply.type(contentType).header('Cache-Control', 'no-store')
      .send(Readable.fromWeb(response.body as ReadableStream<Uint8Array>));
  };

  app.get('/github/git/info/refs', (req, reply) => {
    const query = req.query as { service?: string };
    if (query.service !== 'git-upload-pack') return reply.code(404).send();
    return uploadPack(req, reply, true);
  });
  app.post('/github/git/git-upload-pack', (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send();
    return uploadPack(req, reply, false);
  });
  return app;
}
