/** Trusted profile bridge. DSH owns AgentLoop, ToolRuntime and durable session reconstruction. */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { AgentHandle } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { HarnessSdkJsonRpcServer } from '@deepseek-ai/dsh-sdk-jsonrpc-server';
import type { RuntimeBinding, RuntimeLoadReceipt } from '@starmeta-ai/contracts/rd';
import { loadEmployeeConfiguration } from './agent-config';
import { OpenAiCompletionsAdapter } from './dsh-model-adapter';
import { contentHash } from './runtime-files';
import { DSH_ENGINE_VERSION } from './dsh-process';

export const name = 'starmate-sdk-bridge';
export const inject = ['llm', 'agents', 'tools', 'systemPrompt', 'agentPresets', 'skills'];
export interface WorkerConfig { binding: RuntimeBinding; proxyUrl: string; token: string; profileHash: string; effectiveTools: string[]; platformPrompt: string; taskContract?: string; contextWindow?: number; maxTokens?: number }
interface Presets { mount(ctx: Context, id: string): Promise<unknown>; composedPreset(ctx: Context): string | undefined }
interface Skills { list(options: object): Promise<Array<{ name: string }>>; get(name: string, options: object): Promise<{ content: string } | undefined> }

export async function apply(ctx: Context, config: WorkerConfig): Promise<void> {
  const rows = JSON.parse(await readFile(join(process.env.DSH_HOME!, 'profiles/starmate-sdk-v1/cordis.patch.yml'), 'utf8')) as Array<{ insert?: Array<{ id: string; config?: Record<string, unknown> }> }>;
  const bridge = rows.flatMap((row) => row.insert ?? []).find((row) => row.id === 'starmate-bridge');
  if (!bridge?.config) throw new Error('runtime.profile_missing');
  delete bridge.config.profileHash;
  if (contentHash(JSON.stringify(rows)) !== config.profileHash) throw new Error('runtime.profile_integrity_failed');
  const configuration = await loadEmployeeConfiguration(config.binding.bundlePath);
  if (configuration.manifest.bundleHash !== config.binding.bundleHash || configuration.manifest.revisionId !== config.binding.revisionId || configuration.manifest.employeeId !== config.binding.employeeId) throw new Error('runtime.binding_mismatch');
  const require = createRequire(import.meta.url);
  const dshRequire = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
  const { scopeOf } = await import(pathToFileURL(dshRequire.resolve('@deepseek-ai/dsh-scope')).href) as { scopeOf(context: Context): unknown };
  const presets = ctx.get('agentPresets') as unknown as Presets;
  const skills = ctx.get('skills') as unknown as Skills;
  const transport = new JsonRpcLineTransport(process.stdin, process.stdout);
  const sdk = new HarnessSdkJsonRpcServer(ctx, transport);
  let handle: AgentHandle | null = null;
  let receipt: RuntimeLoadReceipt | null = null;
  let initialized = false;
  let closing = false;
  const presetId = config.binding.revisionId;
  ctx.systemPrompt.section({ name: 'starmate-platform-l0', order: -1100, text: config.platformPrompt, interpolate: false });
  if (config.taskContract) ctx.systemPrompt.section({ name: 'starmate-task-contract', order: -1000, text: config.taskContract, interpolate: false });
  class ProxyAdapter extends OpenAiCompletionsAdapter {
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (!receipt) throw new Error('runtime.not_prepared');
      const system = [options.system ?? '', ...options.messages.filter((message) => message.role === 'system').flatMap((message) => message.content.filter((block) => block.type === 'text').map((block) => block.text))].filter(Boolean).join('\n\n');
      receipt = { ...receipt, promptHash: contentHash(system), effectiveTools: options.tools?.map((tool) => tool.name).sort() ?? [], verification: 'model_input' };
      transport.notify('starmate.loaded', receipt);
      yield* super.stream(options);
    }
  }
  ctx.llm.registerAdapter(['starmate'], new ProxyAdapter({ baseUrl: `${config.proxyUrl}/model`, model: 'proxy-bound', apiKey: config.token,
    ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}) }, fetch, config.contextWindow));
  transport.onRequest(async (method, params) => {
    if (method === 'initialize') {
      await (ctx.get('loader') as unknown as { await(): Promise<void> }).await();
      await sdk.initialize({ cwd: String(params.cwd), provider: 'starmate', model: 'proxy-bound' });
      initialized = true;
      return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: `${DSH_ENGINE_VERSION}+starmate-bridge-v1` } };
    }
    if (!initialized) throw new Error('runtime.not_initialized');
    if (method === 'starmate/prepare') {
      if (handle) throw new Error('runtime.already_prepared');
      const sessionId = SessionId(String(params.sessionId));
      const setup = async (scope: Context) => {
        await presets.mount(scope, presetId);
        scope.tools.restrict({ allow: [...config.effectiveTools, 'skill'] });
      };
      const options = { agentOptions: { provider: 'starmate', model: 'proxy-bound' }, setup };
      handle = params.resume === true ? await ctx.agents.resume({ ...options, resumeSessionId: sessionId }) : await ctx.agents.create({ ...options, sessionId, meta: { cwd: String(params.cwd), agentPreset: presetId } });
      const scope = scopeOf(handle.agent.ctx);
      const assembly = await handle.agent.ctx.systemPrompt.assemble({ scope } as Parameters<typeof ctx.systemPrompt.assemble>[0]);
      const actualTools = assembly.tools.map((tool) => tool.name).sort();
      const expectedTools = [...config.effectiveTools, 'skill'].sort();
      if (JSON.stringify(actualTools) !== JSON.stringify(expectedTools)) throw new Error('runtime.tool_load_mismatch');
      const catalog = await skills.list({ scope, cwd: String(params.cwd) });
      if (JSON.stringify(catalog.map((skill) => skill.name).sort()) !== JSON.stringify(configuration.skills.map((skill) => skill.manifest.skillId).sort())) throw new Error('runtime.skill_load_mismatch');
      const loadedSkills = await Promise.all(catalog.map(async (skill) => {
        const loaded = await skills.get(skill.name, { scope, cwd: String(params.cwd) });
        if (!loaded) throw new Error('runtime.skill_missing');
        return { id: skill.name, sha256: contentHash(loaded.content) };
      }));
      if (presets.composedPreset(handle.agent.ctx) !== presetId) throw new Error('runtime.preset_not_mounted');
      const sandboxKind = process.platform === 'linux' ? 'linux-bwrap' : 'macos-seatbelt';
      receipt = { engineVersion: DSH_ENGINE_VERSION, profile: 'starmate-sdk-v1', profileHash: config.profileHash, revisionId: config.binding.revisionId, bundleHash: config.binding.bundleHash, presetId, promptHash: contentHash(renderPrompt(assembly)), skillManifestHash: configuration.manifest.skillManifestHash, skills: loadedSkills, effectiveTools: actualTools, sessionId, resumed: params.resume === true, loadedAt: new Date().toISOString(), sandbox: sandboxKind, verification: 'loaded' };
      return receipt;
    }
    if (method === 'session/prompt') {
      if (!handle || !receipt || params.sessionId !== receipt.sessionId) throw new Error('runtime.session_mismatch');
      const message = createUserMessage({ content: [{ type: 'text', text: String(params.text) }], source: { kind: 'user' } });
      handle.agent.followup(message);
      return { messageId: message.id };
    }
    if (method === 'shutdown') {
      setImmediate(() => { void (async () => {
        if (closing) return; closing = true;
        await handle?.dispose(); await sdk.shutdown(); await ctx[Context.root].fiber.dispose(); process.exit(0);
      })().catch(() => process.exit(1)); });
      return {};
    }
    throw new Error('runtime.unknown_method');
  });
  transport.start();
}
