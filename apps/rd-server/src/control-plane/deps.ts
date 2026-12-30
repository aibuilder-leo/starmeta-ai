import type { DesktopPilot } from '../desktop/pilot';
import type { ReadOnlyRounds } from '../chat/discussion';
import type { CompiledEmployeeConfiguration } from '../agent-config';
import type { SkillCatalog } from '../skill-catalog';
import type { AnswersBody } from '@starmeta-ai/contracts/rd';
import type { CreateSessionBody, GateDecisionBody } from '@starmeta-ai/contracts/rd';
import type { Publisher } from '../publisher';
import type { RepositoryConnections } from '../repositories/connections';
import type { AgentRuntime } from '../runtime';
import type { CodeHost } from '../codehost';
import type { Store, TaskRow } from '../store';
import type { Workspace } from '../workspace';
import type { gateForAttempt } from '../gates';
import type { LocalRunner } from '../runners/local';
import type { RemoteRunner } from '../runners/remote';
import type { WorkstationProvider } from '../providers/workstation';
import type { SandboxProvider } from '../providers/sandbox';
import type { BrowserProvider } from '../providers/browser';
import type { ObservationService } from '../observations';
import type { ReleaseService } from '../release';
import type { KnowledgeSearchClient } from '../knowledge/agentkit';
import type { RemoteMemorySyncClient } from '../knowledge/memory-provider';
import type { InboundDispatcher } from '../inbound';
import type {
  InsertSessionBody, SessionInsertOptions, PreparedSession, AcquiredSandbox,
  PublishReconcileOutcome,
} from './shared';

export interface ServerConfigView {
  gitlab: { baseUrl: string; tokenPresent: boolean; projectId: string; httpRemoteConfigured: boolean };
  github?: { baseUrl: string; tokenPresent: boolean; repo: string; httpRemoteConfigured: boolean };
  runtime: 'fake' | 'dsh';
  publisher: 'fake' | 'gitlab' | 'github' | 'ezone';
  model?: { name: string | null; baseConfigured: boolean; apiKeyPresent: boolean };
  knowledge?: { provider?: string; configured: boolean };
}

interface ControlPlaneState {
  p1Active: boolean;
  shuttingDown: boolean;
  reconciling: Promise<void> | undefined;
  /** 上次工位登录巡检，用于限频。 */
  lastLoginPatrolAt?: Date;
  /** 完成每日备份的 UTC 日期。 */
  lastBackupDay?: string;
  /** 上次核对 PR/MR 合并状态的时间（T19），用于限频。 */
  lastChangeRequestSyncAt?: number;
}

interface LifecycleActions {
  drive(taskId: string, epoch: number): Promise<void>;
  dispatch(taskId: string, epoch: number): Promise<void>;
  onSessionSettled(taskId: string): void;
  stop(ref: string, body: { expectedVersion: number; intent: 'pause' | 'cancel' }, key: string | undefined): Promise<unknown>;
  prepareSession(body: InsertSessionBody, session?: SessionInsertOptions): Promise<PreparedSession>;
  insertPreparedSession(body: InsertSessionBody, request: unknown, prepared: PreparedSession, session?: SessionInsertOptions, sandbox?: AcquiredSandbox): TaskRow;
  createSession(body: CreateSessionBody, key: string | undefined): Promise<{ body: { task: { id: string; publicNumber: string } } }>;
  answer(ref: string, input: AnswersBody, key: string | undefined): Promise<unknown>;
  recover(ref: string, body: { expectedVersion: number; runner?: 'local' | 'cloud' }, key: string | undefined): Promise<unknown>;
  decideGate(ref: string, gateId: string, body: GateDecisionBody, key: string | undefined, via?: 'web' | 'im_wps'): Promise<unknown>;
  interrupt(taskId: string, runId?: string): Promise<void>;
  reworkFromInbound(task: TaskRow, text: string): TaskRow;
  gate(task: TaskRow, runId: string, allowVerifying?: boolean): ReturnType<typeof gateForAttempt>;
  beginScopeUpgrade(task: TaskRow, comment: string): Promise<void>;
}

export interface ControlPlaneDeps {
  desktop?: DesktopPilot;
  reviewRounds?: ReadOnlyRounds;
  readonly repositoryConnections: RepositoryConnections | undefined;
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
  readonly sandboxReleases: Map<string, Promise<void>>;
  readonly sandboxReleaseRetries: Map<string, { attempts: number; nextAt: number }>;
  readonly releases: ReleaseService;
  readonly drives: Map<string, Promise<void>>;
  readonly integrationHook: ((input: { parentWorkspace: string; home: string; childKey: string }) => void) | undefined;
  readonly codeHost: CodeHost | undefined;
  readonly observations: ObservationService;
  readonly recentChangeRefs: Map<string, Set<string>>;
  readonly publishReconciles: Map<string, Promise<PublishReconcileOutcome>>;
  readonly inBackground: () => boolean;
  readonly budgetAborts: Map<string, 'wall_ms' | 'model_cost'>;
  readonly browserProvider: BrowserProvider;
  readonly workstationProvider: () => WorkstationProvider;
  readonly inbound: InboundDispatcher;
  readonly lifecycle: LifecycleActions;
}
