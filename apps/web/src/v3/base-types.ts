import type { AgentCapability, CodingArtifacts, CommandResultCounts, EmployeeRevisionManifest, EvidenceText, KnowledgeBinding, ProjectKnowledgeAccess, ProjectCommand, ReadinessCheck, ReviewReport, SkillManifest } from '@starmeta-ai/contracts/rd';

export interface RoleDocs { identity: string; bible: string; persona: string }
export type SkillView = SkillManifest & { contentHash?: string; content?: string; loaded?: boolean; used?: boolean };
export interface ConfigurationView {
  manifest: EmployeeRevisionManifest;
  roleDocs: RoleDocs;
  skills: SkillView[];
  readiness?: ReadinessCheck[];
}
export interface TemplateView {
  id: string; name: string; version?: string; description?: string;
  roleDocs?: RoleDocs; skills?: SkillView[];
}
export interface Project {
  id: string; name: string; version: number; baseBranch: string;
  displayHttpUrl?: string | null;
  conventionsRef?: string | null;
  conventionsText?: string;
  codeHostKind?: 'fake' | 'gitlab' | 'github' | null;
  remoteProjectRef?: string | null;
  commands?: ProjectCommand[]; protectedPaths?: string[]; egress?: string[];
  knowledge?: KnowledgeBinding | null;
  knowledgeAccess?: ProjectKnowledgeAccess;
}
export interface Environment {
  id: string; name?: string; version?: number; status: string;
  profileVersion?: string; modelRouteRef?: string; readiness?: ReadinessCheck[];
  dependencyPolicy?: 'none' | 'approved_commands'; capabilities?: AgentCapability[]; protectedPaths?: string[];
}
export interface Employee {
  id: string; name: string; state: string; templateId: string; projectId: string | null;
  environmentId?: string; version: number; scopeText: string; caps: Record<string, string>;
  setup: { message?: string; failedStep?: string | null } | null;
  activeTaskCount: number; configuration?: ConfigurationView | null; readiness?: ReadinessCheck[];
}
export interface RuntimeConfiguration {
  revisionId?: string; bundleHash?: string; environmentId?: string; environmentVersion?: number;
  projectVersion?: number; profileVersion?: string; engineVersion?: string;
  loaded?: boolean; simulated?: boolean;
}
export interface TaskCard {
  id: string; publicNumber: string; title: string; state: string; waitReason: string | null;
  kind?: 'coding' | 'review'; baseSha?: string | null; configuration?: RuntimeConfiguration | null;
  employeeId?: string; projectId?: string;
  version: number; employeeName?: string; projectName?: string; runId: string | null;
  planVersion: number | null; planVersionId: string | null; deliveryVersion: number;
  location: string; goal: string; branch: string;
  stopping?: boolean;
  /** Persisted task record update time, not a claim of model progress. */
  updatedAt?: string;
  currentNode?: { id: string; type: string; status: string } | null;
  budget: { verifyFails: number; maxVerifyFails: number; spentMs?: number; maxWallMs?: number };
}
export interface PendingItem { id: string; taskId: string; publicNumber: string; type: string; title: string; waitMinutes: number }
export interface Plan {
  id: string; version: number; status: string; planHash: string; goal: string;
  stages: Array<{ name: string; detail: string }>; acceptance: string[]; allowedPaths: string[];
  forbidden: string[]; delivery: string;
}
export interface Question { id: string; prompt: string; options: Array<{ id: string; label: string; recommended?: boolean }> }
export interface Evidence {
  id?: string; deliveryVersion?: number;
  passed: boolean; commitSha: string; baseSha: string; rangeCheck: string; replayCmd: string;
  tests: Array<CommandResultCounts & { commandId?: string; cmd: string; exitCode: number | null; unknown: number; status?: string; durationMs?: number; reason?: string; log?: EvidenceText }>;
  checks: Array<{ text: string; result: string; basis?: string; evidenceIds?: string[] }>;
  codingArtifacts?: CodingArtifacts;
}
export interface MergeRequest { iid: number | null; url: string | null; simulated: boolean; sha: string }
export interface Delivery {
  version: number; kind: string; status: string; baseSha?: string; reportHash?: string;
  report?: ReviewReport | null; evidence?: Evidence | null; mr?: MergeRequest | null; createdAt?: string;
  codingArtifacts?: CodingArtifacts;
  abandonedChildren?: Array<{ childKey: string; goal: string }>;
  /** Read-only X2 view additions: submission time of this version's evidence and the rework comment that rejected it. */
  submittedAt?: string | null;
  reworkComment?: string | null;
}
export interface TaskView {
  task: TaskCard; plan: Plan | null; questions: Question[]; answers: Array<{ questionId: string; optionId: string }>;
  timeline: Array<{ eventId: number; type: string; summary: string }>;
  notes?: Array<{ id: string | number; text: string; kind?: string; createdAt?: string }>;
  evidence: Evidence | null; mr: MergeRequest | null; report?: ReviewReport | null; deliveries?: Delivery[];
  pending: { type: string; title: string } | null;
  failure?: { code: string; message: string; retryable?: boolean; recoveryAction?: string } | null;
  allowedActions?: string[];
}
export interface Connections {
  productName: string;
  gitlab: { mode: string; configured: boolean; baseUrl: string | null; tokenPresent: boolean; probe: string };
  runtime: string; killSwitch: boolean;
  modelProxy?: { configured: boolean; mode: string; name: string | null; apiKeyPresent: boolean };
  knowledge?: { provider: 'agentkit'; configured: boolean };
  reserved: Record<string, string>;
  environment: { id: string; status: string };
}
