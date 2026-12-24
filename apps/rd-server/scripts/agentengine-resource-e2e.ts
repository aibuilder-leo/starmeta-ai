import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { agentEngineBrokerFromEnv } from '../src/knowledge/agentengine-broker';

type Check = { ok: boolean; detail: string };

function configured(env: NodeJS.ProcessEnv): Check {
  const required = [
    'STARMATE_AGENTENGINE_RESOURCE_URL', 'STARMATE_AGENTENGINE_AGENT_ID',
    'STARMATE_AGENTENGINE_RUNTIME_TOKEN', 'STARMATE_AGENTENGINE_VERSION_ID',
    'STARMATE_AGENTENGINE_MANIFEST_SHA256',
    ...(env.STARMATE_AGENTENGINE_RESOURCE_PERMIT_FILE?.trim()
      ? ['STARMATE_AGENTENGINE_MEMORY_BINDING_SHA256', 'STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID']
      : ['STARMATE_AGENTENGINE_RESOURCE_PERMIT']),
    'STARMATE_AGENTENGINE_E2E_KNOWLEDGE_BASE_ID', 'STARMATE_AGENTENGINE_E2E_MEMORY_COLLECTION_ID',
  ];
  const missing = required.filter((key) => !env[key]?.trim());
  return missing.length ? { ok: false, detail: `缺少配置项：${missing.join(', ')}` } : { ok: true, detail: '配置齐全' };
}

function report(checks: Record<string, Check>, extra: Record<string, unknown> = {}) {
  const ok = Object.values(checks).every((value) => value.ok);
  process.stdout.write(JSON.stringify({ ok, checks, ...extra }) + '\n');
  return ok;
}

async function main(env: NodeJS.ProcessEnv) {
  const scope = env.STARMATE_AGENTENGINE_E2E_SCOPE?.trim() || 'agentengine-preprod-e2e';
  const config = configured(env);
  if (!config.ok) return report({ configuration: config }, { scope });
  let broker;
  try { broker = agentEngineBrokerFromEnv(env); }
  catch (error) { return report({ configuration: { ok: false, detail: error instanceof Error ? error.message : 'Broker 配置无效' } }, { scope }); }
  if (!broker) return report({ configuration: { ok: false, detail: 'Broker 未配置' } }, { scope });

  const knowledgeBaseId = env.STARMATE_AGENTENGINE_E2E_KNOWLEDGE_BASE_ID!.trim();
  const collectionId = env.STARMATE_AGENTENGINE_E2E_MEMORY_COLLECTION_ID!.trim();
  const query = env.STARMATE_AGENTENGINE_E2E_QUERY?.trim() || '预发 AgentEngine 资源 Broker E2E 验收';
  const checks: Record<string, Check> = { configuration: config };
  const knowledge = await broker.search({ knowledgeBaseId, query, topK: 6 });
  checks.knowledgeRetrieve = knowledge.ok
    ? { ok: knowledge.hits.length > 0, detail: `RetrieveKnowledge 返回 ${knowledge.hits.length} 条命中` }
    : { ok: false, detail: `RetrieveKnowledge 失败：${knowledge.reason}` };

  const memoryQuery = env.STARMATE_AGENTENGINE_E2E_MEMORY_QUERY?.trim() || query;
  const memory = await broker.recall({ collectionId, userId: scope, query: memoryQuery, topK: 20 });
  checks.memoryQuery = memory.ok
    ? { ok: true, detail: `QueryMemorySdk 返回 ${memory.items.length} 条记忆` }
    : { ok: false, detail: `QueryMemorySdk 失败：${memory.reason}` };

  const marker = `starmate-agentengine-e2e-${randomUUID()}`;
  if (env.STARMATE_AGENTENGINE_E2E_WRITE === '1') {
    const now = new Date().toISOString();
    const local = MemoryRecord.parse({ id: `mem_e2e_${randomUUID()}`, scope: 'project', scopeRef: scope,
      text: `${marker} 资源 Broker KSMEM 写入回读验收`, state: 'active', revision: 1, version: 1,
      source: { kind: 'manual' }, createdAt: now, updatedAt: now, useCount: 0, lastUsedAt: null });
    const write = await broker.upsertMemory(local, { collectionId, userId: scope });
    checks.memoryCreate = write.ok
      ? { ok: true, detail: `CreateMemorySdk 已接受，receipt=${write.remoteId ?? 'none'}` }
      : { ok: false, detail: `CreateMemorySdk 失败：${write.reason}` };
    if (write.ok) {
      let found = false;
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 5_000));
        const recalled = await broker.recall({ collectionId, userId: scope, query: marker, topK: 20 });
        if (recalled.ok && recalled.items.some((item) => item.text.includes(marker))) { found = true; break; }
      }
      checks.memoryReadback = found
        ? { ok: true, detail: '写入内容已通过 QueryMemorySdk 回读' }
        : { ok: false, detail: '写入已接受，但 60 秒内未回读到唯一标记' };
    }
  } else {
    checks.memoryCreate = { ok: false, detail: '未执行写入。设置 STARMATE_AGENTENGINE_E2E_WRITE=1 才会创建真实远端记忆' };
  }
  return report(checks, { scope, knowledgeBaseId, memoryCollectionId: collectionId, writeRequested: env.STARMATE_AGENTENGINE_E2E_WRITE === '1' });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.env).then((result) => { process.exitCode = result ? 0 : 2; }).catch(() => {
    process.stdout.write(JSON.stringify({ ok: false, scope: process.env.STARMATE_AGENTENGINE_E2E_SCOPE?.trim() || 'agentengine-preprod-e2e', checks: { runtime: { ok: false, detail: 'E2E 运行失败' } } }) + '\n');
    process.exitCode = 2;
  });
}
