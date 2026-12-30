import { describe, expect, it } from 'vitest';
import { DesktopCommand, DesktopInputs, DesktopProof, CreateSessionBody } from '../src/rd';

const hash = 'sha256:' + 'a'.repeat(64);
const now = new Date().toISOString();
const proof = { id: crypto.randomUUID(), phase: 'verify', sha: 'a'.repeat(40), startedAt: now, endedAt: now,
  host: 'Studio', plugin: '0.0.45', dsh: '0.4.0-rc.1', electron: '44', arch: 'arm64', processId: 42,
  client: hash, loaded: hash, profile: hash, response: hash };
const check = { id: 'D01', outcome: 'pass', actual: '列表可见', steps: [{ action: '点击侧栏', observed: '已返回', image: hash, at: now }] };
describe('desktop acceptance boundary', () => {
  it('requires a confirmed exact draft, never accepts driver configuration', () => {
    expect(DesktopCommand.safeParse({ action: 'approve', revision: hash }).success).toBe(false);
    expect(DesktopCommand.safeParse({ action: 'discover', path: '/tmp/app' }).success).toBe(false);
    const request = { requestId: 'req', goal: '修复侧栏', projectId: 'studio', runnerPref: 'local', desktopMapRevision: hash };
    expect(CreateSessionBody.safeParse(request).success).toBe(true);
    for (const invalid of [{ desktopMapRevision: 'latest' }, { runnerPref: 'cloud' }, { taskKind: 'review' },
      { projectId: undefined }, { workKind: 'code' }, { memberEmployeeIds: ['emp1'] }])
      expect(CreateSessionBody.safeParse({ ...request, ...invalid }).success).toBe(false);
  });
  it('limits replay values to the approved search and description fields', () => {
    const inputs = { query: '巡检', edit: '保持巡检描述' };
    expect(DesktopInputs.parse(inputs)).toEqual(inputs);
    for (const invalid of [{ query: '*' }, { edit: '<script>' }, { action: 'click' }])
      expect(DesktopInputs.safeParse({ ...inputs, ...invalid }).success).toBe(false);
  });
  it('rejects missing frames, swapped binaries, duplicated checks and unproven turns', () => {
    expect(DesktopProof.safeParse({ ...proof, checks: [check] }).success).toBe(true);
    for (const changes of [{ checks: [check, check] }, { loaded: 'sha256:' + '0'.repeat(64) },
      { checks: [{ ...check, steps: [] }] }, { checks: [{ ...check, id: 'M01' }] }])
      expect(DesktopProof.safeParse({ ...proof, checks: [check], ...changes }).success).toBe(false);
  });
});
