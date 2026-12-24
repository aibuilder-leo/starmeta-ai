import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { IntakeRepairPaths, requestHash, type IntakeIssue } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from '../evidence-text';
import { EzoneConfig } from './ezone';

const number = z.string().regex(/^[1-9]\d{0,18}$/);
const id = z.string().trim().min(1).max(256);
const origin = z.url().refine(v => v.startsWith('https://') && new URL(v).origin === v);
export const IntakeProfile = z.strictObject({
  projectId: id,
  // The canonical OIDC workbench origin, never a request Host or an incoming link.
  workbenchOrigin: z.url().refine(v => /^https?:\/\//.test(v) && new URL(v).origin === v).optional(),
  owner: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('local') }),
    z.strictObject({ kind: z.literal('user'), subjectId: id, issuer: id })]),
  galaxy: z.strictObject({ origin, project: number, requirement: number, assignee: id,
    // The v2 numeric processor is configured by the project owner, never inferred from a display name.
    watch: z.strictObject({
      processorId: z.int().positive(),
      api: z.strictObject({
        spaceId: z.int().positive(), credentialFile: id.refine(isAbsolute).optional(),
        utcOffsetMinutes: z.int().min(-840).max(840).default(480),
      }).optional(),
    }).optional(),
    snapshotFile: id.refine(isAbsolute).optional(), maxAgeMinutes: z.int().min(1).max(60).default(15),
  }).refine(g => Boolean(g.watch?.api) !== Boolean(g.snapshotFile)),
  ezone: EzoneConfig.optional(), repairPaths: IntakeRepairPaths.optional(),
});
export type IntakeProfile = z.infer<typeof IntakeProfile>;
type Galaxy = IntakeProfile['galaxy'];

export function intakeForWorkbench(profiles: IntakeProfile[], workbenchOrigin?: string) {
  const scopes = new Set<string>();
  const projects = new Set<string>();
  return profiles.filter(profile => {
    const { galaxy, owner } = profile;
    if (profile.workbenchOrigin && profile.workbenchOrigin !== workbenchOrigin) return false;
    if (owner.kind === 'user' && (galaxy.watch?.api || profile.ezone?.allowRepairReview) && !profile.workbenchOrigin)
      return false;
    // One consumer per assignment scope even when two StarMate projects share a checkout.
    const scope = requestHash([galaxy.origin, galaxy.project, galaxy.requirement, galaxy.watch?.processorId ?? galaxy.assignee]);
    if (scopes.has(scope) || projects.has(profile.projectId)) throw new Error('intake_duplicate_assignment');
    scopes.add(scope);
    projects.add(profile.projectId);
    return true;
  });
}

export function bindingId({ projectId, galaxy, owner }: IntakeProfile) {
  return requestHash([projectId, galaxy.origin, galaxy.project, galaxy.requirement, galaxy.assignee, owner]);
}

export function privateJson(file: string) {
  const info = statSync(file);
  if (!info.isFile() || info.size > 2_000_000 || (info.mode & 0o077) ||
      (process.getuid && info.uid !== process.getuid())) throw new Error('intake_private_file_required');
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

export function readProfiles(file: string | undefined): IntakeProfile[] {
  if (!file) return [];
  try {
    const profiles = z.array(IntakeProfile).max(50).parse(privateJson(file));
    if (new Set(profiles.map(p => p.projectId)).size === profiles.length) return profiles;
  } catch { /* Never include raw config values in a startup error. */ }
  throw new Error('intake_profile_invalid');
}

// Links are discovery hints. Never resolve a pasted URL or retain the surrounding message.
export function galaxyLinks(text: string, scope: Galaxy) {
  const issues = new Set<string>();
  const requirements = new Set<string>();
  for (const [raw] of text.matchAll(/https:\/\/[^\s<>"'，。；、！？（）【】]+/gu)) {
    const value = raw.replace(/[),.;\]}]+$/, '');
    if (!value.startsWith(scope.origin + '/') || value.includes('\\')) continue;
    const path = value.slice(scope.origin.length).split(/[?#]/, 1)[0]!;
    const m = /^\/projectInfo\/issue\/([1-9]\d{0,18})\/([1-9]\d{0,18})\/?$/.exec(path);
    if (m && m[1] === scope.project) issues.add(m[2]!);
    if (path === '/projectInfo/requirementList/requirementDetail/' + scope.requirement) requirements.add(scope.requirement);
    if (issues.size >= 50) break;
  }
  return { issues: [...issues], requirements: [...requirements] };
}

export const snapshot = z.strictObject({
  origin, project: number, capturedAt: z.iso.datetime(), processorId:z.int().positive().optional(),
  issues: z.array(z.strictObject({
    issue: number, requirement: number.nullable(), title: z.string().trim().min(1).max(1024),
    status: z.string().min(1).max(30), resolution: z.string().max(60), assignee: id.nullable(),
    priority: z.string().regex(/^(?:P[0-9]|)$/), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
    seenAt: z.iso.datetime().optional(), description: z.string().max(4000).default(''),
  })).max(500),
});

function statusOf(state: string, resolution: string): IntakeIssue['status'] {
  if (state === '已解决') return 'resolved';
  if (state === '已关闭') return 'closed';
  if (resolution !== '未修复') return 'unknown';
  if (state === '新建') return 'new';
  return state === '重新打开' || state === '重开' ? 'reopened' : 'unknown';
}
export type Detail = Pick<IntakeIssue, 'issue'|'requirement'|'title'|'priority'|'status'|'assigned'|'updatedAt'> & { createdAt: string; seenAt: string; description: string };
export const cleanGalaxyText = (value: string, max: number) => sanitizeEvidenceText(value.replace(/glx_[a-zA-Z0-9_-]{12,}/g, '[已隐去]'),
  { maxBytes: max * 4 }).text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0,max);

export function readGalaxy(scope: Galaxy, now = Date.now()) {
  if (!scope.snapshotFile || scope.watch?.api) throw new Error('galaxy_snapshot_disabled');
  return galaxyDetails(scope,snapshot.parse(privateJson(scope.snapshotFile)),now);
}

export function galaxyDetails(scope: Galaxy, data: z.infer<typeof snapshot>, now = Date.now()) {
  const time = Date.parse(data.capturedAt);
  if (data.origin !== scope.origin || data.project !== scope.project || data.processorId !== scope.watch?.processorId || time > now + 30000 ||
      now - time > scope.maxAgeMinutes * 60000 || data.issues.some(i => Date.parse(i.updatedAt) > time + 30000 || Date.parse(i.createdAt) > Date.parse(i.updatedAt) ||
        (i.seenAt && Date.parse(i.seenAt) > time)) ||
      new Set(data.issues.map(i => i.issue)).size !== data.issues.length) throw new Error('galaxy_snapshot_invalid');
  const recent = data.issues.filter(i => i.requirement === scope.requirement && now - Date.parse(i.seenAt ?? data.capturedAt) < scope.maxAgeMinutes*60000);
  const expires = Math.min(time,...recent.map(i => Date.parse(i.seenAt ?? data.capturedAt))) + scope.maxAgeMinutes*60000;
  const issues: Detail[] = recent.map(i => ({
    issue: i.issue, requirement: i.requirement, status: statusOf(i.status, i.resolution),
    title: cleanGalaxyText(i.title, 300), priority: i.priority, createdAt: i.createdAt, updatedAt: i.updatedAt,
    seenAt: i.seenAt ?? data.capturedAt,
    assigned: i.assignee === scope.assignee, description: cleanGalaxyText(i.description, 1000),
  }));
  return { capturedAt: data.capturedAt, issues,expires };
}
