import { AgentkitMemoryBindings, ProjectKnowledgeBindings } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { KnowledgeSearchClient } from '../knowledge/agentkit';
import { agentkitMemoryFromEnv } from '../knowledge/agentkit-memory';
import type { SandboxProvider } from '../providers/sandbox';
import type { Store } from '../store';

/**
 * Platform integration settings deliberately contain selectors and limits only.
 * API keys, bearer tokens and Kubernetes credentials remain deployment secrets.
 */
export const RuntimeIntegrations = z.object({
  knowledge: z.object({
    bindings: ProjectKnowledgeBindings,
    timeoutMs: z.number().int().min(100).max(30_000),
  }).strict(),
  memory: z.object({
    provider: z.enum(['local', 'mem0', 'ksmem']),
    bindings: AgentkitMemoryBindings,
  }).strict(),
  sandbox: z.object({
    namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63),
    image: z.string().regex(/^.+@sha256:[a-f0-9]{64}$/),
    serviceAccount: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63),
    nodeSelector: z.record(z.string().min(1).max(120), z.string().min(1).max(200)).refine(value => Object.keys(value).length <= 20),
    projectLimit: z.number().int().min(1).max(100),
  }).strict(),
}).strict();

export type RuntimeIntegrationsValue = z.infer<typeof RuntimeIntegrations>;
export const RUNTIME_INTEGRATIONS_KEY = 'platform.runtime.integrations';

function envBindings<T>(raw: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function envNodeSelector(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  return Object.fromEntries(raw.split(',').map(item => item.trim()).filter(Boolean).map(item => {
    const index = item.indexOf('=');
    return index > 0 ? [item.slice(0, index).trim(), item.slice(index + 1).trim()] : [item, ''];
  }).filter(([, value]) => value));
}

function currentSandbox(env: NodeJS.ProcessEnv): RuntimeIntegrationsValue['sandbox'] | undefined {
  const namespace = env.STARMATE_K8S_SANDBOX_NAMESPACE?.trim() ?? '';
  const image = env.STARMATE_K8S_SANDBOX_IMAGE?.trim() ?? '';
  const serviceAccount = env.STARMATE_K8S_SANDBOX_SERVICE_ACCOUNT?.trim() ?? '';
  const projectLimit = Number.parseInt(env.STARMATE_MAX_PROJECT_SANDBOXES ?? '', 10);
  const candidate = { namespace, image, serviceAccount, nodeSelector: envNodeSelector(env.STARMATE_K8S_SANDBOX_NODE_SELECTOR), projectLimit };
  return RuntimeIntegrations.shape.sandbox.safeParse(candidate).success ? candidate : undefined;
}

function storedValue(store: Store): RuntimeIntegrationsValue | undefined {
  const value = store.getSetting(RUNTIME_INTEGRATIONS_KEY);
  const parsed = RuntimeIntegrations.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readRuntimeIntegrations(input: {
  store: Store;
  knowledge: KnowledgeSearchClient;
  sandboxProvider?: SandboxProvider;
  env?: NodeJS.ProcessEnv;
}) {
  const env = input.env ?? process.env;
  const stored = storedValue(input.store);
  const current = currentSandbox(env);
  const knowledgeBindings = stored?.knowledge.bindings ?? envBindings(env.STARMATE_KNOWLEDGE_BINDINGS, ProjectKnowledgeBindings) ?? {};
  const memoryBindings = stored?.memory.bindings ?? envBindings(env.STARMATE_KSYUN_MEMORY_BINDINGS, AgentkitMemoryBindings) ?? {};
  const memoryProvider = stored?.memory.provider ?? (env.STARMATE_KSYUN_MEMORY_PROVIDER === 'mem0' || env.STARMATE_KSYUN_MEMORY_PROVIDER === 'ksmem'
    ? env.STARMATE_KSYUN_MEMORY_PROVIDER : 'local');
  let memoryCredentials = memoryProvider === 'local' || (memoryProvider === 'mem0'
    ? Boolean(env.STARMATE_MEM0_BASE_URL && env.STARMATE_MEM0_MEMORY_ID && env.STARMATE_MEM0_API_KEY)
    : Boolean(env.STARMATE_KSYUN_AICP_ENDPOINT && env.STARMATE_KSYUN_ACCESS_KEY_ID && env.STARMATE_KSYUN_SECRET_ACCESS_KEY));
  const brokerProject = env.STARMATE_AGENTENGINE_MEMORY_PROJECT_ID?.trim();
  if (memoryProvider !== 'local' && brokerProject && Object.hasOwn(memoryBindings, brokerProject)) {
    try {
      memoryCredentials = Boolean(agentkitMemoryFromEnv({ ...env, STARMATE_KSYUN_MEMORY_PROVIDER: memoryProvider,
        STARMATE_KSYUN_MEMORY_BINDINGS: JSON.stringify(memoryBindings) })?.enabled(brokerProject));
    } catch { memoryCredentials = false; }
  }
  const desiredSandbox = stored?.sandbox ?? current;
  return {
    source: stored ? '管理页' : '部署环境',
    restartRequired: Boolean(stored?.sandbox && current && JSON.stringify(stored.sandbox) !== JSON.stringify(current)),
    knowledge: {
      provider: input.knowledge.id,
      configured: input.knowledge.configured,
      credentialsPresent: input.knowledge.configured,
      bindings: knowledgeBindings,
      timeoutMs: stored?.knowledge.timeoutMs ?? Number.parseInt(env.STARMATE_KNOWLEDGE_TIMEOUT_MS ?? '3000', 10),
    },
    memory: {
      provider: memoryProvider,
      configured: memoryProvider === 'local' || (Object.keys(memoryBindings).length > 0 && memoryCredentials),
      credentialsPresent: memoryCredentials,
      bindings: memoryBindings,
    },
    sandbox: {
      provider: input.sandboxProvider?.id ?? 'none',
      configured: Boolean(input.sandboxProvider),
      current,
      desired: desiredSandbox ?? null,
    },
  };
}

export function saveRuntimeIntegrations(store: Store, value: RuntimeIntegrationsValue): void {
  store.setSetting(RUNTIME_INTEGRATIONS_KEY, value);
  store.audit('platform.runtime_integrations', '更新知识库、记忆库和沙箱配置', {});
}

export function configuredKnowledgeBindings(store: Store): Readonly<Record<string, string>> | undefined {
  const stored = storedValue(store);
  return stored?.knowledge.bindings;
}

export function configuredMemory(store: Store): { provider: 'local' | 'mem0' | 'ksmem'; bindings: AgentkitMemoryBindings } | undefined {
  const stored = storedValue(store);
  return stored?.memory;
}
