import { assertTaskBranch, ErrorCodes, RdError, type PublishObservation } from '@starmeta-ai/contracts/rd';
import { assertRequest, unknownOutcome, type Publisher, type PublishRequest, type PublishResult } from '../publisher';
import { ezoneRemote, type EzoneBranches, type EzoneConfig } from './ezone';

type Gateway = Pick<EzoneBranches, 'head' | 'observe' | 'pushRepair' | 'requestReview'>;
const conflict = () => new RdError(ErrorCodes.conflict, 'EzOne 基线、任务分支或评审记录已变化，请先核对');

export function reviewSubject(issue: string, publicNumber: string) {
  return 'Galaxy #' + issue + ' · 星伴 ' + publicNumber + ' 修复评审';
}

// A platform publisher for an explicitly delegated repair. Never made available as a model tool.
export class EzoneReviewPublisher implements Publisher {
  readonly mode = 'ezone';

  constructor(private readonly config: EzoneConfig, private readonly gateway: Gateway,
    private readonly recheck: (req: PublishRequest) => Promise<string>,
    private readonly reserve: (req: PublishRequest) => void) {}

  matchesRepository(externalRef: string, checkoutOrigin: string) {
    return externalRef === this.config.company + '/' + this.config.repository && checkoutOrigin === ezoneRemote(this.config);
  }

  async inspect(req: PublishRequest): Promise<PublishObservation> {
    assertTaskBranch(req.branch);
    if (!this.config.allowRepairReview || req.delivery !== 'merge_request' || req.targetBranch !== this.config.base ||
        req.branch !== 'starmate/' + req.publicNumber || req.branch === req.targetBranch) throw conflict();
    const { head, reviews } = await this.gateway.observe(req.branch);
    if (reviews.some(r => r.srcBranchName !== req.branch || r.destBranchName !== req.targetBranch)) throw conflict();
    const row = reviews[0];
    return {
      branchSha: head, multipleOpenMrs: reviews.length > 1,
      mr: row ? {
        iid: row.seq, url: this.config.origin + '/code/' + this.config.repository + '/-/reviews/' + row.seq,
        sha: row.srcBranch.commit.id, description: row.subject,
        state: row.status === 'ONGOING' ? 'opened' : row.status === 'MERGED' ? 'merged' :
          row.status === 'ABANDONED' ? 'closed' : 'locked',
      } : null,
    };
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    assertRequest(req);
    if (!req.guard) throw conflict();
    const authorize = async () => {
      const base = await this.recheck(req);
      if (await this.gateway.head(this.config.base) !== base) throw conflict();
      assertRequest(req);
    };
    const inspect = async () => {
      const observed = await this.inspect(req);
      const { branchSha, mr, multipleOpenMrs } = observed;
      const prior = req.previousReview;
      if (multipleOpenMrs || (prior && (prior.iid !== mr?.iid || prior.url !== mr.url)) ||
          (branchSha !== null && branchSha !== req.sha && branchSha !== prior?.sha) ||
          (mr && (mr.state !== 'opened' || !branchSha || mr.sha !== branchSha || mr.description !== req.description)))
        throw conflict();
      return observed;
    };
    let observed = await inspect();
    if (observed.branchSha !== req.sha) {
      await authorize();
      await this.gateway.pushRepair(req);
      try { observed = await inspect(); } catch { throw unknownOutcome('verify_push'); }
      if (observed.branchSha !== req.sha) throw unknownOutcome('verify_push');
    }
    if (!observed.mr) {
      await authorize();
      let reserved = false;
      try {
        await this.gateway.requestReview(req, () => {
          assertRequest(req);
          this.reserve(req);
          reserved = true;
        });
      } catch (error) {
        if (!reserved) throw error;
        // Confirmation may have reached EzOne. Observe the same branch, never repeat the POST.
      }
      try { observed = await inspect(); } catch { throw unknownOutcome('create_mr'); }
    }
    assertRequest(req);
    if (observed.branchSha !== req.sha || !observed.mr?.url) throw unknownOutcome('create_mr');
    return { simulated: false, pushed: true, iid: observed.mr.iid, url: observed.mr.url, sha: req.sha };
  }
}
