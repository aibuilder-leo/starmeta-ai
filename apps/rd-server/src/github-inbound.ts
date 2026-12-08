import { createHmac, timingSafeEqual } from 'node:crypto';
import { InboundEnvelope, type TriggerSpec } from '@starmeta-ai/contracts/rd';
import type { InboundDispatcher } from './inbound';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const string = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
const bounded = (value: string, max = 500) => value.slice(0, max);

export function verifyGithubSignature(rawBody: string | Buffer, signatureHeader: string, secret: string): boolean {
  if (!secret || !signatureHeader.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const left = Buffer.from(signatureHeader, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function ingestGithub(cp: InboundDispatcher, payload: unknown, eventName: string, deliveryId: string) {
  const body = object(payload);
  const repoFullName = string(object(body.repository).full_name);
  if (!repoFullName || !deliveryId) return { outcome: 'ignored', results: [] };
  const project = cp.store.listProjects().find((item) => {
    const settings = JSON.parse(item.settings_json || '{}') as { remoteProjectRef?: string };
    return settings.remoteProjectRef === repoFullName || item.gitlab_id === repoFullName || item.display_http_url.includes(repoFullName);
  });
  if (!project) return { outcome: 'ignored', results: [] };
  const actor = bounded(string(object(body.sender).login || 'system'), 200) || 'system';
  let event: 'issue_labeled' | 'issue_assigned' | 'mr_comment' | 'mr_opened' | 'pipeline_failed';
  let text: string;
  let targetRef: string;
  let branch = '';
  let added: string[] = [];
  let mergeRequestIid: string | undefined;

  const action = string(body.action);
  if (eventName === 'issues') {
    const issue = object(body.issue);
    const num = string(issue.number);
    if (!num) return { outcome: 'ignored', results: [] };
    text = `${string(issue.title)}\n${string(issue.body)}`.trim();
    targetRef = `issue#${num}`;
    if (action === 'labeled') {
      const lbl = string(object(body.label).name);
      if (!lbl) return { outcome: 'ignored', results: [] };
      added = [lbl];
      event = 'issue_labeled';
    } else if (action === 'assigned') {
      const assignee = string(object(body.assignee).login);
      if (!assignee) return { outcome: 'ignored', results: [] };
      added = [assignee];
      event = 'issue_assigned';
    } else return { outcome: 'ignored', results: [] };
  } else if (eventName === 'pull_request') {
    const pr = object(body.pull_request);
    const num = string(pr.number || body.number);
    if (action !== 'opened' || !num) return { outcome: 'ignored', results: [] };
    event = 'mr_opened';
    text = `${string(pr.title)}\n${string(pr.body)}`.trim();
    targetRef = `pr#${num}`;
    branch = string(object(pr.head).ref);
    mergeRequestIid = num;
  } else if (eventName === 'issue_comment') {
    const issue = object(body.issue);
    if (!issue.pull_request || action !== 'created') return { outcome: 'ignored', results: [] };
    const allowed = cp.store.getSetting('inbound.github.allowedUsers');
    if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(actor)) return { outcome: 'ignored', results: [] };
    const num = string(issue.number);
    if (!num) return { outcome: 'ignored', results: [] };
    event = 'mr_comment';
    text = string(object(body.comment).body);
    targetRef = `pr#${num}`;
  } else if (eventName === 'workflow_run') {
    const wf = object(body.workflow_run);
    if (action !== 'completed' || string(wf.conclusion) !== 'failure') return { outcome: 'ignored', results: [] };
    branch = string(wf.head_branch);
    if (!branch) return { outcome: 'ignored', results: [] };
    event = 'pipeline_failed';
    text = `workflow ${string(wf.name || 'ci')} failed on ${branch}`;
    targetRef = `workflow:${branch}`;
  } else return { outcome: 'ignored', results: [] };

  text = bounded(text, 8000);
  targetRef = bounded(targetRef, 300);
  branch = bounded(branch);
  const results = [];
  for (const trigger of cp.store.automation.triggers()) {
    if (trigger.kind !== 'gitlab_event' || trigger.project_id !== project.id) continue;
    const spec = JSON.parse(trigger.spec_json) as TriggerSpec;
    if (spec.kind !== 'gitlab_event' || spec.event !== event) continue;
    if (spec.provider && spec.provider !== 'github') continue;
    if (event === 'issue_labeled' && !added.includes(spec.label ?? '')) continue;
    if (event === 'issue_assigned' && !added.includes(trigger.employee_id)) continue;
    if (event === 'mr_comment' && !text.startsWith(spec.commentPrefix ?? '@starmate')) continue;
    const review = (event === 'mr_comment' || event === 'mr_opened') && /^starmate\/T-/.test(branch)
      ? cp.store.automation.reviewByBranch(project.id, branch) : undefined;
    const envelope = InboundEnvelope.parse({
      source: 'gitlab_event',
      dedupeKey: `github:${trigger.id}:${deliveryId}`,
      occurredAt: new Date().toISOString(),
      actor: { kind: 'gitlab_user', externalId: actor },
      text,
      refs: {
        targetRef, event, provider: 'github', projectId: bounded(repoFullName),
        ...(branch ? { branch } : {}),
        ...(mergeRequestIid ? { mergeRequestIid } : {}),
      },
      triggerId: trigger.id,
    });
    const result = await cp.ingestEnvelope(envelope, trigger.id, review ? { reviewTaskId: review.id, reviewBranch: branch } : {});
    results.push(result);
    if (review && result.outcome === 'reworked') break;
  }
  return { outcome: results.length ? 'processed' : 'ignored', results };
}
