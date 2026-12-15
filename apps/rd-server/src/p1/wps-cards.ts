import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ErrorCodes, RdError, WpsCardAction, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { FastifyRequest } from 'fastify';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import type { P1HttpOptions } from './http';

export const cardRoute = '/hooks/wps/card-action';
export function cardEnabled() {
  return process.env.STARMATE_WPS_CARDS === '1' && Boolean(process.env.STARMATE_WPS_CARD_SIGNING_SECRET) &&
    Boolean(process.env.STARMATE_WPS_CARD_ADAPTER);
}

// A trusted card adapter verifies the upstream WPS interaction and signs only this reduced payload.
// The legacy synthetic WPS secret cannot authorize an enterprise action.
export function signedCard(req: FastifyRequest) {
  const secret = process.env.STARMATE_WPS_CARD_SIGNING_SECRET;
  const timestamp = req.headers['x-wps-timestamp'], signature = req.headers['x-wps-signature'];
  if (!secret || !Buffer.isBuffer(req.body) || typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now()/1000 - Number(timestamp)) > 300 || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const digest = createHmac('sha256',secret).update(timestamp + '.').update(req.body).digest();
  return timingSafeEqual(digest,Buffer.from(signature,'hex'));
}

export function issueApprovalCard(db: Db, taskId: string, kind: string, recipient: string, bindingVersion: number, now: number) {
  if (!cardEnabled() || (kind !== 'gate' && kind !== 'review')) return;
  const task = db.get<{ version: number; delivery_version: number; created_by_user_id: string }>('SELECT version,delivery_version,created_by_user_id FROM tasks WHERE id=?', taskId);
  if (!task || task.created_by_user_id === recipient) return;
  if (kind === 'review') {
    // WPS 不能逐项核对。与 decideP1 一致，只读本版交付绑定的证据，不能用最近一次验证替代。
    const delivery = db.get<{ checks_json: string | null }>(`
      SELECT e.checks_json FROM artifacts a
      LEFT JOIN evidence e ON e.task_id=a.task_id AND e.id=a.evidence_id AND e.delivery_version=a.delivery_version
      WHERE a.task_id=? AND a.delivery_version=? AND a.kind IN ('coding_delivery','report')
      ORDER BY a.rowid DESC LIMIT 1`,taskId,task.delivery_version);
    if (!delivery?.checks_json || (JSON.parse(delivery.checks_json) as Array<{ result: string }>).some(check => check.result === 'unverified')) return;
  }
  const gate = kind === 'gate' && db.get<{ id: string }>("SELECT id FROM gates WHERE session_id=? AND state='pending' ORDER BY created_at DESC LIMIT 1",taskId);
  if (kind === 'gate' && !gate) return;
  const cardId = randomUUID();
  db.run('INSERT INTO wps_approval_cards(id,task_id,version,gate_id,delivery,recipient,binding_version,expires_at) VALUES(?,?,?,?,?,?,?,?)',
    cardId,taskId,task.version,gate ? gate.id : null,gate ? null : task.delivery_version,recipient,bindingVersion,now+1800000);
  return { cardId, action: 'approve' as const, label: '批准', view: '看改动', path: '/#/v3/g/' + encodeURIComponent(taskId) + '?focus=diff' };
}

export async function applyCard(cp: ControlPlane, options: P1HttpOptions, raw: unknown) {
  const input = WpsCardAction.parse(raw);
  const integration = options.integrations;
  const deny = (): never => { throw new RdError(ErrorCodes.forbidden,'审批身份不可用'); };
  if (!integration || options.preview || !cardEnabled()) return deny();
  const { db,port } = integration;
  const row = db.get<{ recipient:string; version:number; gate_id:string|null; delivery:number; binding_version:number; task_id:string;
    expires_at:number; state:string; issuer:string; creator:string }>(
    'SELECT c.*,u.issuer,t.created_by_user_id AS creator FROM wps_approval_cards c JOIN auth_users u ON c.recipient=u.id JOIN tasks t ON t.id=c.task_id WHERE c.id=?',input.cardId);
  if (!row || row.creator === row.recipient) return deny();
  const task = cp.store.mustTask(row.task_id), projectId = task.project_id;
  const wps = port.readBinding(db,{ kind:'wps',projectId })?.view;
  const member = port.readBinding(db,{ kind:'wps_member',projectId,userId:row.recipient });
  if (wps?.state !== 'ready' || !('tenantId' in wps) || input.tenantId !== wps.tenantId ||
    row.binding_version !== wps.version || member?.wpsBindingVersion !== wps.version ||
    member.view.state !== 'verified' || !('wpsUserId' in member.view) || member.view.wpsUserId !== input.wpsUserId ||
    member.view.tenantId !== input.tenantId || member.view.userId !== row.recipient) return deny();
  const caller: CallerContext = { kind:'user',issuer:row.issuer,subjectId:row.recipient,traceId:randomUUID() };
  options.access.require(caller,'read',{kind:'task',projectId,taskId:task.id});
  if (row.state === 'approved') return { state:'approved', summary:'已批准' };
  if (Date.now() >= row.expires_at || task.version !== row.version || (!row.gate_id && row.delivery !== task.delivery_version) ||
    (row.gate_id && !db.get("SELECT 1 FROM gates WHERE id=? AND session_id=? AND state='pending'",row.gate_id,task.id)))
    return { state:'expired',summary:'卡片已过期，请查看最新任务' };
  const key = 'wps-card:' + input.cardId;
  if (row.gate_id) {
    if (!options.gates) return deny();
    options.gates.decide(caller,task.id,row.gate_id,{ expectedVersion:row.version,decision:'approve' },key);
    await options.gates.drain(row.gate_id);
  } else {
    await cp.decide(task.id,row.delivery,{ decision:'accept',expectedVersion:row.version },key,
      { caller,decisions:options.decisions,...(options.growth ? {growth:options.growth.growth} : {}) });
  }
  db.run("UPDATE wps_approval_cards SET state='approved' WHERE id=?",input.cardId);
  cp.store.audit('wps.card_approved',input.cardId,{ taskId:task.id });
  return { state:'approved',summary:'已批准' };
}
