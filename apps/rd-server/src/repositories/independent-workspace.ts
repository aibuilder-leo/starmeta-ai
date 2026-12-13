import { ErrorCodes, RdError, requestHash } from '@starmeta-ai/contracts/rd';
import { git } from '../git';
import type { ProjectRow, Store } from '../store';

// This server-side binding is created atomically with the personal project. A display URL is never proof.
const key = (id: string) => 'independent.workspace.v1.' + id;
const binding = (p: ProjectRow) => requestHash([p.id, p.repo_path, p.display_http_url]);

export function markIndependentWorkspace(store: Store, project: ProjectRow) {
  store.setSetting(key(project.id), binding(project));
}

export function isIndependentWorkspace(store: Store, id: string) {
  return store.getSetting(key(id)) !== null;
}

export function assertIndependentWorkspace(store: Store, project: ProjectRow, home: string) {
  const settings = JSON.parse(project.settings_json) as { codeHostKind?: string; remoteProjectRef?: string };
  const remotes = git(project.repo_path, ['remote'], home);
  if (store.getSetting(key(project.id)) !== binding(project) || project.gitlab_id || settings.codeHostKind ||
      settings.remoteProjectRef || remotes.status !== 0 || remotes.stdout.trim() ||
      store.database.get('SELECT 1 FROM repository_connections WHERE project_id=?', project.id)) {
    throw new RdError(ErrorCodes.unauthorized_action, '独立工作区的仓库绑定发生变化，请重新接入项目');
  }
}
