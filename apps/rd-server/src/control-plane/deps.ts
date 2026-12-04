import type { CompiledEmployeeConfiguration } from '../agent-config';
import type { SkillCatalog } from '../skill-catalog';
import type { Publisher } from '../publisher';
import type { AgentRuntime } from '../runtime';
import type { Store } from '../store';
import type { Workspace } from '../workspace';
import type { LocalRunner } from '../runners/local';
import type { RemoteRunner } from '../runners/remote';
import type { SandboxProvider } from '../providers/sandbox';
import type { KnowledgeSearchClient } from '../knowledge/agentkit';
import type { RemoteMemorySyncClient } from '../knowledge/memory-provider';

export interface ServerConfigView {
  gitlab: { baseUrl: string; tokenPresent: boolean; projectId: string; httpRemoteConfigured: boolean };
  github?: { baseUrl: string; tokenPresent: boolean; repo: string; httpRemoteConfigured: boolean };
  runtime: 'fake' | 'dsh';
  publisher: 'fake' | 'gitlab' | 'github';
  model?: { name: string | null; baseConfigured: boolean; apiKeyPresent: boolean };
  knowledge?: { configured: boolean };
}

interface ControlPlaneState {
  p1Active: boolean;
  shuttingDown: boolean;
  reconciling: Promise<void> | undefined;
}

interface LifecycleActions {
  stop(ref: string, body: { expectedVersion: number; intent: 'pause' | 'cancel' }, key: string | undefined): Promise<unknown>;
}

export interface ControlPlaneDeps {
  readonly store: Store;
  readonly view: ServerConfigView;
  readonly runtime: AgentRuntime;
  readonly publisher: Publisher;
  readonly localRunner: LocalRunner;
  readonly remoteRunner: RemoteRunner;
  readonly configurations: Map<string, CompiledEmployeeConfiguration>;
  readonly sandboxProvider: SandboxProvider | undefined;
  readonly workspace: Workspace;
  readonly controllers: Map<string, AbortController>;
  readonly memorySync: RemoteMemorySyncClient;
  readonly skillCatalog: SkillCatalog;
  readonly knowledge: KnowledgeSearchClient;
  readonly state: ControlPlaneState;
  readonly lifecycle: LifecycleActions;
}
