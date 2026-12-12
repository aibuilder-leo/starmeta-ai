import { expect, it, vi } from 'vitest';
import { EvaluationBody, evaluationLabel } from '@starmeta-ai/contracts/rd';
import { importEvaluations } from '../scripts/import-evaluations';
import { MinuteLimit, RateLimited } from '../src/limits';

it('imports CSV with embedded commas and quotes and JSON through the same API without printing content', async () => {
  const imported: unknown[] = [];
  const send = vi.fn<typeof fetch>(async (url, init) => {
    expect(url).toBe('https://example.test/rd-api/api/employees/emp_1/evaluations');
    expect(init?.redirect).toBe('error');
    imported.push(EvaluationBody.parse(JSON.parse(String(init?.body))));
    return Response.json({ evaluation: { id: 'ok' } });
  });
  const rows = 'employeeId,projectId,taskId,score,dimensions,note\r\nemp_1,p,,0.8,"{""testing"":0.7}","a,b"\r\nemp_2,p,,3,{},bad';
  const result = await importEvaluations(rows, 'https://example.test/rd-api', {}, send);
  expect(result).toEqual({ total: 2, succeeded: 1, failed: 1, failedRows: [2] });
  expect(imported[0]).toMatchObject({ dimensions: { testing: 0.7 }, note: 'a,b' });
  const json = JSON.stringify([{ employeeId: 'emp_1', projectId: 'p', score: 0.8, dimensions: { testing: 0.7 }, note: 'a,b' }]);
  await importEvaluations(json, 'https://example.test/rd-api', {}, send);
  expect(imported[1]).toEqual(imported[0]);
  await expect(importEvaluations(json, 'http://example.test', {}, send)).rejects.toThrow('invalid_origin');
  expect(evaluationLabel('conventions')).toBe('规范遵守');
  expect(evaluationLabel('效率')).toBe('效率');
});

it('enforces independent rolling minute windows', () => {
  const limit = new MinuteLimit(2);
  limit.take('a', 1); limit.take('a', 1000);
  expect(() => limit.take('a', 60000)).toThrow(RateLimited);
  expect(() => limit.take('b', 60000)).not.toThrow();
  expect(() => limit.take('a', 60001)).not.toThrow();
  expect(() => limit.take('a', 60002)).toThrow(RateLimited);
});
