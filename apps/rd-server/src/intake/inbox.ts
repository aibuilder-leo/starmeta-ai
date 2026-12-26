import { IntakeBranch, IntakeView, requestHash, type IntakeIssue, type IntakeRule } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { goalCoverage } from '../goals/guard';
import { actionable, activeRule, autoSwitch, claimOf, recoveryOf, limitReason, ruleOf, withinLimit, type Binding, type Item } from './claims';
import { bindingId, galaxyLinks, type Detail, type IntakeProfile, type readGalaxy } from './galaxy';

const time = () => new Date().toISOString();
const terminal = (state?: string) => state === 'resolved' || state === 'closed';
type Observation = Detail & { arrivalGrant?: number };
type Choice = Pick<IntakeIssue, 'decision'|'reason'>;
export const pickupPaused = '自动接单已关闭，开启后重新核验';
function decide(detail: Detail, rule: IntakeRule, since: string | null, budget: boolean): Choice {
  if (terminal(detail.status)) return { decision:'context', reason:'已解决或已关闭，保留为上下文' };
  if (!detail.assigned) return { decision:'context', reason:'经办人不匹配' };
  if (!actionable(detail)) return { decision:'context', reason:'暂不支持此问题状态' };
  if (rule.mode === 'observe') return { decision:'observed', reason:'仅观察，未派活' };
  if (!budget) return { decision:'waiting', reason:limitReason };
  if (rule.mode === 'confirm') return { decision:'pending', reason:'等待负责人确认' };
  if (since && Date.parse(detail.createdAt) <= Date.parse(since)) return { decision:'pending', reason:'启用前的问题，需逐条确认' };
  return { decision:'ready', reason:'符合自动接单规则' };
}

export class Inbox {
  readonly id: string;
  constructor(readonly db: Db, readonly profile: IntakeProfile) {
    this.id = bindingId(profile);
  }

  binding() { return this.db.get<Binding>('SELECT * FROM intake_bindings WHERE id=?',this.id)!; }
  item(issue: string) { return this.db.get<Item>('SELECT * FROM intake_items WHERE binding=? AND issue=?',this.id,issue); }
  audit(key: string, target: string, kind: string) {
    return this.db.run('INSERT OR IGNORE INTO intake_events VALUES(?,?,?,?,?)',this.id,key,target,kind,time()).changes;
  }

  hints(text: string, key: string, source: 'wps'|'links') {
    const links = galaxyLinks(text,this.profile.galaxy);
    this.db.tx(() => {
      for (const id of links.requirements) this.audit(key,'requirement:' + id,source);
      for (const issue of links.issues) {
        if (!this.audit(key, 'issue:' + issue,source)) continue;
        this.db.run("INSERT OR IGNORE INTO intake_items(binding,issue,round,version,decision,reason,updated_at) " +
          "VALUES(?,?,1,1,'hint','仅发现链接，等待 Galaxy 核验',?)",this.id,issue,time());
      }
    });
    return links.issues.length + links.requirements.length;
  }

  pull(rule: IntakeRule, data: ReturnType<typeof readGalaxy>) {
    const { capturedAt,issues,expires } = data;
    const current = this.binding();
    if (current.captured_at && Date.parse(capturedAt) < Date.parse(current.captured_at)) throw new Error('galaxy_stale');
    this.db.tx(() => {
      const budget = withinLimit(this.db,this.id,rule);
      const paused = rule.mode==='auto' && !autoSwitch(this.db,this.id).enabled;
      const covered = rule.goalOnly && goalCoverage(this.db,this.id,current.version);
      for (const detail of issues) {
        const { issue, updatedAt, seenAt, ...content } = detail;
        const digest = requestHash(content);
        const item = this.item(issue);
        const prior: Observation | null = item?.detail_json ? JSON.parse(item.detail_json) : null;
        const changed = digest !== item?.digest;
        if (prior && (Date.parse(updatedAt) < Date.parse(prior.updatedAt) || Date.parse(seenAt) < Date.parse(prior.seenAt) ||
            (changed && (updatedAt === prior.updatedAt || capturedAt === current.captured_at ||
            (terminal(prior.status) && detail.status === 'new'))))) throw new Error('galaxy_order');
        const reopened = terminal(prior?.status) && detail.status === 'reopened';
        const round = (item?.round ?? 1) + Number(reopened);
        // An update can be a comment. For older issues require a witnessed transition under this grant.
        // Keep it across repository checks and retries, but not across reassignment or a new grant.
        const since = current.armed_at;
        const arrived = since && prior && actionable(detail) && (!prior.assigned || reopened) &&
          Date.parse(prior.seenAt) >= Date.parse(since) && Date.parse(seenAt) > Date.parse(prior.seenAt) &&
          Date.parse(updatedAt) > Date.parse(since);
        if (arrived) this.audit(requestHash([current.version,round,updatedAt]),'issue:'+issue,reopened ? 'issue.reopened' : 'issue.assigned');
        const arrivalGrant = arrived || (actionable(detail) && prior?.arrivalGrant === current.version) ? current.version : undefined;
        const claim = claimOf(this.db,this.id,{ issue,round });
        const recovery = !claim && recoveryOf(this.db,this.id,{ issue,round });
        const eligible: Choice = claim
          ? { decision:'accepted', reason:claim.digest !== digest ? '接单后问题已变化，保留原任务，不再派发' : item!.reason }
          : recovery ? recovery.digest === digest && recovery.grant_version === current.version && actionable(detail) &&
              rule.mode === 'auto' && rule.repairPaths && budget
            ? {decision:'ready',reason:'等待接续原任务 '+recovery.public_number}
            : {decision:'transferred',reason:'原任务 '+recovery.public_number+' 的授权或卡片已变化，暂停接续'}
          : !reopened && (item?.decision === 'ignored' || item?.decision === 'transferred') ? item
          : decide(detail,rule,arrivalGrant ? null : since,budget);
        const choice: Choice = paused && eligible.decision==='ready'
          ? {decision:'waiting',reason:pickupPaused}
          : covered && eligible.decision==='ready' && !covered(detail)
            ? {decision:'waiting',reason:'等待已确认且范围相符的目标'} : eligible;
        const revision = !item || changed || item.round !== round || choice.decision !== item.decision || choice.reason !== item.reason;
        this.db.run('INSERT INTO intake_items(binding,issue,round,version,detail_json,digest,captured_at,decision,reason,updated_at) ' +
          'VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(binding,issue) DO UPDATE SET round=excluded.round, version=excluded.version,' +
          'detail_json=excluded.detail_json,digest=excluded.digest,captured_at=excluded.captured_at,decision=excluded.decision,' +
          'reason=excluded.reason,updated_at=excluded.updated_at',
          this.id,issue,round,(item?.version ?? 0)+Number(revision),JSON.stringify({ ...detail,arrivalGrant }),digest,
          capturedAt,choice.decision,choice.reason,updatedAt);
        if (revision) this.audit(requestHash([round,digest,updatedAt,current.version,choice.decision]),'issue:'+issue,choice.decision);
        if (detail.requirement) this.audit(requestHash([issue,detail.requirement]),'requirement:'+detail.requirement,'parent');
      }
      // Cards age independently, even if no tab has published a newer snapshot.
      this.db.run('UPDATE intake_items SET captured_at=NULL,version=version+1 ' +
        'WHERE binding=? AND captured_at IS NOT NULL AND issue NOT IN (SELECT value FROM json_each(?))',
        this.id,JSON.stringify(issues.map(i=>i.issue)));
      this.db.run("UPDATE intake_items SET decision='blocked',reason='本次快照不含此问题，暂停接单' " +
        "WHERE binding=? AND captured_at IS NULL AND decision IN ('ready','pending','observed','waiting')",this.id);
      this.db.run('UPDATE intake_bindings SET last_sync=?,captured_at=?,valid_until=?,problem=NULL WHERE id=?',time(),capturedAt,new Date(expires).toISOString(),this.id);
    });
  }

