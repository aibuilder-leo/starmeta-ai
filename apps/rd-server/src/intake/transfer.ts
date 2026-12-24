import { z } from 'zod';
import { IntakeIssue, requestHash } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { conflict, denied } from './claims';
import type { IntakeProfile } from './galaxy';

// A server-side handover records observations only. The destination still has to
// authorize its own employee and read a complete fresh list before dispatching.
const timestamp = z.iso.datetime();
const observed = IntakeIssue.pick({ issue:true, round:true, assigned:true, status:true, updatedAt:true }).extend({
  seenAt:timestamp, digest:z.string().regex(/^sha256:[0-9a-f]{64}$/),
  claim:z.string().regex(/^T-[0-9]{1,18}$/).nullable(), ignored:z.boolean(),
  recovery:z.strictObject({
    taskId:z.string().regex(/^tsk_[0-9a-f]{8}$/),cardId:z.string().regex(/^galaxy-[0-9a-f]{48}$/),
    acceptedAt:timestamp,baseSha:z.string().regex(/^[0-9a-f]{40}$/),
    failure:z.enum(['runtime_model_upstream','runtime_timeout']),deliveryVersion:z.literal(0),
    clean:z.literal(true),published:z.literal(false),
  }).optional(),
});
export const IntakeTransfer = z.strictObject({
  scope:z.string(), armedAt:timestamp, stoppedAt:timestamp,
  items:z.array(observed).refine(items=>new Set(items.map(row=>row.issue)).size===items.length),
});
export type IntakeTransfer = z.infer<typeof IntakeTransfer>;

export function transferScope({galaxy:g}:IntakeProfile) {
  return requestHash([g.origin,g.watch?.api?.spaceId,g.project,g.requirement,g.assignee,g.watch?.processorId]);
}

export function transferIntoEmptyBinding(db:Db, id:string, profile:IntakeProfile, data:IntakeTransfer) {
  if (data.scope !== transferScope(profile) || Date.parse(data.armedAt)>Date.parse(data.stoppedAt) ||
      Date.parse(data.stoppedAt)>Date.now()+30_000) return denied();
  if (db.get('SELECT 1 FROM intake_items WHERE binding=?',id)) return conflict();
  for (const item of data.items) {
    if (Date.parse(item.seenAt)>Date.parse(data.stoppedAt)+30_000 || (item.claim && item.ignored)) return denied();
    const {issue,round,status,assigned,seenAt,updatedAt,claim}=item;
    const detail = {issue,requirement:profile.galaxy.requirement,status,assigned,updatedAt,seenAt,
      title:'等待重新核验',description:'',priority:''};
    const reason = claim ? '迁移前已接单 '+claim+'，原任务保留，不重复派发' : item.ignored ? '本轮已忽略' : '等待重新核验';
    db.run('INSERT INTO intake_items(binding,issue,round,version,detail_json,digest,decision,reason,updated_at) '+
      'VALUES(?,?,?,1,?,?,?,?,?)',id,issue,round,JSON.stringify(detail),item.digest,
      claim?'transferred':item.ignored?'ignored':'hint',reason,updatedAt);
    if (claim) db.run('INSERT INTO intake_events VALUES(?,?,?,?,?)',id,requestHash([issue,round,claim]),
      'issue:'+issue,'claim.transferred',data.stoppedAt);
    const recovery=item.recovery;
    if (recovery) {
      if (!claim || !assigned || !['new','reopened'].includes(status) ||
          Date.parse(recovery.acceptedAt)>Date.parse(data.stoppedAt) || db.get('SELECT 1 FROM tasks WHERE id=?',recovery.taskId))
        return denied();
      db.run('INSERT INTO intake_recoveries(binding,issue,round,digest,task_id,card_id,accepted_at,public_number,base_sha,grant_version) '+
        'VALUES(?,?,?,?,?,?,?,?,?,1)',id,issue,round,item.digest,recovery.taskId,recovery.cardId,recovery.acceptedAt,claim,recovery.baseSha);
    }
  }
}
