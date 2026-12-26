import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { requestHash } from '@starmeta-ai/contracts/rd';
import { employeeRoleCatalog } from '../agent-config';
import { SqliteAuthRepository, upgradeAuthDirectory } from '../auth';
import type { OpenOptions } from '../boot';
import { snapshotDatabases } from '../backup';
import type { Db } from '../db';
import { P1DeliveryDecisions } from './delivery-decisions';
import { p1MigrationPlan } from './migration-plan';
import { P1_SCHEMA_VERSION } from './migrations';
import type { p1AuthConfigFromEnv } from './preview-auth-config';
import { ProjectMemberships, recordP1Audit, SqliteProjectAccess, type ProjectOwnerClaim } from './project-access';
import type { P1HttpOptions } from './http';
import { createReworkExecution } from './rework-execution';
import { createWritableStartRequests } from './start-execution';
import { createWritableGateDecisions } from './gate-execution';
import { migrateP1ChildExecutions } from './child-execution';
import { P1FalsePass } from './false-pass';
import { agentkitMemoryFromEnv } from '../knowledge/agentkit-memory';
import { P1Growth } from './growth';
import { P1Learning } from './learning';
import { isP1BoundRun } from './run-authority';
import { migrateP1TaskActions, P1TaskActions } from './task-actions';
import { P1WorkbenchObservations } from './workbench-observations';
import { P1Operations } from './operations';
import { P1Attention } from './attention';
import { P1Handoffs } from './handoffs';
import { WpsIntegrationPort } from './wps-integration-port';
import type { DshModelConfig } from '../dsh-coding';
import { DshChatRuntime } from '../chat/runtime';
import { ChatRetrospectiveRuntime, P1Retrospectives, type RetrospectiveRuntime } from './retrospective';
import { AutoTeamMembership, type AutoTeamMembershipPolicy } from './auto-team-membership';
import { ensureEmployeeProjectPermissions } from './employee-project-permissions';
import { RUNTIME_INTEGRATIONS_KEY, RuntimeIntegrations } from './runtime-integrations';

