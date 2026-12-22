import { personalRepositoryAddress } from '@starmeta-ai/contracts/rd';
import { verifyPublic } from './personal-project';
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

  const uploadPack = async (req: FastifyRequest, reply: FastifyReply, advertise: boolean, anonymous?: string) => {
    const headers: Record<string, string> = {};
    if (anonymous === undefined) {
      const { token } = await access.readAccess();
      headers.authorization = 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64');
    }
    const remote = anonymous === undefined ? git : 'https://github.com/' + anonymous + '.git';
    if (!advertise) headers['content-type'] = uploadPackRequest;
    if (req.headers['git-protocol'] === 'version=2') headers['git-protocol'] = 'version=2';
    const abort = new AbortController();
    req.raw.once('aborted', () => abort.abort());
    const contentType = advertise ? uploadPackAdvertisement : uploadPackResult;
    const url = remote + (advertise ? '/info/refs?service=git-upload-pack' : '/git-upload-pack');
    let body: Buffer | undefined;
    let lastError: unknown;
    // A large Git pack can be interrupted by the dedicated NAT path. Buffer each
    // upstream response before replying so an incomplete body is retried from a
    // clean upload-pack request instead of being forwarded as a partial clone.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await upstream(url, {
          method: advertise ? 'GET' : 'POST', headers,
          ...(advertise ? {} : { body: new Uint8Array(req.body as Buffer) }),
          redirect: 'error',
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(githubCheckoutTimeoutMs)]),
        });
        if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== contentType) {
          throw new Error('GitHub checkout request failed');
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 128 * 1024 * 1024) throw new Error('GitHub checkout response too large');
        body = bytes;
        break;
      } catch (error) {
        lastError = error;
        if (abort.signal.aborted || attempt === 3) throw error;
        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
      }
    }
    if (!body) throw lastError ?? new Error('GitHub checkout request failed');
    return reply.type(contentType).header('Cache-Control', 'no-store').send(body);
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
  // Public Git is deliberately separate from the single-repository App. Neither
  // the inbound service token nor any caller headers are forwarded to GitHub.
  const publicName = (req: FastifyRequest) => {
    const { owner, repo } = req.params as { owner: string; repo: string };
    const name = owner + '/' + repo;
    if (!owner || !repo || personalRepositoryAddress('https://github.com/' + name, null)?.repository !== name)
      throw new Error('invalid public repository');
    return name;
  };
  const path = '/github/public/:owner/:repo';
  app.get(path + '/head', async req => verifyPublic(upstream, publicName(req)));
  app.get(path + '/git/info/refs', (req, reply) => {
    if ((req.query as { service?: string }).service !== 'git-upload-pack') return reply.code(404).send();
    return uploadPack(req, reply, true, publicName(req));
  });
  app.post(path + '/git/git-upload-pack', (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send();
    return uploadPack(req, reply, false, publicName(req));
  });
  return app;
}
