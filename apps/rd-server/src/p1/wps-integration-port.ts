import type { Db } from '../db';
import type { OfficialWpsClient } from '../wps-official';
import type { P1IntegrationBindingRecord, P1IntegrationProbe, P1IntegrationTarget, P1VerifiedIntegration, ProjectIntegrationPort } from './ports';

const CONNECTION = 'wps-official';

/**
 * 企业模式的 WPS 项目连接（只覆盖 WPS，代码托管仍由部署方插件提供）：绑定保存在 SQLite，
 * 核验时向 WPS 开放平台确认应用所属企业与成员在职。没有配置官方客户端时不装配。
 */
export class WpsIntegrationPort implements ProjectIntegrationPort {
  constructor(private readonly db: Db, private readonly client: Pick<OfficialWpsClient, 'tenant' | 'activeUserEmail'>) {
    db.exec(`CREATE TABLE IF NOT EXISTS p1_wps_bindings (project_id TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL,
      target_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY(project_id, kind, target_id))`);
  }

  async catalog(projectId: string) {
    return [{ projectId, connectionRef: CONNECTION, type: 'wps' as const, label: 'WPS 企业应用' }];
  }

  async verify(probe: P1IntegrationProbe, signal: AbortSignal): Promise<P1VerifiedIntegration | null> {
    signal.throwIfAborted();
    if (probe.connectionRef !== CONNECTION) return null;
    try {
      if (probe.kind === 'wps') return { ...probe, tenantId: await this.client.tenant() };
      if (probe.kind === 'wps_member') {
        // WPS 账号必须属于该成员：WPS 邮箱要与成员登录时已核验的邮箱一致。
        if (probe.tenantId !== await this.client.tenant()) return null;
        const email = await this.client.activeUserEmail(probe.wpsUserId);
        const verified = email ? this.db.get(`SELECT 1 FROM auth_users u JOIN auth_directory_emails e ON e.user_id=u.id
          WHERE u.issuer=? AND u.sub=? AND lower(e.email)=?`, probe.issuer, probe.sub, email) : undefined;
        return verified ? probe : null;
      }
    } catch { return null; }
    return null;
  }

  private key(target: P1IntegrationTarget): [string, string, string] {
    return [target.projectId, target.kind, target.kind === 'wps_member' ? target.userId : ''];
  }

  readBinding(db: Db, target: P1IntegrationTarget): P1IntegrationBindingRecord | null {
    if (target.kind === 'code_host') return null;
    const row = db.get<{ record_json: string }>('SELECT record_json FROM p1_wps_bindings WHERE project_id=? AND kind=? AND target_id=?', ...this.key(target));
    return row ? JSON.parse(row.record_json) as P1IntegrationBindingRecord : null;
  }

  writeBinding(db: Db, binding: P1IntegrationBindingRecord, expectedVersion: number): 'applied' | 'version_conflict' | 'identity_conflict' {
    if (binding.target.kind === 'code_host') return 'version_conflict';
    if ((this.readBinding(db, binding.target)?.view.version ?? 0) !== expectedVersion) return 'version_conflict';
    const view = binding.view;
    if (binding.target.kind === 'wps_member' && view.state === 'verified' && 'wpsUserId' in view && db.get(`SELECT 1 FROM p1_wps_bindings
      WHERE project_id=? AND kind='wps_member' AND target_id<>? AND json_extract(record_json,'$.view.state')='verified'
        AND json_extract(record_json,'$.view.tenantId')=? AND json_extract(record_json,'$.view.wpsUserId')=?
        AND json_extract(record_json,'$.wpsBindingVersion')=?`,
    binding.target.projectId, binding.target.userId, view.tenantId, view.wpsUserId, binding.wpsBindingVersion ?? null)) return 'identity_conflict';
    db.run(`INSERT INTO p1_wps_bindings(project_id, kind, target_id, record_json) VALUES (?,?,?,?)
      ON CONFLICT(project_id, kind, target_id) DO UPDATE SET record_json=excluded.record_json`, ...this.key(binding.target), JSON.stringify(binding));
    return 'applied';
  }
}