export function createWritableP1(dataDir: string, options: ReturnType<typeof p1AuthConfigFromEnv> &
  Pick<P1HttpOptions, 'platformAdmins'> & { existingProjectOwners?: readonly ProjectOwnerClaim[]; growthEnabled?: boolean; wps?: ConstructorParameters<typeof WpsIntegrationPort>[1];
    autoTeamMembership?: AutoTeamMembershipPolicy;
    /** F4：配置了模型时用于复盘回合；测试可注入 FakeRetrospectiveRuntime。 */
    modelConfig?: DshModelConfig; retrospectiveRuntime?: RetrospectiveRuntime }): NonNullable<OpenOptions['p1']> {
  const backup = (db: Db, label: string) => {
    const backups = join(dataDir, 'backups');
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    snapshotDatabases(db, dataDir, backups, `pre-p1-${label}-${randomUUID()}.sqlite`);
  };
  return {
    migrationPlan: p1MigrationPlan(P1_SCHEMA_VERSION, {
      11(db) {
        db.exec("CREATE INDEX IF NOT EXISTS rework_wake_by_run ON run_events(task_id,run_id) WHERE type='p1.rework.woken'");
      },
      12(db) {
        migrateP1TaskActions(db);
        migrateP1ChildExecutions(db, isP1BoundRun);
      },
      13(db) {
        db.exec(`CREATE INDEX IF NOT EXISTS p1_growth_review_cursor ON p1_domain_events(cursor)
          WHERE kind IN ('delivery.accepted','delivery.rejected')`);
      },
      14() { /* The A fragment owns the handoff tables. */ },
      15() { /* The A fragment owns the retrospective tables and trigger rebuild. */ },
      16() { /* The A fragment owns the task learning table. */ },
      17() { /* The A fragment owns employee assignments. */ },
      18() { /* The A fragment extends retrospective lineage to failed runs. */ },
      19() { /* Growth evidence and learning reviews are created in the A fragment. */ },
      20() { /* Trial state and receipts are created in the A fragment. */ },
    }, (db, version) => backup(db, 'v' + version)),
    http(db, cp) {
      upgradeAuthDirectory(db, () => backup(db, 'owner-directory'));
      const access = new SqliteProjectAccess(db);
      ensureEmployeeProjectPermissions(db);
      const memberships = new ProjectMemberships(db, access);
      if (options.existingProjectOwners?.length) memberships.claimExistingProjects(options.existingProjectOwners);
      const autoTeamMembership = options.autoTeamMembership ? new AutoTeamMembership(db, options.autoTeamMembership) : undefined;
      const port = createReworkExecution(db, cp);
      const initialMemory = agentkitMemoryFromEnv();
      const memoryForCurrentConfig = () => {
        const row = db.get<{ value_json: string }>('SELECT value_json FROM settings WHERE key=?', RUNTIME_INTEGRATIONS_KEY);
        if (!row) return initialMemory;
        try {
          const config = RuntimeIntegrations.parse(JSON.parse(row.value_json));
          if (config.memory.provider === 'local' || !Object.keys(config.memory.bindings).length) return undefined;
          return agentkitMemoryFromEnv({ ...process.env, STARMATE_KSYUN_MEMORY_PROVIDER: config.memory.provider,
            STARMATE_KSYUN_MEMORY_BINDINGS: JSON.stringify(config.memory.bindings) });
        } catch {
          return undefined;
        }
      };
      const growth = options.growthEnabled === false ? undefined : new P1Growth(db, access, undefined, memoryForCurrentConfig);
      const learning = new P1Learning(db, access, undefined, {
        provider: cp.sandboxProvider?.verificationProvider ?? cp.sandboxProvider,
        canReserve: projectId => cp.canReserveTrial(projectId),
        disabled: !growth || process.env.STARMATE_P1_DISABLE_TRIALS === '1',
      });
      const retrospectiveRuntime = options.retrospectiveRuntime
        ?? (options.modelConfig ? new ChatRetrospectiveRuntime(new DshChatRuntime(dataDir, options.modelConfig)) : undefined);
      const retrospectives = new P1Retrospectives(db, retrospectiveRuntime, { emitEvent: (event) => cp.store.event(event) });
      return {
        controlPlane: cp,
        auth: options.auth(new SqliteAuthRepository(db, { indexVerifiedEmail: true }), autoTeamMembership ? {
          onIdentity: (identity, userId) => autoTeamMembership.apply(identity, userId),
        } : undefined), redirectUri: options.redirectUri, access,
        memberships, platformAdmins: options.platformAdmins ?? [],
        onMemberChange: (projectId, userId) => cp.stopSuspendedAssignments(projectId, userId),
        trialOperations: learning.trials,
        ...(growth ? { growth: { growth, learning } } : {}),
        retrospectives,
        falsePass: new P1FalsePass(db, access),
        observations: new P1WorkbenchObservations(db, access, { dataDir }),
        start: createWritableStartRequests(db, access, cp, growth),
        taskActions: new P1TaskActions(db, access, cp),
        operations: new P1Operations(db, access, options.platformAdmins ?? []),
        attention: () => new P1Attention(db, access),
        handoffs: new P1Handoffs(cp.store, access, memberships),
        ...(options.wps ? { integrations: { db, access, port: new WpsIntegrationPort(db, options.wps) } } : {}),
        gates: createWritableGateDecisions(db, access, cp),
        employeeRoles: {
          list: employeeRoleCatalog,
          async hire(caller, body, _template, key) {
            const scope = [caller.issuer, caller.subjectId, body.projectIds];
            const created = await cp.createEmployee({ ...body, templateVersion: _template.revision, requestId: 'p1:' + requestHash([...scope, body.requestId]) },
              'p1.hire.' + requestHash([...scope, key]), caller.subjectId, () => {
                for (const projectId of body.projectIds) access.require(caller, 'manage_project', { projectId, kind: 'project' });
              });
            return { status: created.status, body: await cp.getEmployee(created.body.employee.id, access.visibleProjectIds(caller),
              { userId: caller.subjectId, isAdmin: false }) };
          },
        },
        decisions: new P1DeliveryDecisions(db, access, { audit: recordP1Audit, executionPort: port, applyResult: port.applyResult }),
      };
    },
  };
}
