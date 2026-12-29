import type { ControlPlane } from '../control-plane';
import { EzoneBranches, EzoneConfig } from '../intake/ezone';
import { IntakeProfile, intakeForWorkbench } from '../intake/galaxy';
import { ProjectIntake } from '../intake/service';
import type { P1HttpOptions } from '../p1/http';
import type { RepositoryConnections } from '../repositories/connections';
import { denied, galaxyProfile, invalid, type GalaxyConfig, type Grant } from './vault';

/** Keep the existing scheduler, claim history, human approvals and repair publisher. */
export class ConnectorIntake {
  private readonly active = new Map<string, string>();
  private readonly fixed: Set<string>;
  constructor(
    private readonly repositories: RepositoryConnections,
    private readonly agents: Map<string, ProjectIntake>,
    private readonly cp: ControlPlane,
    private readonly p1: P1HttpOptions,
    private readonly home: string,
    private readonly repairRuntime: boolean
  ) {
    this.fixed = new Set(agents.keys());
  }
  managed(id: string) {
    return this.fixed.has(id);
  }

  private profile(g: Grant) {
    const vault = this.repositories.vault!;
    const { project_id: id, user_id: user } = g;
    const { scope, repairPaths } = JSON.parse(g.config) as GalaxyConfig;
    const origin = vault.entry(user, 'galaxy')?.origin ?? denied();
    const code = this.repositories.connected(id);
    const grant = this.repositories.requireRead(id);
    let ezone;
    if (code?.source === 'ezone-token' && grant) {
      const entry = vault.entry(grant.user_id, 'ezone') ?? denied();
      const [company, ...parts] = code.repository.split('/');
      if (g.publish && (!grant.publish || !repairPaths || grant.user_id !== user)) return denied();
      ezone = EzoneConfig.parse({
        origin: entry.origin,
        repository: parts.join('/'),
        company,
        base: this.cp.store.mustProject(id).base_branch,
        gitUsername: entry.account,
        executable: '/opt/ezone/ezone-mcp',
        credentialFile: '/dev/null',
        ...(g.publish ? { allowRepairReview: true } : {}),
      });
    } else if (g.publish) return invalid('提交评审需要本人对 EzOne 仓库的写入委托');
    return IntakeProfile.parse({
      projectId: id,
      owner: { kind: 'user', subjectId: user, issuer: g.issuer },
      workbenchOrigin: this.repositories.origin,
      galaxy: galaxyProfile(origin, scope),
      ezone,
      repairPaths,
    });
  }

  validate(g: Grant) {
    if (this.managed(g.project_id) || !this.p1.start) return invalid('此项目已由部署方配置接单，或当前环境未开放接单');
    const profile = this.profile(g);
    try {
      intakeForWorkbench(
        [
          ...Array.from(this.agents.values())
            .filter((a) => a.profile.projectId !== g.project_id)
            .map((a) => a.profile),
          profile,
        ],
        this.repositories.origin
      );
    } catch {
      return invalid('已有项目在处理相同的 Galaxy 范围');
    }
    return profile;
  }

  sync() {
    const vault = this.repositories.vault!;
    if (vault.db.get('SELECT 1 FROM project_connector_grants WHERE expires_at<=?', new Date().toISOString()))
      vault.db.run('DELETE FROM project_connector_grants WHERE expires_at<=?', new Date().toISOString());
    const grants = vault.grants().filter((g) => g.provider === 'galaxy');
    for (const [id, version] of this.active) {
      if (grants.some((g) => g.version === version)) continue;
      const old = this.agents.get(id);
      this.active.delete(id);
      this.agents.delete(id);
      this.repositories.unbindIntakePublisher(id);
      if (old) void old.close();
    }
    for (const g of grants) {
      const id = g.project_id;
      if (this.active.has(id) || this.fixed.has(id)) continue;
      let profile: IntakeProfile;
      try {
        profile = this.validate(g);
      } catch {
        // An unavailable provider or a newly managed scope must not block startup or re-arm an old rule.
        vault.db.run('DELETE FROM project_connector_grants WHERE version=?',g.version);
        continue;
      }
      const checkGrant = () => {
        if (vault.require(id, 'galaxy', g.resource).version !== g.version) return denied();
        this.repositories.requireRead(id);
      };
      const gateway =
        profile.ezone &&
        new EzoneBranches(profile.ezone, () => {
          checkGrant();
          const code = this.repositories.requireRead(id, !!g.publish) ?? denied();
          return vault.secret(code.user_id, 'ezone', code.credential).token;
        });
      const agent = new ProjectIntake(profile, {
        cp: this.cp,
        p1: this.p1,
        home: this.home,
        repairRuntime: this.repairRuntime,
        gateway,
        checkGrant,
        galaxyCredential: () => {
          checkGrant();
          return { origin: profile.galaxy.origin, token: vault.secret(g.user_id, 'galaxy', g.credential).token };
        },
      });
      const publisher = agent.reviewPublisher();
      if (publisher) this.repositories.bindIntakePublisher(id, publisher);
      this.agents.set(id, agent);
      this.active.set(id, g.version);
    }
  }
}
