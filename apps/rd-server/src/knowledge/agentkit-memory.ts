import { createHash, randomUUID } from 'node:crypto';
import { AgentkitMemoryBindings, type GrowthDecisionReceipt, type MemoryRecord } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import { sanitizeEvidenceText } from '../evidence-text';
import { knowledgeRedactor } from './redaction';
import { mem0ClientFromEnv } from './mem0';
import { agentEngineBrokerFromEnv, type AgentEngineResourceBroker } from './agentengine-broker';
import { ksyunClientFromEnv, type KsyunClient } from './ksyun';

type Scope = { projectId: string; employeeId?: string };
type Entry = Pick<MemoryRecord, 'id' | 'text' | 'revision' | 'scope' | 'scopeRef' | 'state' | 'purgePending'>;
type Binding = AgentkitMemoryBindings[string];
type Outcome = Exclude<GrowthDecisionReceipt['agentkit'], 'pending' | undefined>;
const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const record = z.object({
  MemoryId: z.string().min(1).max(256), Memory: z.string().min(1).max(4096), AgentUserId: z.string().optional(),
});
const results = z.object({ Data: z.array(z.object({ Memories: z.array(record).max(50) })).max(20) });
const listing = z.object({ MemoryList: z.array(record).max(100) });
const submitted = z.object({ RequestId: z.string().min(1), Code: z.union([z.literal(0), z.literal(200), z.literal('200'), z.literal('0')]).optional() });

// The cloud is an index. Only the control plane can supply an approved revision or its text.
function marker(entry: Entry) {
  return 'SMR' + digest([entry.id, entry.revision, entry.text]).slice(0, 32);
}
function match(entry: Entry, text: string) {
  return text === entry.text || text.includes(marker(entry));
}
function scopeOf(projectId: string, entry: Entry): Scope | undefined {
  if (entry.scope === 'project' && entry.scopeRef === projectId) return { projectId };
  if (entry.scope === 'employee' && entry.scopeRef) return { projectId, employeeId: entry.scopeRef };
  return undefined;
}
function target(binding: Binding, scope: Scope) {
  return { MemoryCollectionId: binding.collectionId,
    AgentUserId: digest(['starmate.memory.v1', binding.namespace, binding.collectionId, scope.projectId, scope.employeeId ?? null]) };
}
function clean(text: string, limit: number) {
  const safe = sanitizeEvidenceText(text, { maxBytes: 4096, redactLocalPaths: true });
  if (safe.redacted || safe.truncated || safe.status !== 'available') return '';
  return Array.from(safe.text.trim()).slice(0, limit).join('');
}

export type MemoryHints = { projectId: string; employeeId?: string; matches: (entry: Entry) => number };
type ProjectBroker = { projectId: string; collectionId: string; client: AgentEngineResourceBroker };

export class AgentkitMemory {
  private readonly bindings: ReadonlyMap<string, Binding>;
  constructor(private readonly client: KsyunClient | undefined, bindings: AgentkitMemoryBindings,
    private readonly redact = knowledgeRedactor(), private readonly broker?: ProjectBroker) {
    this.bindings = new Map(Object.entries(AgentkitMemoryBindings.parse(bindings)));
  }
  enabled(projectId: string, entry?: Entry) {
    // One permit represents a single principal. Never co-locate employee memories in its project partition.
    return this.bindings.has(projectId) && (this.broker?.projectId === projectId
      ? !entry || entry.scope === 'project' : Boolean(this.client));
  }

  bindingHash(projectId: string) {
    const binding = this.bindings.get(projectId);
    return digest([projectId, binding?.namespace, binding?.collectionId,
      this.broker?.projectId === projectId ? this.broker.client.memoryBindingHash : 'direct']);
  }

  private brokerMarker(projectId: string, entry: Entry) {
    return 'SMR' + digest([this.bindings.get(projectId)!.namespace, projectId, entry.id, entry.revision, entry.text]).slice(0, 32);
  }

