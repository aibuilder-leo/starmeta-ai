import type { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { agentEngineBrokerFromEnv } from './agentengine-broker';

export interface RemoteMemorySyncResult {
  synced: boolean;
  provider: 'none' | 'agentkit-mem0' | 'agentengine-ksmem';
  reason?: 'not_configured' | 'upstream_error' | 'not_guaranteed_delete';
}

export interface RemoteMemorySyncClient {
  readonly configured: boolean;
  saveConfirmed(memory: MemoryRecord): Promise<RemoteMemorySyncResult>;
  deleteMemory(memoryId: string, scope: string, scopeRef: string | null): Promise<RemoteMemorySyncResult>;
}

export class NullMemorySyncClient implements RemoteMemorySyncClient {
  readonly configured = false;
  async saveConfirmed(_memory: MemoryRecord): Promise<RemoteMemorySyncResult> {
    return { synced: false, provider: 'none', reason: 'not_configured' };
  }
  async deleteMemory(_memoryId: string): Promise<RemoteMemorySyncResult> {
    return { synced: false, provider: 'none', reason: 'not_configured' };
  }
}

export interface AgentkitMemoryHttpOptions {
  apiUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * K2 AgentKit 记忆体（mem0）显式同步适配器：只在用户点“确认生效”或“遗忘/清除”时由控制面调用，
 * 不做每轮自动抽取，凭证绝不离开服务端（OQ-RD11 / v2-lite 12.3）。
 */
export class AgentkitMemoryHttpClient implements RemoteMemorySyncClient {
  readonly configured = true;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: AgentkitMemoryHttpOptions) {
    const parsed = new URL(options.apiUrl);
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error('记忆体同步地址必须使用 HTTPS');
    }
    this.baseUrl = options.apiUrl.replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async saveConfirmed(memory: MemoryRecord): Promise<RemoteMemorySyncResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/memories`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          externalId: memory.id,
          scope: memory.scope,
          scopeRef: memory.scopeRef,
          text: memory.text,
          revision: memory.revision,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return res.ok ? { synced: true, provider: 'agentkit-mem0' } : { synced: false, provider: 'agentkit-mem0', reason: 'upstream_error' };
    } catch {
      return { synced: false, provider: 'agentkit-mem0', reason: 'upstream_error' };
    }
  }

  async deleteMemory(memoryId: string, scope: string, scopeRef: string | null): Promise<RemoteMemorySyncResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/memories/${encodeURIComponent(memoryId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ scope, scopeRef }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return res.ok ? { synced: true, provider: 'agentkit-mem0' } : { synced: false, provider: 'agentkit-mem0', reason: 'not_guaranteed_delete' };
    } catch {
      return { synced: false, provider: 'agentkit-mem0', reason: 'not_guaranteed_delete' };
    }
  }
}

export function memorySyncClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): RemoteMemorySyncClient {
  const broker = agentEngineBrokerFromEnv(env, fetchImpl);
  if (broker) return broker;
  const apiUrl = env.STARMATE_MEMORY_API_URL?.trim();
  const token = env.STARMATE_MEMORY_TOKEN?.trim();
  if (!apiUrl || !token) return new NullMemorySyncClient();
  return new AgentkitMemoryHttpClient({ apiUrl, token, ...(fetchImpl ? { fetchImpl } : {}) });
}
