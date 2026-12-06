import { createHash, timingSafeEqual } from 'node:crypto';
import { InboundEnvelope, type TriggerSpec } from '@starmeta-ai/contracts/rd';
import type { InboundDispatcher } from './inbound';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const string = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
const bounded = (value: string, max = 500) => value.slice(0, max);

export function secretMatches(value: string, expected: string): boolean {
  const digest = (input: string) => createHash('sha256').update(input).digest();
  return timingSafeEqual(digest(value), digest(expected));
}

function labels(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => typeof item === 'string' ? item : string(object(item).title || object(item).name)).filter(Boolean) : [];
}

export async function ingestGitlab(cp: InboundDispatcher, payload: unknown, eventType: string, uuid: string) {
  const body = object(payload);
  const projectId = string(object(body.project).id || body.project_id);
  const project = cp.store.listProjects().find((item) => item.gitlab_id && item.gitlab_id === projectId);
  if (!project) return { outcome: 'ignored', results: [] };
  const actor = bounded(string(object(body.user).username || 'system'), 200) || 'system';
  const attrs = object(body.object_attributes);
  let event: 'issue_labeled' | 'issue_assigned' | 'mr_comment' | 'mr_opened' | 'pipeline_failed';
  let text: string;
  let targetRef: string;
  let branch = '';
  let added: string[] = [];
  let mergeRequestIid: string | undefined;
  if (eventType === 'Issue Hook') {
    const change = object(object(body.changes).labels);
    const before = labels(change.previous);
    added = labels(change.current).filter((label) => !before.includes(label));
    if (!string(attrs.iid)) return { outcome: 'ignored', results: [] };
    text = `${string(attrs.title)}\n${string(attrs.description)}`.trim();
    targetRef = `issue#${string(attrs.iid)}`;
    if (added.length) {
      event = 'issue_labeled';
    } else {
      // Issue 指派：只有“新指派”的账号才触发；正文仍是外部数据，不能改变类型。
      const assignees = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => string(object(item).username)).filter(Boolean) : []);
      const assigneeChange = object(object(body.changes).assignees);
      const beforeAssignees = assignees(assigneeChange.previous);
      const currentAssignees = assignees(assigneeChange.current);
      added = (currentAssignees.length ? currentAssignees : assignees(attrs.assignees)).filter((name) => !beforeAssignees.includes(name));
      if (!added.length) return { outcome: 'ignored', results: [] };
      event = 'issue_assigned';
    }
  } else if (eventType === 'Merge Request Hook') {
    // MR 创建：只用平台字段（iid、源分支），描述作为不可信正文写入过程记录。
    if (string(attrs.action) !== 'open' || !string(attrs.iid)) return { outcome: 'ignored', results: [] };
    event = 'mr_opened';
    text = `${string(attrs.title)}\n${string(attrs.description)}`.trim();
    targetRef = `mr!${string(attrs.iid)}`;
    branch = string(attrs.source_branch);
    mergeRequestIid = string(attrs.iid);
  } else if (eventType === 'Note Hook') {
    const allowed = cp.store.getSetting('inbound.gitlab.allowedUsers');
    if (!Array.isArray(allowed) || !allowed.includes(actor)) return { outcome: 'ignored', results: [] };
    const mr = object(body.merge_request);
    if (string(attrs.noteable_type) !== 'MergeRequest' || !string(mr.iid)) return { outcome: 'ignored', results: [] };
    event = 'mr_comment';
    text = string(attrs.note);
    targetRef = `mr!${string(mr.iid)}`;
    branch = string(mr.source_branch);
  } else if (eventType === 'Pipeline Hook') {
    if (string(attrs.status) !== 'failed' || !string(attrs.ref)) return { outcome: 'ignored', results: [] };
    event = 'pipeline_failed';
    branch = string(attrs.ref);
    text = `pipeline failed on ${branch}`;
    targetRef = `pipeline:${branch}`;
  } else return { outcome: 'ignored', results: [] };
  text = bounded(text, 8000);
  targetRef = bounded(targetRef, 300);
  branch = bounded(branch);
  const results = [];
  for (const trigger of cp.store.automation.triggers()) {
    if (trigger.kind !== 'gitlab_event' || trigger.project_id !== project.id) continue;
    const spec = JSON.parse(trigger.spec_json) as TriggerSpec;
    if (spec.kind !== 'gitlab_event' || spec.event !== event) continue;
    if (event === 'issue_labeled' && !added.includes(spec.label ?? '')) continue;
    // 指派对象的账号标识必须就是该规则员工的账号标识（FR-7.1）。
    if (event === 'issue_assigned' && !added.includes(trigger.employee_id)) continue;
    if (event === 'mr_comment' && !text.startsWith(spec.commentPrefix ?? '@starmate')) continue;
    const review = (event === 'mr_comment' || event === 'mr_opened') && /^starmate\/T-/.test(branch)
      ? cp.store.automation.reviewByBranch(project.id, branch) : undefined;
    const envelope = InboundEnvelope.parse({ source: 'gitlab_event', dedupeKey: `gitlab:${trigger.id}:${uuid}`,
      occurredAt: new Date().toISOString(), actor: { kind: 'gitlab_user', externalId: actor }, text,
      refs: { targetRef, event, projectId: bounded(projectId), ...(branch ? { branch } : {}),
        ...(mergeRequestIid ? { mergeRequestIid } : {}) }, triggerId: trigger.id });
    const result = await cp.ingestEnvelope(envelope, trigger.id, review ? { reviewTaskId: review.id, reviewBranch: branch } : {});
    results.push(result);
    if (review && result.outcome === 'reworked') break;
  }
  return { outcome: results.length ? 'processed' : 'ignored', results };
}
