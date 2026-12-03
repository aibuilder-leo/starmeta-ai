import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { P1GateDecisions } from './gate-decisions';
import type { SqliteProjectAccess } from './project-access';

interface PendingGate {
  gateId: string; projectId: string; taskId: string; version: number; epoch: number; actorId: string; issuer: string;
}

export function createWritableGateDecisions(db: Db, access: SqliteProjectAccess, cp: ControlPlane): P1GateDecisions {
  return new P1GateDecisions(db, access, {
    apply: (transaction, input) => cp.applyP1Gate(transaction, input),
    async resume(gateId) {
      // The decision and resume intent were committed together. Never restart a command whose attempt already began.
      const pending = db.all<PendingGate>(`
        SELECT g.gate_id AS gateId, g.project_id AS projectId, t.id AS taskId, t.version, t.lease_epoch AS epoch,
          g.actor_id AS actorId, g.issuer
        FROM tasks t JOIN runs r ON r.task_id=t.id AND r.ended_at IS NULL
        JOIN run_events e ON e.task_id=t.id AND e.run_id=r.id AND e.type='p1.gate.resume'
        JOIN p1_gate_decision_requests g ON g.gate_id=json_extract(e.payload_json,'$.gateId') AND g.task_id=t.id
        WHERE (? IS NULL OR g.gate_id=?) AND t.state IN ('running','verifying') AND t.stopping=0
          AND t.version=json_extract(e.payload_json,'$.version') AND t.lease_epoch=json_extract(e.payload_json,'$.epoch')
          AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id=r.id AND a.rowid>json_extract(e.payload_json,'$.lastAttempt'))
        ORDER BY e.id`, gateId ?? null, gateId ?? null);
      for (const row of pending) {
        const caller = { kind: 'user' as const, subjectId: row.actorId, issuer: row.issuer, traceId: row.gateId };
        if (access.allows(caller, 'approve_gate', { projectId: row.projectId, kind: 'gate', taskId: row.taskId, resourceId: row.gateId })) {
          await cp.wakeP1Gate(row.taskId, row.version, row.epoch);
        }
      }
    },
  });
}
