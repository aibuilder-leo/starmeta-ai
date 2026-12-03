import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError, ExecutionInput, ExecutionSpec, transitionExecution,
  type ExecutionHandleState, type ExecutionTransition, type RunnerKind } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';

export interface ExecutionHandleRow {
  id: string; session_id: string; run_id: string; attempt_id: string; runner_id: string; runner_kind: RunnerKind;
  epoch: number; submission_id: string; state: ExecutionHandleState; remote_ref: string | null;
  lease_until: string | null; cursor: number; result_json: string | null; created_at: string; updated_at: string;
}

export class ExecutionStore {
  constructor(private readonly db: Db, private readonly now: () => string) {}

  insert(input: { sessionId: string; runId: string; attemptId: string; runnerId: string; runnerKind: RunnerKind; epoch: number; submissionId: string;
    request?: { spec: ExecutionSpec; input: ExecutionInput; sourceBundlePath: string; sourceHead: string } }): ExecutionHandleRow {
    const id = `exec_${randomUUID()}`; const now = this.now();
    this.db.tx(() => {
      this.db.run(`INSERT INTO execution_handles(id,session_id,run_id,attempt_id,runner_id,runner_kind,epoch,submission_id,state,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'submitting',?,?)`, id, input.sessionId, input.runId, input.attemptId, input.runnerId, input.runnerKind,
      input.epoch, input.submissionId, now, now);
      if (input.request) this.db.run('INSERT INTO execution_requests(handle_id,spec_json,input_json,source_bundle_path,source_head) VALUES (?,?,?,?,?)',
        id, JSON.stringify(input.request.spec), JSON.stringify(input.request.input), input.request.sourceBundlePath, input.request.sourceHead);
    });
    return this.must(id);
  }
  get(id: string): ExecutionHandleRow | undefined {
    return this.db.get('SELECT * FROM execution_handles WHERE id = ?', id);
  }
  must(id: string): ExecutionHandleRow {
    const row = this.get(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '执行记录不存在');
    return row;
  }
  bySubmission(submissionId: string): ExecutionHandleRow | undefined {
    return this.db.get('SELECT * FROM execution_handles WHERE submission_id = ?', submissionId);
  }
  request(id: string): { spec: ExecutionSpec; input: ExecutionInput; sourceBundlePath: string; sourceHead: string } {
    const row = this.db.get<{ spec_json: string; input_json: string; source_bundle_path: string; source_head: string; input_redacted: number }>(
      'SELECT * FROM execution_requests WHERE handle_id = ?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, '执行输入不存在');
    if (row.input_redacted) throw new Error('execution.input_redacted');
    return { spec: ExecutionSpec.parse(JSON.parse(row.spec_json)), input: ExecutionInput.parse(JSON.parse(row.input_json)),
      sourceBundlePath: row.source_bundle_path, sourceHead: row.source_head };
  }
  sourceBundlePath(id: string): string {
    const row = this.db.get<{ source_bundle_path: string }>('SELECT source_bundle_path FROM execution_requests WHERE handle_id = ?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, '执行输入不存在');
    return row.source_bundle_path;
  }
  forSession(sessionId: string): ExecutionHandleRow[] {
    return this.db.all('SELECT * FROM execution_handles WHERE session_id = ? ORDER BY rowid', sessionId);
  }
  last(sessionId: string): ExecutionHandleRow | undefined {
    return this.db.get('SELECT * FROM execution_handles WHERE session_id = ? ORDER BY rowid DESC LIMIT 1', sessionId);
  }
  unsettled(): ExecutionHandleRow[] {
    return this.db.all("SELECT * FROM execution_handles WHERE state NOT IN ('succeeded','failed','stopped_confirmed') ORDER BY rowid");
  }
  settledBefore(at: string): ExecutionHandleRow[] {
    return this.db.all<ExecutionHandleRow>("SELECT * FROM execution_handles WHERE runner_kind = 'cloud' AND state IN ('succeeded','failed','stopped_confirmed') AND updated_at <= ?", at);
  }
  settleLocalAfterRestart(runId?: string): void {
    for (const row of this.unsettled().filter((item) => item.runner_kind === 'local' && (runId === undefined || item.run_id === runId))) {
      let current = row;
      if (current.state === 'submitting') { this.transition(current.id, 'reject'); continue; }
      if (current.state === 'accepted' || current.state === 'running') current = this.transition(current.id, 'cancel');
      if (current.state === 'reconciling') { this.transition(current.id, 'reconciled_stopped'); continue; }
      if (current.state === 'cancel_requested' || current.state === 'stop_unconfirmed') this.transition(current.id, 'confirm_stop');
    }
  }
  countRunning(runnerId: string): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM execution_handles WHERE runner_id = ? AND state IN ('submitting','accepted','running','cancel_requested','stop_unconfirmed','reconciling')", runnerId)?.n ?? 0;
  }
  transition(id: string, event: ExecutionTransition, fields: { remoteRef?: string | null; leaseUntil?: string | null; result?: unknown } = {}): ExecutionHandleRow {
    const current = this.must(id); const next = transitionExecution(current.state, event);
    const result = this.db.run(`UPDATE execution_handles SET state = ?,remote_ref = ?,lease_until = ?,result_json = ?,updated_at = ?
      WHERE id = ? AND state = ? AND epoch = ?`, next, fields.remoteRef === undefined ? current.remote_ref : fields.remoteRef,
    fields.leaseUntil === undefined ? current.lease_until : fields.leaseUntil,
    fields.result === undefined ? current.result_json : JSON.stringify(fields.result), this.now(), id, current.state, current.epoch);
    if (!result.changes) throw new RdError(ErrorCodes.version_conflict, '执行状态已变化');
    return this.must(id);
  }
  advanceCursor(id: string, epoch: number, seq: number): boolean {
    const result = this.db.run('UPDATE execution_handles SET cursor = ?,updated_at = ? WHERE id = ? AND epoch = ? AND cursor = ?',
      seq, this.now(), id, epoch, seq - 1);
    return result.changes === 1;
  }
  renew(id: string, epoch: number, leaseUntil: string): boolean {
    const result = this.db.run(`UPDATE execution_handles SET lease_until = ?,updated_at = ? WHERE id = ? AND epoch = ?
      AND state IN ('accepted','running')`, leaseUntil, this.now(), id, epoch);
    return result.changes === 1;
  }
}