  view(employees: IntakeView['employees']) {
    const { galaxy, projectId, ezone } = this.profile;
    const binding = this.binding();
    const rule = ruleOf(binding);
    let problem = binding.problem;
    if (rule && rule.mode !== 'off') {
      try { activeRule(this.db,binding); } catch { problem = '接单授权已失效，请核对员工和项目权限后重新配置'; }
    }
    const items = this.db.all<Item & { task_id:string|null; public_number:string|null; state:string|null;
      grant_version:number|null; claim_digest:string|null; branch_json:string|null }>(
      'SELECT i.*,c.task_id,t.public_number,t.state,c.branch_json,c.grant_version,c.digest AS claim_digest ' +
      'FROM intake_items i LEFT JOIN intake_claims c ' +
      'ON i.binding=c.binding AND i.issue=c.issue AND i.round=c.round LEFT JOIN tasks t ON t.id=c.task_id AND t.project_id=? ' +
      "WHERE i.binding=? ORDER BY i.decision IN ('ready','pending','waiting') DESC,i.decision='accepted' DESC,i.updated_at DESC LIMIT 500",
      projectId,this.id).map(row => {
      const detail: Detail | null = row.detail_json ? JSON.parse(row.detail_json) : null;
      const verified = Boolean(detail && row.captured_at && row.captured_at === binding.captured_at &&
        binding.valid_until && Date.parse(binding.valid_until) > Date.now() && !problem);
      const branchEligible = Boolean(verified && ezone && !rule?.repairPaths && row.task_id && row.grant_version === binding.version &&
        row.claim_digest === row.digest && detail && actionable(detail));
      return { issue:row.issue, requirement:detail?.requirement ?? null, title:detail?.title ?? '待核验问题',
        url:galaxy.origin+'/projectInfo/issue/'+galaxy.project+'/'+row.issue, status:detail?.status ?? 'unknown',
        priority:detail?.priority ?? '', assigned:detail?.assigned ?? false,
        verified, branchEligible,
        version:row.version, round:row.round, decision:row.decision, reason:row.reason, updatedAt:row.updated_at,
        taskId:row.task_id, taskNumber:row.public_number, taskState:row.state,
        branch:row.branch_json ? IntakeBranch.parse(JSON.parse(row.branch_json)) : null };
    });
    const requirements = this.db.get('SELECT 1 FROM intake_events WHERE binding=? AND object_key=?',
      this.id,'requirement:'+galaxy.requirement) ? [galaxy.requirement] : [];
    return IntakeView.parse({ projectId, watch:!!galaxy.watch, galaxyProject:galaxy.project, requirement:galaxy.requirement,
      source:galaxy.watch?.api ? 'api' : galaxy.watch ? 'browser' : 'detail',
      ...(rule?.mode==='auto' ? {autoSwitch:autoSwitch(this.db,this.id)} : {}),
      repairPaths:this.profile.repairPaths,canRequestReview:!!ezone?.allowRepairReview,
      assignee:galaxy.assignee, capturedAt:binding.captured_at, validUntil:binding.valid_until, version:binding.version, rule, employees,
      repository:ezone?.repository ?? null, canCreateBranch:ezone?.allowCreateBranch ?? false, lastSync:binding.last_sync,
      problem, items,requirements });
  }
}
