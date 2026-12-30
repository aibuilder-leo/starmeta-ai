import { StudioConfig } from './desktop/studio';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openServer, publisherFromEnv, runtimeFromEnv } from './boot';
import { DshCodingRuntime, modelConfigFromEnv, type DshModelConfig } from './dsh-coding';
import { DshChatRuntime } from './chat/runtime';
import { knowledgeClientFromEnv, type KnowledgeSearchClient } from './knowledge/agentkit';
import { createWritableP1 } from './p1/writable';
import { p1AuthConfigFromEnv } from './p1/preview-auth-config';
import { existingProjectOwnersFromEnv, projectAdminsFromEnv } from './p1/project-admin';
import { allowedOriginsFromEnv, isLoopbackHost, serviceTokenFromEnv } from './startup-guard';
import { repositoryOptionsFromEnv } from './repositories/connections';
import { officialWpsClientFromEnv } from './wps-official';
import { wpsGatewayFromEnv } from './wps-gateway-client';
import { autoTeamMembershipFromEnv } from './p1/auto-team-membership';
import { kstaffFromEnv } from './kstaff-client';

const env = process.env;
// Only the enterprise control plane uses the reporting credential. Never inherit it in a worker.
const kstaff = env.STARMATE_P1_MODE === 'writable' && env.STARMATE_RUNTIME === 'dsh' ? kstaffFromEnv(env) : undefined;
delete env.KSTAFF_REPORT_TOKEN;
delete env.KSTAFF_BASE_URL;
delete env.STARMATE_KSTAFF_BINDINGS;
delete env.STARMATE_KSTAFF_PRODUCT;
const dataDir = resolve(env.STARMATE_DATA_DIR || '.local/rd-data');
const host = env.STARMATE_HOST || '127.0.0.1';
const port = Number(env.STARMATE_PORT || env.PORT || 4010);
const defaultStaticDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');
const staticDir = env.STARMATE_STATIC_DIR ? resolve(env.STARMATE_STATIC_DIR) : (existsSync(join(defaultStaticDir, 'index.html')) ? defaultStaticDir : undefined);

let modelConfig: DshModelConfig | undefined;
if (env.STARMATE_RUNTIME === 'dsh') {
  try {
    modelConfig = modelConfigFromEnv(env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'DSH 模型配置不完整'}\n`);
    process.exit(1);
  }
}

if (env.STARMATE_STUDIO_PILOT_FILE && !modelConfig) throw new Error('Studio 桌面试点必须启用实际 DSH 模型');
let authToken: string;
let allowedOrigins: string[];
let wpsClient: ReturnType<typeof officialWpsClientFromEnv>;
let wpsPilot: ReturnType<typeof wpsGatewayFromEnv>;
try {
  wpsPilot = wpsGatewayFromEnv(env);
  if (!wpsPilot) wpsClient = officialWpsClientFromEnv(env);
  authToken = serviceTokenFromEnv(env, host, env.STARMATE_P1_MODE === 'writable');
  allowedOrigins = allowedOriginsFromEnv(env);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : '访问边界配置无效'}\n`);
  process.exit(1);
}

