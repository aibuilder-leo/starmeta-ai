import { githubAppFromEnv } from './github-app';
import { buildGithubConnectorWorker } from './repositories/github-connector-worker';

if (process.env.GITHUB_BASE_URL && process.env.GITHUB_BASE_URL !== 'https://api.github.com') {
  throw new Error('GitHub 连接器仅支持官方 GitHub API');
}
const access = githubAppFromEnv(process.env);
if (!access) throw new Error('GitHub 连接器需要单仓 GitHub App 配置');
const app = buildGithubConnectorWorker(access, process.env.STARMATE_GITHUB_CONNECTOR_TOKEN ?? '');
await app.listen({ host: '0.0.0.0', port: 4011 });
process.stdout.write('GitHub repository connector listening on port 4011\n');

const shutdown = async () => { await app.close(); process.exit(0); };
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
