import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { GithubPublisher } from '../publisher';

// A deployment can keep GitHub credentials in a separate process. The socket
// and the project/repository pairing are supplied by the operator, never a chat.
const binding = z.strictObject({
  projectId: z.string().trim().min(1).max(160),
  repository: z.string().regex(/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/u)
    .refine(value => !['.', '..'].includes(value.split('/')[1]!)),
  socketPath: z.string().max(103).refine(value => isAbsolute(value) && !value.includes('\0')),
});
export type GithubDeliveryBinding = z.infer<typeof binding>;

export function readGithubDeliveryBinding(file: string): GithubDeliveryBinding {
  if (!isAbsolute(file)) throw Error('请使用 GitHub 发布代理配置的绝对路径');
  return binding.parse(JSON.parse(readFileSync(file, 'utf8')));
}

function exchange(config: GithubDeliveryBinding, payload: object, signal: AbortSignal) {
  return new Promise<Response>((resolve, reject) => {
    const outgoing = request({ socketPath: config.socketPath, method: 'POST', path: '/github', signal,
      headers: { 'content-type': 'application/json' }, agent: false }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) response.destroy(Error('GitHub 发布代理响应过大'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const status = response.statusCode;
        if (!status || status < 200 || status >= 600) return reject(Error('GitHub 发布代理响应无效'));
        resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status }));
      });
    });
    outgoing.on('error', reject);
    outgoing.end(JSON.stringify({ projectId: config.projectId, repository: config.repository, ...payload }));
  });
}

export function brokeredGithubPublisher(config: GithubDeliveryBinding) {
  const repo = config.repository, prefix = 'https://api.github.com/repos/' + repo + '/';
  return new GithubPublisher({
    repo, httpRemote: 'https://github.com/' + repo + '.git',
    // This transport forwards no authorization headers. The broker authenticates
    // locally and must verify the project, candidate and branch before any write.
    token: '',
    fetchImpl: async (input, init) => {
      const url = String(input), path = url.slice(prefix.length);
      const method = init?.method ?? 'GET';
      if (!url.startsWith(prefix) || !(
        (method === 'GET' && /^(?:pulls\?|pulls\/\d+$|git\/ref\/heads\/starmate\/)/u.test(path)) ||
        (method === 'POST' && path === 'pulls') ||
        (method === 'PATCH' && /^pulls\/\d+$/u.test(path))
      )) throw Error('不支持的 GitHub 发布操作');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      return exchange(config, { operation: 'api', method, path, body }, init?.signal ?? AbortSignal.timeout(30_000));
    },
    pushImpl: async req => {
      const timeout = AbortSignal.timeout(90_000);
      const response = await exchange(config, { operation: 'push', taskId: req.taskId, branch: req.branch, sha: req.sha },
        req.signal ? AbortSignal.any([req.signal, timeout]) : timeout);
      if (!response.ok) throw Error('发布代理未确认推送');
    },
  });
}