mkdirSync(dataDir, { recursive: true });
let knowledgeClient: KnowledgeSearchClient;
try {
  knowledgeClient = knowledgeClientFromEnv(env);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : '知识库检索配置无效'}\n`);
  process.exit(1);
}
const wired = publisherFromEnv(env);
if (env.STARMATE_P1_MODE && env.STARMATE_P1_MODE !== 'writable') throw new Error('Invalid STARMATE_P1_MODE');
const p1Auth = env.STARMATE_P1_MODE === 'writable' ? p1AuthConfigFromEnv(env, 'writable') : undefined;
const existingProjectOwners = p1Auth ? existingProjectOwnersFromEnv(env) : [];
const p1 = env.STARMATE_P1_MODE === 'writable'
  ? createWritableP1(dataDir, { ...p1Auth!, platformAdmins: projectAdminsFromEnv(env),
    existingProjectOwners, growthEnabled: env.STARMATE_P1_DISABLE_GROWTH !== '1', wps: wpsPilot ?? wpsClient,
    autoTeamMembership: autoTeamMembershipFromEnv(env),
    ...(modelConfig ? { modelConfig } : {}) })
  : undefined;
const repositories = repositoryOptionsFromEnv(env, dataDir, p1Auth?.redirectUri.origin ?? `http://127.0.0.1:${port}`, !p1 && isLoopbackHost(host));
const ownerProject = env.STARMATE_GITHUB_CONNECTOR_OWNER_PROJECT?.trim();
const githubConnectorOwner = existingProjectOwners.find(claim => claim.projectId === ownerProject);
const githubConnectorAutoEnroll = env.STARMATE_GITHUB_CONNECTOR_AUTO_ENROLL !== '0';
if ((repositories.connector || ownerProject) && (!repositories.connector || (!githubConnectorOwner && githubConnectorAutoEnroll))) {
  throw new Error('GitHub 连接器需要配置预先登记的 OIDC 项目负责人');
}
const ezoneOwnerProject = env.STARMATE_EZONE_ENROLLMENT_OWNER_PROJECT?.trim();
const ezoneEnrollmentOwner = existingProjectOwners.find(claim => claim.projectId === ezoneOwnerProject);
if ((repositories.ezoneEnrollment || ezoneOwnerProject) && (!repositories.ezoneEnrollment || !ezoneEnrollmentOwner)) {
  throw new Error('Ezone 后台接入需要配置预先登记的 OIDC 项目负责人');
}
const pilot = env.STARMATE_STUDIO_PILOT_FILE
  ? StudioConfig.parse(JSON.parse(readFileSync(env.STARMATE_STUDIO_PILOT_FILE, 'utf8'))) : undefined;
const opened = openServer(dataDir, {
  kstaff,
  ...(p1 ? { p1 } : {}),
  authToken,
  allowedOrigins,
  ...(wpsClient ? { wpsClient } : {}),
  ...(wpsPilot ? { wpsPilot } : {}),
  backgroundTasks: true,
  baseBranch: env.STARMATE_PROJECT_BASE_BRANCH,
  projectName: env.STARMATE_PROJECT_NAME,
  runtime: modelConfig ? new DshCodingRuntime(modelConfig) : runtimeFromEnv(env),
  ...(modelConfig ? { chatRuntime: new DshChatRuntime(dataDir, modelConfig) } : {}),
  webCheckImage: env.STARMATE_WEB_CHECK_IMAGE?.trim(),
  ...(pilot && modelConfig ? { desktop: { config: pilot, model: modelConfig } } : {}),
  repositories,
  ...(githubConnectorOwner && githubConnectorAutoEnroll ? { githubConnectorOwner } : {}),
  ...(repositories.connector ? { githubConnectorAutoEnroll } : {}),
  ...(ezoneEnrollmentOwner ? { ezoneEnrollmentOwner } : {}),
  publisher: wired.publisher,
  knowledgeClient,
  projectRepo: env.STARMATE_PROJECT_REPO || null,
  testCommands: env.STARMATE_TEST_COMMANDS?.split(',').map((item) => item.trim()).filter(Boolean),
  view: wired.view,
  presetEmployee: true,
  ...(staticDir ? { staticDir } : {}),
  trustProxyUser: env.STARMATE_TRUST_PROXY_USER === '1',
  loopbackOnly: isLoopbackHost(host),
});

await opened.ready;
const listening = await opened.app.listen({ host, port });
if (process.send && host === '127.0.0.1' && port === 0) process.send({ port: Number(new URL(listening).port) });
process.stdout.write(`starmate-server http://${host}:${port} data=${dataDir} runtime=${wired.view.runtime} publisher=${wired.view.publisher}\n`);
process.stdout.write('工作台：启动 Web 后打开 http://127.0.0.1:5173/ 进入 v3 工作台。\n');

let stopping = false;
const shutdown = async () => { if (stopping) return; stopping = true; await opened.release(); process.exit(0); };
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