  async synchronize(projectId: string, previous: Entry, current: Entry,
    stillAuthorized: () => boolean): Promise<Outcome> {
    const binding = this.bindings.get(projectId);
    const scope = scopeOf(projectId, current);
    if (!binding || !scope || !this.enabled(projectId, current) || current.purgePending || previous.id !== current.id ||
        previous.scope !== current.scope || previous.scopeRef !== current.scopeRef) return 'unverified';
    const partition = target(binding, scope);
    const signal = AbortSignal.timeout(6000);
    try {
      if (this.broker?.projectId === projectId) {
        const text = clean(current.text, 500);
        if (current.state !== 'active' || !text || this.redact(current.text) !== current.text || !stillAuthorized()) return 'unverified';
        const ref = this.brokerMarker(projectId, current);
        // KSMEM can omit parenthetical metadata when extracting facts. Make the version part of the fact.
        const result = await this.broker.client.upsertMemory({
          id: ref, revision: current.revision, text: `我用 ${ref} 作为这条已确认的项目研发约定的唯一版本编号，约定内容是「${text}」。`,
        }, { collectionId: this.broker.collectionId, userId: partition.AgentUserId });
        // There is no delete action in the Broker contract. A replacement does not prove removal.
        return result.ok && previous.state !== 'active' ? 'submitted' : 'unverified';
      }
      if (!this.client) return 'unverified';
      // Deletion is best effort. Never delete based on a semantic match or on a partition alone.
      let removed = false;
      if (previous.state === 'active') {
        try {
          const page = listing.parse(await this.client.call('ListMemories', { ...partition, Page: 1, PageSize: 100 }, signal));
          for (const item of page.MemoryList) {
            if (item.AgentUserId !== partition.AgentUserId || !item.Memory.includes(marker(previous))) continue;
            if (!stillAuthorized()) return 'unverified';
            await this.client.call('DeleteMemory', { ...partition, MemoryId: item.MemoryId }, signal);
            removed = true;
          }
        } catch {
          // Some mem0 servers only offer search and add. Still index a valid correction,
          // but report the previous revision's removal as unverified.
          removed = false;
        }
      }
      if (current.state === 'forgotten') return removed ? 'removal_requested' : 'unverified';
      const text = clean(current.text, 500);
      if (current.state !== 'active' || !text || this.redact(current.text) !== current.text || signal.aborted || !stillAuthorized()) return 'unverified';
      submitted.parse(await this.client.call('CreateMemorySdk', {
        ...partition, SceneId: '_sys_general', DataType: 'conversation', Flush: true,
        SessionId: marker(current),
        Data: { Conversation: [{ Role: 'user', CreatedAt: Date.now(), MessageId: randomUUID(),
          Content: [{ Type: 'input_text', Text: '已确认的研发约定（保留编号 ' + marker(current) + '） ' + text }] }] },
      }, signal));
      return previous.state !== 'active' || removed ? 'submitted' : 'unverified';
    } catch { return 'unverified'; }
  }

  async verify(projectId: string, entry: Entry) {
    const scope = scopeOf(projectId, entry);
    if (!scope || !this.enabled(projectId, entry) || entry.state !== 'active' || entry.purgePending) return 'unavailable';
    const ref = this.broker?.projectId === projectId ? this.brokerMarker(projectId, entry) : marker(entry);
    const hints = await this.recall(scope, ref, true);
    return !hints ? 'unavailable' : hints.matches(entry) > 0 ? 'recalled' : 'not_found';
  }

