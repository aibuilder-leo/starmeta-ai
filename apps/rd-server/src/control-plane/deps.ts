import type { CompiledEmployeeConfiguration } from '../agent-config';
import type { Publisher } from '../publisher';
import type { AgentRuntime } from '../runtime';
import type { Store } from '../store';
import type { LocalRunner } from '../runners/local';
import type { RemoteRunner } from '../runners/remote';
import type { SandboxProvider } from '../providers/sandbox';

export interface ServerConfigView {
  gitlab: { baseUrl: string; tokenPresent: boolean; projectId: string; httpRemoteConfigured: boolean };
  github?: { baseUrl: string; tokenPresent: boolean; repo: string; httpRemoteConfigured: boolean };
  runtime: 'fake' | 'dsh';
  publisher: 'fake' | 'gitlab' | 'github';
  model?: { name: string | null; baseConfigured: boolean; apiKeyPresent: boolean };
  knowledge?: { configured: boolean };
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
}
