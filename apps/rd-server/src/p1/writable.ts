import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteAuthRepository } from '../auth';
import type { OpenOptions } from '../boot';
import { P1DeliveryDecisions } from './delivery-decisions';
import { p1MigrationPlan } from './migration-plan';
import type { p1AuthConfigFromEnv } from './preview-auth-config';
import { ProjectMemberships, recordP1Audit, SqliteProjectAccess, type ProjectOwnerClaim } from './project-access';
import type { P1HttpOptions } from './http';
import { createReworkExecution } from './rework-execution';

export function createWritableP1(dataDir: string, options: ReturnType<typeof p1AuthConfigFromEnv> &
  Pick<P1HttpOptions, 'platformAdmins'> & { existingProjectOwners?: readonly ProjectOwnerClaim[] }): NonNullable<OpenOptions['p1']> {
  return {
    migrationPlan: p1MigrationPlan(11, {
      11(db) {
        db.exec("CREATE INDEX IF NOT EXISTS rework_wake_by_run ON run_events(task_id,run_id) WHERE type='p1.rework.woken'");
      },
    }, (db, version) => {
      const backups = join(dataDir, 'backups');
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      db.run('VACUUM INTO ?', join(backups, `pre-p1-v${version}-${randomUUID()}.sqlite`));
    }),
    http(db, cp) {
      const access = new SqliteProjectAccess(db);
      const memberships = new ProjectMemberships(db, access);
      if (options.existingProjectOwners?.length) memberships.claimExistingProjects(options.existingProjectOwners);
      const port = createReworkExecution(db, cp);
      return {
        auth: options.auth(new SqliteAuthRepository(db)), redirectUri: options.redirectUri, access,
        memberships, platformAdmins: options.platformAdmins ?? [],
        decisions: new P1DeliveryDecisions(db, access, { audit: recordP1Audit, executionPort: port, applyResult: port.applyResult }),
      };
    },
  };
}