  async recall(scope: Scope, goal: string, requireMarker = false): Promise<MemoryHints | undefined> {
    const binding = this.bindings.get(scope.projectId);
    if (!binding) return;
    const query = clean(goal, 512);
    if (!query || this.redact(goal) !== goal) return;
    if (this.broker?.projectId === scope.projectId) {
      const result = await this.broker.client.recall({ query, topK: 10, collectionId: this.broker.collectionId,
        userId: target(binding, { projectId: scope.projectId }).AgentUserId });
      if (!result.ok) return;
      return { ...scope, matches: entry => {
        if (entry.scope !== 'project' || entry.scopeRef !== scope.projectId || entry.state !== 'active' || entry.purgePending) return 0;
        const ref = new RegExp('\\b' + this.brokerMarker(scope.projectId, entry) + '\\b', 'u');
        const index = result.items.findIndex(hit => ref.test(hit.text));
        return index < 0 ? 0 : 10 - index;
      } };
    }
    const client = this.client;
    if (!client) return;
    const scopes = scope.employeeId && !requireMarker ? [{ projectId: scope.projectId }, scope] : [scope];
    const rows = await Promise.all(scopes.map(async (item) => {
      const partition = target(binding, item);
      const reply = results.parse(await client.call('QueryMemorySdk', {
        ...partition, Query: query, Limit: 10, SceneId: '_sys_general',
      }, AbortSignal.timeout(3000)));
      return { scope: item, hits: reply.Data.flatMap(group => group.Memories)
        .filter(hit => !hit.AgentUserId || hit.AgentUserId === partition.AgentUserId).slice(0, 10) };
    })).catch(() => undefined);
    if (!rows) return;
    return { ...scope, matches(entry) {
      const eligible = scopeOf(scope.projectId, entry);
      if (!eligible || entry.state !== 'active' || entry.purgePending) return 0;
      const hits = rows.find(r => r.scope.employeeId === eligible.employeeId)?.hits;
      const index = hits?.findIndex(hit => requireMarker ? hit.Memory.includes(marker(entry)) : match(entry, hit.Memory)) ?? -1;
      return index < 0 ? 0 : 10 - index;
    } };
  }
}

export function agentkitMemoryFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): AgentkitMemory | undefined {
  const raw = env.STARMATE_KSYUN_MEMORY_BINDINGS?.trim();
  if (!raw) return;
  const provider = env.STARMATE_KSYUN_MEMORY_PROVIDER;
  if (provider !== 'mem0' && provider !== 'ksmem') throw new Error('请选择 mem0 或 ksmem 记忆服务');
  let bindings: AgentkitMemoryBindings;
  try { bindings = AgentkitMemoryBindings.parse(JSON.parse(raw)); }
  catch { throw new Error('STARMATE_KSYUN_MEMORY_BINDINGS 配置无效'); }
  const projectId = env.STARMATE_AGENTENGINE_MEMORY_PROJECT_ID?.trim();
  let broker: ProjectBroker | undefined;
  if (projectId && Object.hasOwn(bindings, projectId)) {
    const client = agentEngineBrokerFromEnv(env, fetchImpl);
    const bound = bindings[projectId]!.collectionId;
    const collectionId = env.STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID?.trim();
    // Older KSMEM bindings stored the UUID alone. The signed permit and all Broker
    // calls must still use the exact instance ID issued by AgentEngine.
    if (provider !== 'ksmem' || !client?.memoryConfigured || !collectionId ||
        (collectionId !== bound && (/^mem-/iu.test(bound) || collectionId !== 'mem-' + bound))) {
      throw new Error('AgentEngine 记忆库需要与项目绑定匹配的集合和资源许可');
    }
    broker = { projectId, collectionId, client };
  }
  const direct = !broker || Object.keys(bindings).some(id => id !== broker?.projectId);
  const client = direct ? (provider === 'mem0' ? mem0ClientFromEnv(env) : ksyunClientFromEnv(env, fetchImpl)) : undefined;
  if (direct && !client) throw new Error('AgentKit 记忆库需要完整的服务端连接配置');
  if (provider === 'mem0' && Object.values(bindings).some(b => b.collectionId !== env.STARMATE_MEM0_MEMORY_ID?.trim())) {
    throw new Error('项目记忆绑定与 mem0 实例不符');
  }
  return new AgentkitMemory(client, bindings, knowledgeRedactor(env.STARMATE_MEM0_API_KEY, env.STARMATE_KSYUN_ACCESS_KEY_ID,
    env.STARMATE_KSYUN_SECRET_ACCESS_KEY, env.STARMATE_KSYUN_SESSION_TOKEN, env.STARMATE_KNOWLEDGE_TOKEN,
    env.STARMATE_AGENTENGINE_RUNTIME_TOKEN, env.STARMATE_AGENTENGINE_RESOURCE_PERMIT), broker);
}
