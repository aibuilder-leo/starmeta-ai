/**
 * F1 真实闭环预检：汇总模型、GitHub、Pod 沙箱与企业登录的配置检查，只发只读请求。
 * 输出每项通过与否，不输出令牌和完整地址。退出码：0 全部通过；1 有检查未通过；2 配置缺失或未授权。
 *   node --env-file=.local/deploy/real-loop.env --import tsx apps/rd-server/scripts/real-closed-loop-preflight.ts
 */
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { githubPreflight } from './github-preflight';
import { p1AuthConfigFromEnv } from '../src/p1/preview-auth-config';

export interface PreflightCheck { id: string; passed: boolean; detail?: string }

const present = (env: NodeJS.ProcessEnv, names: string[]) => names.filter((name) => !env[name]?.trim());

function originOf(repoPath: string): string | undefined {
  try { return execFileSync('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); }
  catch { return undefined; }
}

function normalizeRemote(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  return value.trim().toLowerCase().replace(/\.git$/, '').replace(/\/$/, '').replace(/^https?:\/\/[^@/]*@/, 'https://');
}

export function deliveryBranch(env: NodeJS.ProcessEnv): { branch?: string; ambiguous?: true } {
  const fallback = env.STARMATE_PROJECT_BASE_BRANCH?.trim() || env.GITHUB_BASE_BRANCH?.trim() || undefined;
  const file = join(env.STARMATE_DATA_DIR?.trim() || '.local/rd-data', 'starmate.sqlite');
  if (!existsSync(file)) return fallback ? { branch: fallback } : {};
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // 只看指向目标 GitHub 仓库的项目：显式登记的 GitHub 仓库标识，或启动时挂载、origin 与发布远端一致的项目。
    const repo = env.GITHUB_REPO?.trim().toLowerCase() ?? '';
    const remote = normalizeRemote(env.GITHUB_HTTP_REMOTE);
    const rows = db.prepare(`SELECT base_branch AS branch, repo_path AS repoPath, json_extract(settings_json, '$.codeHostKind') AS host,
      lower(json_extract(settings_json, '$.remoteProjectRef')) AS ref FROM projects`).all() as Array<{ branch: string; repoPath: string; host: string | null; ref: string | null }>;
    // 显式登记优先；企业可写模式只认显式登记（与发布端规则一致），按 origin 匹配只用于非企业模式的挂载项目。
    const registered = rows.filter((row) => row.host === 'github' && row.ref === repo);
    const matches = registered.length || env.STARMATE_P1_MODE === 'writable' ? registered
      : rows.filter((row) => !row.ref && Boolean(remote) && normalizeRemote(originOf(row.repoPath)) === remote);
    const branches = [...new Set(matches.map((row) => row.branch))];
    if (branches.length > 1) return { ambiguous: true };
    return branches[0] ? { branch: branches[0] } : fallback ? { branch: fallback } : {};
  } finally { db.close(); }
}

export async function realLoopPreflight(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): Promise<{ code: 0 | 1 | 2; checks: PreflightCheck[] }> {
  const checks: PreflightCheck[] = [];
  const missing = (id: string, names: string[]) => {
    const absent = present(env, names);
    checks.push({ id, passed: absent.length === 0, ...(absent.length ? { detail: '缺少 ' + absent.join('、') } : {}) });
    return absent.length === 0;
  };
  const authorized = env.STARMATE_REAL_LOOP_AUTHORIZED === '1';
  checks.push({ id: 'operator_authorization', passed: authorized, ...(authorized ? {} : { detail: '需要设置 STARMATE_REAL_LOOP_AUTHORIZED=1 表示已获现场授权' }) });

  if (missing('model_configuration', ['STARMATE_MODEL_BASE_URL', 'STARMATE_MODEL_NAME']) && authorized) {
    try {
      const url = new URL(env.STARMATE_MODEL_BASE_URL!.trim().replace(/\/$/, '') + '/models');
      const response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: env.STARMATE_MODEL_API_KEY ? { Authorization: 'Bearer ' + env.STARMATE_MODEL_API_KEY } : {} });
      checks.push({ id: 'model_route_reachable', passed: response.ok, detail: 'HTTP ' + response.status });
    } catch { checks.push({ id: 'model_route_reachable', passed: false, detail: '无法连接模型路由' }); }
  }

  const github = missing('github_configuration', ['GITHUB_REPO', 'GITHUB_TOKEN', 'GITHUB_HTTP_REMOTE']);
  checks.push({ id: 'read_only_team_review', passed: env.STARMATE_COLLABORATION === '1' });
  checks.push({ id: 'github_publisher_selected', passed: env.STARMATE_PUBLISHER === 'github', ...(env.STARMATE_PUBLISHER === 'github' ? {} : { detail: 'STARMATE_PUBLISHER 应为 github' }) });
  if (github && authorized) {
    // 检查服务实际使用的交付目标：已有数据目录时读取已登记项目的基线（只读）；只有新数据目录才用启动默认值。
    const target = deliveryBranch(env);
    if (target.ambiguous) checks.push({ id: 'github_delivery_branch_known', passed: false, detail: '已登记项目的基线分支不一致，请指定项目后再检查' });
    const branch = target.branch;
    for (const check of await githubPreflight({ repo: env.GITHUB_REPO!.trim(), token: env.GITHUB_TOKEN!.trim(),
      ...(branch ? { branch } : {}), ...(env.GITHUB_BASE_URL?.trim() ? { baseUrl: env.GITHUB_BASE_URL.trim() } : {}), fetchImpl })) {
      checks.push({ id: 'github_' + check.id, passed: check.passed });
    }
  }

  if (missing('pod_sandbox_configuration', ['STARMATE_K8S_API_URL', 'STARMATE_K8S_SANDBOX_NAMESPACE', 'STARMATE_K8S_SANDBOX_IMAGE', 'STARMATE_K8S_SANDBOX_SERVICE_ACCOUNT'])) {
    checks.push({ id: 'pod_sandbox_credentials', passed: Boolean(env.STARMATE_K8S_TOKEN?.trim() || env.STARMATE_K8S_TOKEN_FILE?.trim()) });
    checks.push({ id: 'pod_sandbox_image_pinned', passed: /@sha256:[a-f0-9]{64}$/.test(env.STARMATE_K8S_SANDBOX_IMAGE!.trim()) });
    checks.push({ id: 'pod_sandbox_required', passed: env.STARMATE_K8S_SANDBOX_REQUIRED === '1' });
    // 与 Pod 沙箱装配相同的格式要求：缺少或格式不对时服务会拒绝启动。
    checks.push({ id: 'pod_sandbox_node_selector', passed: /^([a-zA-Z0-9][a-zA-Z0-9./_-]{0,252})=([a-zA-Z0-9][a-zA-Z0-9._-]{0,61}[a-zA-Z0-9]|[a-zA-Z0-9])$/.test(env.STARMATE_K8S_SANDBOX_NODE_SELECTOR?.trim() ?? ''),
      ...(env.STARMATE_K8S_SANDBOX_NODE_SELECTOR?.trim() ? {} : { detail: '缺少 STARMATE_K8S_SANDBOX_NODE_SELECTOR（key=value）' }) });
  }

  if (missing('enterprise_login', ['STARMATE_P1_PUBLIC_ORIGIN', 'STARMATE_P1_OIDC_ISSUER', 'STARMATE_P1_OIDC_CLIENT_ID', 'STARMATE_P1_OIDC_CLIENT_SECRET', 'STARMATE_P1_CHALLENGE_KEY', 'STARMATE_P1_CSRF_KEY'])) {
    // 使用服务启动时同一份校验（密钥长度与编码、HTTPS 等），不输出具体值。
    try { p1AuthConfigFromEnv(env, 'writable'); checks.push({ id: 'enterprise_login_valid', passed: true }); }
    catch { checks.push({ id: 'enterprise_login_valid', passed: false, detail: '企业登录配置无效，服务会拒绝启动' }); }
  }
  checks.push({ id: 'runtime_is_dsh', passed: env.STARMATE_RUNTIME === 'dsh' });

  const configMissing = checks.some((check) => !check.passed && (check.id.endsWith('_configuration') || check.id === 'operator_authorization' || check.id === 'enterprise_login' || check.id === 'github_delivery_branch_known' || check.id === 'enterprise_login_valid' || check.id === 'pod_sandbox_node_selector'));
  return { code: configMissing ? 2 : checks.every((check) => check.passed) ? 0 : 1, checks };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  realLoopPreflight(process.env).then(({ code, checks }) => {
    process.stdout.write(JSON.stringify({ checks }, null, 2) + '\n');
    process.exitCode = code;
  }).catch(() => { process.stderr.write('真实闭环预检执行失败\n'); process.exitCode = 1; });
}
