/**
 * V13 提供方准入探针（开发计划 V13 第二步 / 技术方案 5.1a 准入探针）。
 *
 * 两种模式：
 * - `--synthetic`（默认）：只证明探针自身的判断逻辑（安全基线、地址策略、拒绝边界），
 *   不连接真实集群 / AgentKit / E2B；
 * - 真实模式：需要**用户显式授权**并提供环境变量（`STARMATE_PROVIDER_PROBE_AUTHORIZED=1`），
 *   否则立即以退出码 2 失败关闭——未授权不得调用真实外部服务。
 *
 * KSADK 现场结果写入 `.local/deploy/provider-probes/`，其余在 `.local/provider-probes/`，只含通过/失败与
 * 非敏感说明；凭证、地址与响应正文不落盘。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentkitBrowserProvider } from '../../src/providers/agentkit-workstation';
import { buildNetworkPolicy, buildPodManifest, podToolCommand, podSandboxFromEnv } from '../../src/providers/pod-sandbox';
import { E2bCompatibleSandboxProvider } from '../../src/providers/e2b-sandbox';
import { ksadkSandboxFromEnv } from '../../src/providers/ksadk-sandbox';

import { runPodProbe } from './pod';
import { runKsadkProbe } from './ksadk';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

interface ProbeCheck { id: string; passed: boolean; detail?: string }

const image = `registry.example.com/starmate/sandbox@sha256:${'a'.repeat(64)}`;

function podChecks(): ProbeCheck[] {
  const manifest = buildPodManifest({ sandboxId: 'sbx_probe', taskId: 'tsk_probe', employeeId: 'emp_probe', purpose: 'work', epoch: 1,
    image, serviceAccount: 'starmate-sandbox', limits: { wallMs: 3_600_000, memoryMb: 4096, cpus: 2 } });
  const spec = manifest.spec as unknown as Record<string, unknown>;
  const container = (spec.containers as Array<Record<string, unknown>>)[0]!;
  const security = container.securityContext as Record<string, unknown>;
  const policy = buildNetworkPolicy({ sandboxId: 'sbx_probe', taskId: 'tsk_probe', purpose: 'work', egress: [] });
  const policySpec = policy.spec as unknown as Record<string, unknown>;
  return [
    { id: 'pod_runs_non_root_readonly_rootfs', passed: security.runAsNonRoot === true && security.readOnlyRootFilesystem === true && security.allowPrivilegeEscalation === false },
    { id: 'pod_drops_all_capabilities_with_seccomp', passed: JSON.stringify(security.capabilities) === JSON.stringify({ drop: ['ALL'] }) && JSON.stringify(security.seccompProfile) === JSON.stringify({ type: 'RuntimeDefault' }) },
    { id: 'pod_does_not_automount_service_account', passed: spec.automountServiceAccountToken === false },
    { id: 'pod_never_restarts_and_has_deadline', passed: spec.restartPolicy === 'Never' && typeof spec.activeDeadlineSeconds === 'number' },
    { id: 'network_policy_denies_by_default', passed: JSON.stringify(policySpec.ingress) === '[]' && (policySpec.egress as unknown[]).length === 1 },
    { id: 'exec_wrapper_uses_process_group_and_exit_code', passed: podToolCommand('/workspace', 'run', ['.', 'true'], 1000).includes('--kill-after=2s') },
  ];
}

function agentkitChecks(): ProbeCheck[] {
  const rejected = [
    `https://${[10, 0, 0, 1].join('.')}/`,
    'https://127.0.0.1/',
    `https://${[169, 254, 169, 254].join('.')}/latest`,
    `https://${['monitor', 'example', 'internal'].join('.')}/`,
    'https://api.example.com:8080/',
    'https://[::1]/',
  ];
  return [
    { id: 'cloud_browser_rejects_private_metadata_and_nonstandard_ports', passed: rejected.every((url) => !AgentkitBrowserProvider.urlAllowed(url)) },
    { id: 'cloud_browser_allows_registered_internal_dns_over_https', passed: AgentkitBrowserProvider.urlAllowed('https://monitor.example.com/dashboard') },
  ];
}

function e2bChecks(): ProbeCheck[] {
  const sandbox = new E2bCompatibleSandboxProvider({ apiUrl: 'https://e2b.invalid', apiKey: 'probe', templateId: 'tmpl_probe' });
  return [
    { id: 'e2b_reports_micro_vm_without_allowlist', passed: sandbox.describe().network === 'none' && sandbox.describe().isolation === 'micro-vm' },
    { id: 'e2b_unavailable_until_admission_probe_runs', passed: sandbox.health().available === false },
  ];
}

function ksadkChecks(): ProbeCheck[] {
  const sandbox = ksadkSandboxFromEnv({ STARMATE_KSADK_SANDBOX_ENABLED: '1', E2B_API_URL: 'https://manager.example.invalid',
    E2B_DOMAIN: 'instance.example.invalid', E2B_API_KEY: 'fixture-only', KSADK_SANDBOX_TEMPLATE_ID: 'probe',
    KSADK_SANDBOX_ALLOW_INTERNET_ACCESS: 'false' });
  return [
    { id: 'native_sdk_opt_in', passed: ksadkSandboxFromEnv({}) === undefined && sandbox?.describe().network === 'none' },
    { id: 'native_work_needs_authorization', passed: sandbox?.health().available === false },
    { id: 'native_work_never_verifies', passed: sandbox?.health('verify').available === false },
  ];
}

const PROVIDERS = {
  ksadk: { title: 'KSADK 原生 E2B 工作沙箱', checks: ksadkChecks, requiredEnv: ['E2B_API_URL', 'E2B_API_KEY', 'E2B_DOMAIN'] },
  pod: { title: 'PodSandboxProvider（V13a）', checks: podChecks, requiredEnv: ['STARMATE_K8S_API_URL', 'STARMATE_K8S_SANDBOX_NAMESPACE', 'STARMATE_K8S_SANDBOX_IMAGE', 'STARMATE_K8S_SANDBOX_SERVICE_ACCOUNT', 'STARMATE_K8S_SANDBOX_NODE_SELECTOR'] },
  agentkit: { title: 'Workstation/Browser 真实实现（V13b）', checks: agentkitChecks, requiredEnv: ['STARMATE_AGENTKIT_DEPLOYMENT_URL', 'STARMATE_AGENTKIT_TOKEN'] },
  e2b: { title: 'E2bCompatibleSandboxProvider（V13c）', checks: e2bChecks, requiredEnv: ['STARMATE_E2B_API_URL', 'STARMATE_E2B_API_KEY', 'STARMATE_E2B_TEMPLATE_ID'] },
} as const;

type ProviderId = keyof typeof PROVIDERS;

async function main(argv: string[]): Promise<number> {
  const synthetic = argv.includes('--synthetic') || !argv.includes('--real');
  const providerArg = argv.find((arg) => arg.startsWith('--provider='))?.split('=')[1] ?? 'pod';
  const providers = (providerArg === 'all' ? Object.keys(PROVIDERS) : [providerArg]) as ProviderId[];
  const results: Array<{ provider: string; title: string; mode: string; checks: ProbeCheck[] }> = [];
  for (const provider of providers) {
    const definition = PROVIDERS[provider];
    if (!definition) { process.stderr.write(`未知提供方：${provider}\n`); return 2; }
    let checks: ProbeCheck[];
    if (!synthetic) {
      // 真实模式：必须先有显式授权，再检查环境变量；缺一项即失败关闭（不调用任何外部服务）。
      if (process.env.STARMATE_PROVIDER_PROBE_AUTHORIZED !== '1') {
        process.stderr.write(`[${provider}] 真实环境探针未获授权：需要用户显式授权并设置 STARMATE_PROVIDER_PROBE_AUTHORIZED=1\n`);
        return 2;
      }
      const missing: string[] = definition.requiredEnv.filter((name) => !process.env[name]?.trim());
      if (provider === 'pod' && !process.env.STARMATE_K8S_TOKEN?.trim() && !process.env.STARMATE_K8S_TOKEN_FILE?.trim()) {
        missing.push('STARMATE_K8S_TOKEN 或 STARMATE_K8S_TOKEN_FILE');
      }
      if (missing.length) {
        process.stderr.write(`[${provider}] 缺少环境变量：${missing.join('、')}\n`);
        return 2;
      }
      if (provider === 'ksadk' && providerArg === 'ksadk') {
        const sandbox = ksadkSandboxFromEnv({ ...process.env, STARMATE_KSADK_SANDBOX_ENABLED: '1' });
        if (!sandbox) return 2;
        checks = await runKsadkProbe(sandbox);
      } else if (provider === 'pod') {
        const sandbox = podSandboxFromEnv();
        if (!sandbox) return 2;
        checks = await runPodProbe(sandbox);
      } else {
        process.stderr.write('请单独选择 --provider=pod 或 --provider=ksadk 运行真实探针\n');
        return 2;
      }
    } else {
      checks = definition.checks();
    }
    results.push({ provider, title: definition.title, mode: synthetic ? 'synthetic' : 'real', checks });
    for (const check of checks) process.stdout.write(`${check.passed ? 'PASS' : 'FAIL'} ${provider}.${check.id}${check.detail ? ` ${check.detail}` : ''}\n`);
  }
  const directory = join(repoRoot, '.local', ...(providerArg === 'ksadk' && !synthetic ? ['deploy'] : []), 'provider-probes');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, (synthetic ? 'synthetic-' : 'real-') + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  writeFileSync(file, JSON.stringify({ mode: synthetic ? 'synthetic' : 'real', authorized: !synthetic, generatedAt: new Date().toISOString(), results }, null, 2), { mode: 0o600 });
  const failed = results.flatMap((result) => result.checks).filter((check) => !check.passed);
  process.stdout.write(`\n探针（${synthetic ? '合成' : '真实'}）${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`}；结果写入 ${file}\n`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write('提供方探针执行失败\n');
    process.exitCode = 1;
  });
}
