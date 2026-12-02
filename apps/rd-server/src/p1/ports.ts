import type { Readable } from 'node:stream';
import type {
  CallerContext, CandidateAnchorRequest, CandidateAnchorResult, CandidateCompareRequest, CandidateCompareResult,
  ExecutionCommand, ExecutionReceipt, ObservationScreenshotMetadata, ObservationScreenshotRequest, P1InboundEnvelope,
  P1InboundResult, P1IntegrationBindingView, P1IntegrationCatalogItem, ProjectAccessResource, ProjectAction, ProjectRole,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';

export interface ProjectAccess {
  require(caller: CallerContext, action: ProjectAction, resource: ProjectAccessResource): { projectId: string; role: ProjectRole };
}

export interface CandidateEvidencePort {
  compare(request: CandidateCompareRequest): Promise<CandidateCompareResult>;
  validateAnchor(request: CandidateAnchorRequest): Promise<CandidateAnchorResult>;
}

export interface ExecutionPort {
  /** Upgrade old, provably unsent rework intents in the decision outbox transaction. */
  prepareQueuedRework?(command: Extract<ExecutionCommand, { kind: 'rework' }>): void;
  dispatch(command: ExecutionCommand): Promise<ExecutionReceipt>;
  reconcile(operationId: string): Promise<ExecutionReceipt>;
}

/** Only the authoritative operation journal can attest that an intent was never registered. */
export class UnregisteredExecutionOperation extends Error {
  constructor(readonly operationId: string) {
    super('execution_operation_not_registered');
  }
}

type AvailableScreenshot = Extract<ObservationScreenshotMetadata, { status: 'available' }>;
export type ObservationScreenshotResult = (AvailableScreenshot & { stream: Readable }) |
  Extract<ObservationScreenshotMetadata, { status: 'unavailable' }>;

export interface ObservationEvidencePort {
  readScreenshot(request: ObservationScreenshotRequest): Promise<ObservationScreenshotResult>;
}

/** Called by verified server plugins. Each accepted change is applied in a control-plane transaction. */
export interface P1ControlPlanePort {
  acceptInbound(envelope: P1InboundEnvelope, ruleId: string, responsibleUserId: string | null): Promise<P1InboundResult>;
  applyExecutionResult(operationId: string, receipt: ExecutionReceipt): Promise<ExecutionReceipt>;
}


// Integration probes are scoped, read-only and use the registered platform connection.
// Binding reads and writes must use the passed DB synchronously, with matching B migrations.
export type P1IntegrationTarget =
  | { projectId: string; kind: 'code_host' | 'wps' }
  | { projectId: string; kind: 'wps_member'; userId: string };

export type P1IntegrationProbe =
  | { kind: 'code_host'; projectId: string; provider: 'github' | 'gitlab'; connectionRef: string; externalRepositoryId: string }
  | { kind: 'wps'; projectId: string; connectionRef: string }
  | { kind: 'wps_member'; projectId: string; userId: string; issuer: string; sub: string; tenantId: string; wpsUserId: string;
      connectionRef: string; wpsBindingVersion: number };

export type P1VerifiedIntegration =
  | Exclude<P1IntegrationProbe, { kind: 'wps' }>
  | Extract<P1IntegrationProbe, { kind: 'wps' }> & { tenantId: string };

export interface P1IntegrationBindingRecord {
  target: P1IntegrationTarget;
  view: P1IntegrationBindingView;
  /** Verified member mappings are only valid for this version of their project's WPS binding. */
  wpsBindingVersion?: number;
}

export interface ProjectIntegrationPort {
  /** Only returns registered logical connections authorized for this project. */
  catalog(projectId: string, signal: AbortSignal): Promise<ReadonlyArray<P1IntegrationCatalogItem & { projectId: string }>>;
  /** Returns matched, observed identities; null means an unavailable or non-matching registration. */
  verify(request: P1IntegrationProbe, signal: AbortSignal): Promise<P1VerifiedIntegration | null>;
  readBinding(db: Db, target: P1IntegrationTarget): P1IntegrationBindingRecord | null;
  /** Atomically compare the binding version and enforce uniqueness of WPS identities within a project and tenant. */
  writeBinding(db: Db, binding: P1IntegrationBindingRecord, expectedVersion: number): 'applied' | 'version_conflict' | 'identity_conflict';
}
