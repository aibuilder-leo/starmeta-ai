import { z } from 'zod';
import type { MeetingReceipt } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { ensureChangeRequestTable } from '../change-request-store';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.int().positive();
const envelope = z.object({repository:z.object({id:positive,full_name:z.string().max(200)}),
  installation:z.object({id:positive}).optional()});
const merge = z.object({action:z.literal('closed'),pull_request:z.object({merged:z.literal(true),number:positive,
  merged_at:z.iso.datetime(),merge_commit_sha:sha,head:z.object({sha}),base:z.object({ref:z.string().min(1).max(200)})})});
const deployment = z.object({deployment:z.object({id:positive,sha,environment:z.string().trim().min(1).max(80)}),
  deployment_status:z.object({id:positive,created_at:z.iso.datetime(),state:z.enum(['error','failure','inactive','pending','in_progress','queued','success'])})});

// Called only after the existing GitHub signature check. Delivery signals never start work or approve an action.
export function recordDeliverySignal(db:Db,event:string,payload:unknown) {
  if (event!=='pull_request' && event!=='deployment_status') return 0;
  const env=envelope.safeParse(payload).data;
  if (!env) return 0;
  let head:string,kind:string,label:string,state:string,ref:string,at:string,base:string|null=null;
  if (event==='pull_request') {
    const pr=merge.safeParse(payload).data?.pull_request;
    if (!pr) return 0;
    head=pr.head.sha;kind='merge';label=String(pr.number);state='merged';ref=pr.merge_commit_sha;at=pr.merged_at;base=pr.base.ref;
  } else {
    const pair=deployment.safeParse(payload).data;
    if (!pair) return 0;
    head=pair.deployment.sha;kind='deploy';label=pair.deployment.environment;
    state=pair.deployment_status.state;ref=String(pair.deployment_status.id);at=pair.deployment_status.created_at;
  }
  const {repository,installation}=env;
  return db.run(`INSERT INTO delivery_signals(project_id,repository_id,sha,kind,label,state,reference,at)
    SELECT c.project_id,c.provider_repo_id,?,?,?,?,?,? FROM repository_connections c
    JOIN projects p ON p.id=c.project_id JOIN github_source_subscriptions s ON s.project_id=c.project_id AND s.enabled=1
    WHERE c.provider_repo_id=? AND lower(c.repository)=lower(?) AND julianday(?)>=julianday(s.enabled_since)
      AND (? IS NULL OR p.base_branch=?) AND (c.source='github-token' OR (c.source='github-app' AND c.installation_id=?))
    ON CONFLICT(project_id,repository_id,sha,kind,label) DO UPDATE SET state=excluded.state,reference=excluded.reference,at=excluded.at
     WHERE julianday(excluded.at)>julianday(delivery_signals.at) OR (excluded.kind='deploy' AND excluded.at=delivery_signals.at
       AND CAST(excluded.reference AS INTEGER)>CAST(delivery_signals.reference AS INTEGER))`,
    head,kind,label,state,ref,at,String(repository.id),repository.full_name,at,base,base,installation?.id??null).changes;
}

export function deliveryReceipt(db:Db, projectId:string, taskId:string):MeetingReceipt|undefined {
  const row=db.get<{sha:string; version:number; passed:number; tests:string; evidenceId:string; iid:number|null; at:string}>(`
    SELECT e.commit_sha AS sha,e.delivery_version AS version,e.id AS evidenceId,e.passed,e.tests_json AS tests,e.created_at AS at,
      CASE WHEN json_valid(a.data_json) AND json_type(a.data_json,'$.mr.simulated')='false'
        AND json_extract(a.data_json,'$.mr.sha')=e.commit_sha THEN json_extract(a.data_json,'$.mr.iid') END AS iid
    FROM tasks t JOIN artifacts a ON a.task_id=t.id AND a.delivery_version=t.delivery_version AND a.kind='coding_delivery'
    JOIN evidence e ON e.id=a.evidence_id AND e.task_id=t.id AND e.delivery_version=a.delivery_version
      AND e.base_sha=a.base_sha AND e.commit_sha=a.sha256 AND e.stale=0
      AND a.rowid=(SELECT max(x.rowid) FROM artifacts x WHERE x.task_id=t.id AND x.delivery_version=t.delivery_version AND x.kind IN ('coding_delivery','report'))
    WHERE t.id=? AND t.project_id=? AND t.deleted_at IS NULL AND t.trial=0 AND t.delivery_version>0
    ORDER BY a.rowid DESC LIMIT 1`,taskId,projectId);
  if (!row || !sha.safeParse(row.sha).success) return;
  const number=positive.safeParse(row.iid).data;
  const tracking=number && ensureChangeRequestTable(db) ? db.get<{state:MeetingReceipt['merge']}>(`
     SELECT state FROM change_request_states WHERE task_id=? AND iid=? AND checked_at>=?`,taskId,number,row.at) : undefined;
  const signals=` FROM delivery_signals d JOIN repository_connections c ON c.project_id=d.project_id
      AND c.provider_repo_id=d.repository_id JOIN github_source_subscriptions s ON s.project_id=c.project_id AND s.enabled=1
      WHERE d.project_id=? AND julianday(d.at)>=julianday(s.enabled_since) AND julianday(d.at)>=julianday(?)`;
  const merged=number !== undefined ? db.get<{reference:string}>('SELECT d.reference'+signals+
    " AND d.sha=? AND d.kind='merge' AND d.label=?",projectId,row.at,row.sha,String(number)) : undefined;
  const releases=db.all<MeetingReceipt['releases'][number]>(`SELECT target.name AS environment,r.state,r.updated_at AS at,r.id AS reference
    FROM releases r JOIN deploy_targets target ON r.target_id=target.id AND target.project_id=?
    JOIN tasks t ON t.id=r.task_id AND t.project_id=target.project_id AND t.trial=0 AND t.deleted_at IS NULL
    WHERE t.id=? AND r.sha IN (?,?) AND r.created_at>=? ORDER BY r.updated_at DESC LIMIT 10`,
    projectId,taskId,row.sha,merged?.reference??row.sha,row.at);
  releases.push(...db.all<MeetingReceipt['releases'][number]>('SELECT d.label AS environment,d.state,d.at,d.reference'+signals+
    " AND d.kind='deploy' AND d.sha IN (?,?) ORDER BY d.at DESC LIMIT 10",projectId,row.at,row.sha,merged?.reference??row.sha));
  let records:unknown;
  try {records=JSON.parse(row.tests);} catch { /* Keep the current receipt unverified. */ }
  const tests=z.array(z.object({status:z.string(),simulated:z.boolean().optional(),exitCode:z.number().nullable(),
    failed:z.number(),unknown:z.number(),notRun:z.number()})).safeParse(records).data;
  const real=tests?.filter(t=>!t.simulated)??[];
  const passed=row.passed===1 && real.length===tests?.length && real.every(t=>t.status==='pass' && t.exitCode===0 &&
    !t.failed && !t.unknown && !t.notRun);
  return {sha:row.sha,version:row.version,evidenceId:row.evidenceId,merge:merged?'merged':tracking?.state??'unknown',
    ...(number?{number}:{}),tests:real.length&&passed?'passed':real.some(t=>t.status==='fail'||t.failed>0)?'failed':'unknown',releases};
}
