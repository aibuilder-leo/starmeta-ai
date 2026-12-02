import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SqliteAuthRepository, type AuthRepository, type AuthService } from '../auth';
import { ControlPlane } from '../control-plane';
import { buildHttp } from '../http';
import { NullKnowledgeClient } from '../knowledge/agentkit';
import { NullMemorySyncClient } from '../knowledge/memory-provider';
import { acquireDataDirLock } from '../lock';
import { LocalRunner } from '../runners/local';
import { RemoteRunner } from '../runners/remote';
import type { RemoteExecutionClient } from '../runners/types';
import { Store } from '../store';
import { Workspace } from '../workspace';
import { P1DeliveryDecisions } from './delivery-decisions';
import { openP1PreviewSnapshot, readP1PreviewSnapshotInfo } from './preview-snapshot';
import { P1PreviewWorkbench } from './preview-workbench';
import { ProjectMemberships, recordP1Audit, SqliteProjectAccess } from './project-access';

const unavailable = async (): Promise<never> => { throw new Error('p1_preview_read_only'); };
const remote: RemoteExecutionClient = {
  health: () => ({ available: false, freeSlots: 0 }),
  submit: unavailable, lookupSubmission: unavailable, status: unavailable, events: unavailable,
  renewLease: unavailable, cancel: unavailable, reconcile: unavailable, fetchCandidate: unavailable,
};

interface PreviewServerOptions {
  shadowDir: string;
  staticDir?: string;
  redirectUri: URL;
  auth(repository: AuthRepository): AuthService;
}

export function openP1PreviewServer(options: PreviewServerOptions) {
  if (options.staticDir && !existsSync(join(options.staticDir, 'index.html'))) throw new Error('p1_preview_web_build_missing');
  const dataDir = resolve(options.shadowDir);
  const authDb = openP1PreviewSnapshot(dataDir);
  let unlock: (() => void) | undefined;
  try {
    unlock = acquireDataDirLock(dataDir);
    const businessDb = openP1PreviewSnapshot(dataDir, { readOnly: true });
    try {
      const { preparedAt, sourceModifiedAt } = readP1PreviewSnapshotInfo(businessDb);
      const store = new Store(businessDb);
      const runtime = { id: 'fake' as const, run: unavailable };
      const publisher = { mode: 'fake' as const, publish: unavailable, inspect: unavailable };
      const cp = new ControlPlane(store, runtime, publisher, new Workspace(dataDir), {
        runtime: runtime.id, publisher: publisher.mode,
        gitlab: { baseUrl: '', tokenPresent: false, projectId: '', httpRemoteConfigured: false },
      }, new LocalRunner(runtime, 0), new RemoteRunner(remote, store.executions, dataDir), new NullKnowledgeClient(),
      undefined, undefined, undefined, undefined, undefined, undefined, new NullMemorySyncClient());
      const access = new SqliteProjectAccess(businessDb);
      const app = buildHttp(cp, '', {
        ...(options.staticDir ? { staticDir: options.staticDir } : {}),
        p1: {
          auth: options.auth(new SqliteAuthRepository(authDb)),
          redirectUri: options.redirectUri,
          access,
          memberships: new ProjectMemberships(businessDb, access),
          decisions: new P1DeliveryDecisions(businessDb, access, { audit: recordP1Audit }),
          preview: { preparedAt, sourceModifiedAt, workbench: new P1PreviewWorkbench(businessDb) },
        },
      });
      return { app, release: async () => {
        try { await app.close(); }
        finally {
          try { businessDb.raw.close(); }
          finally { try { authDb.raw.close(); } finally { unlock?.(); } }
        }
      } };
    } catch (error) {
      businessDb.raw.close();
      throw error;
    }
  } catch (error) {
    try { authDb.raw.close(); } finally { unlock?.(); }
    throw error;
  }
}
