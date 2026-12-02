import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodingArtifacts, EvidenceText } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import { hire, removeTestDir, tempServer } from './helpers';

interface DeliverySnapshot {
  version: number;
  codingArtifacts: CodingArtifacts;
  evidence: { baseSha: string; commitSha: string; tests: Array<{ log: EvidenceText }> };
}
const frozenContent = (delivery: DeliverySnapshot) => JSON.stringify({ evidence: delivery.evidence, codingArtifacts: delivery.codingArtifacts });

describe('coding delivery snapshots', () => {
  it('keeps v1 diff and command output immutable through rework, live edits and restart', async () => {
    const opened = tempServer();
    let released = false;
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 frozen coding evidence', employeeId: employee.id, projectId: 'prj_demo', requestId: 'frozen-evidence-create' }, 'frozen-evidence-create');
      const planned = await opened.cp.savePlan(created.body.task.id, { expectedVersion: created.body.task.version, delivery: 'diff' }, 'frozen-evidence-plan');
      const started = await opened.cp.start(created.body.task.id, { expectedVersion: planned.body.task.version, planVersionId: planned.body.plan!.id }, 'frozen-evidence-start');
      expect(started.body.task.state).toBe('review');
      expect(started.body.task.updatedAt).toBe(opened.cp.store.mustTask(created.body.task.id).updated_at);
      const first = (started.body.deliveries as DeliverySnapshot[]).find((item) => item.version === 1)!;
      expect(first.codingArtifacts.status).toBe('available');
      expect(first.codingArtifacts.commitSha).toBe(first.evidence.commitSha);
      expect(first.codingArtifacts.baseSha).toBe(first.evidence.baseSha);
      expect(first.codingArtifacts.patch.text).toContain('starmate-note.txt');
      expect(first.evidence.tests[0]!.log.text).toContain('STARMATE_RESULT passed=1 failed=0');
      const frozen = frozenContent(first);
      const reworked = await opened.cp.decide(created.body.task.id, 1, { expectedVersion: started.body.task.version, decision: 'reject', comment: '修正一次' }, 'frozen-evidence-rework');
      expect(reworked.body.task.state).toBe('review');
      const versions = reworked.body.deliveries as DeliverySnapshot[];
      expect(frozenContent(versions.find((item) => item.version === 1)!)).toBe(frozen);
      expect(versions.find((item) => item.version === 2)!.codingArtifacts.commitSha).not.toBe(first.codingArtifacts.commitSha);
      const row = opened.cp.store.mustTask(created.body.task.id);
      writeFileSync(join(row.workspace_path!, 'src/starmate-note.txt'), 'unverified subsequent local edit');
      await opened.release(); released = true;
      const restarted = openServer(opened.dir);
      try {
        const after = restarted.cp.getTask(created.body.task.id);
        expect(frozenContent((after.deliveries as DeliverySnapshot[]).find((item) => item.version === 1)!)).toBe(frozen);
        expect(after.evidence?.codingArtifacts?.patch.text).not.toContain('unverified subsequent local edit');
        expect(after.task.updatedAt).toBe(restarted.cp.store.mustTask(created.body.task.id).updated_at);
        expect(restarted.cp.getTask(created.body.task.id).task.updatedAt).toBe(after.task.updatedAt);
      } finally { await restarted.release(); }
    } finally { if (!released) await opened.release(); removeTestDir(opened.dir); }
  });

  it('reports old delivery evidence as missing without manufacturing it from a newer artifact', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const created = await opened.cp.createTask({ goal: '【跳过澄清】 legacy evidence', employeeId: employee.id, projectId: 'prj_demo', requestId: 'legacy-create' }, 'legacy-create');
      const planned = await opened.cp.savePlan(created.body.task.id, { expectedVersion: created.body.task.version, delivery: 'diff' }, 'legacy-plan');
      const started = await opened.cp.start(created.body.task.id, { expectedVersion: planned.body.task.version, planVersionId: planned.body.plan!.id }, 'legacy-start');
      const evidence = started.body.evidence!;
      const { codingArtifacts: _artifact, ...legacyEvidence } = evidence;
      const tests = evidence.tests.map(({ log: _log, ...test }) => test);
      opened.cp.store.putArtifact({ taskId: created.body.task.id, deliveryVersion: 5, kind: 'coding_delivery', path: '', sha256: evidence.commitSha, baseSha: evidence.baseSha, data: { evidence: { ...legacyEvidence, tests }, mr: null } });
      const historical = (opened.cp.getTask(created.body.task.id).deliveries as DeliverySnapshot[]).find((item) => item.version === 5)!;
      expect(historical.codingArtifacts).toMatchObject({ status: 'unavailable', reason: 'legacy_not_recorded', totals: null, patch: { text: '' } });
      expect(historical.evidence.tests[0]!.log).toMatchObject({ status: 'unavailable', reason: 'legacy_not_recorded', text: '' });
      expect(opened.cp.getTask(created.body.task.id).evidence?.codingArtifacts?.status).toBe('available');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
