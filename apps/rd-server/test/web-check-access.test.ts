import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openServer } from '../src/boot';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { migrateAuth } from '../src/auth';
import { migrateProjectAccess } from '../src/p1/project-access';
import { ensureEmployeeProjectPermissions } from '../src/p1/employee-project-permissions';
import type { PodSandboxProvider } from '../src/providers/pod-sandbox';
import type { EmployeeModels } from '../src/employee-models';
import { WebChecks, type Owner } from '../src/web-check/service';
import { head } from '../src/web-check/source';
import { acknowledgeCloud, hire, removeTestDir, tempServer } from './helpers';

const owner: Owner = { projectId: 'prj_demo', user: 'owner', issuer: 'https://auth.invalid', requireOwner() {} };
const provider = { health: () => ({ available: true }) } as unknown as PodSandboxProvider;
const pinned = 'a'.repeat(40);

describe('企业 Web 走查授权', () => {
  it('requires a real provider, sandbox and authenticated control plane', () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-boot-'));
    try {
      expect(() => openServer(dir, { webCheckImage: 'registry.invalid/browser@sha256:' + 'b'.repeat(64) })).toThrow(/真实 DSH/);
    } finally { removeTestDir(dir); }
  });

  it('uses a verified head, rejects stale plans, coalesces retries and loses access on revocation', async () => {
    const server = tempServer();
    const { cp, dir } = server;
    const { store } = cp;
    let service: WebChecks | undefined;
    try {
      const employee = await hire(cp);
      const db = store.database;
      db.tx(() => { migrateAuth(db); migrateProjectAccess(db); ensureEmployeeProjectPermissions(db); });
      db.run('INSERT INTO auth_users VALUES (?,?,?,?)', owner.user, owner.issuer, 'external', 'unit');
      db.run("INSERT INTO p1_project_members (project_id,user_id,role) VALUES (?,?,'owner')", owner.projectId, owner.user);
      store.employeeModels = { route: () => ({ model: 'for-unit-test' }) } as unknown as EmployeeModels;
      service = new WebChecks(cp, dir, provider, 'unit', true);
      const project = store.mustProject(owner.projectId);
      const local = head(project.repo_path, project.base_branch, dir);
      const latest = vi.spyOn(cp, 'webCheckHead').mockResolvedValue({ sha: pinned, repoPath: project.repo_path });
      expect((await service.view(owner)).enabled).toBe(false);
      expect(latest).not.toHaveBeenCalled();
      acknowledgeCloud(server);
      expect(await service.view(owner)).toMatchObject({ enabled: true, source: 'github', sha: pinned });
      latest.mockRejectedValueOnce(Error('unavailable'));
      expect((await service.view(owner)).sha).toBeUndefined();
      const body = { action: 'discover', requestId: randomUUID(), employeeId: employee.id, confirmed: true, sha: pinned } as const;
      await expect(service.command(owner, { ...body, sha: local })).rejects.toMatchObject({ code: 'version_conflict' });
      const scope = vi.spyOn(cp, 'explorationScope').mockRejectedValue(Error('No workload in a unit test'));
      const requests = await Promise.all([service.command(owner, body), service.command(owner, body)]);
      expect(requests[0].current?.id).toBe(requests[1].current?.id);
      expect(scope).toHaveBeenCalledTimes(1);
      await expect(service.command(owner, { ...body, sha: local })).rejects.toMatchObject({ code: 'conflict' });
      db.run('UPDATE employee_project_permissions SET can_test=0 WHERE employee_id=?', employee.id);
      expect((await service.view(owner)).enabled).toBe(false);
      db.run("UPDATE p1_project_members SET role='viewer',version=version+1 WHERE user_id=?", owner.user);
      await expect(service.view(owner)).rejects.toMatchObject({ code: 'unauthorized_action' });
      expect(() => service!.evidence(owner, 'sha256:' + '1'.repeat(64))).toThrow();
      db.run("UPDATE p1_project_members SET role='owner',version=version+1 WHERE user_id=?", owner.user);
      expect((await service.view(owner)).current).toBeUndefined();
    } finally { await service?.close(); await server.release(); removeTestDir(dir); }
  });
});
