import { expect, it, vi } from 'vitest';
import { classifyPublish } from '@starmeta-ai/contracts/rd';
import { EzoneConfig } from '../src/intake/ezone';
import { EzoneReviewPublisher, reviewSubject } from '../src/intake/ezone-publisher';
import type { PublishRequest } from '../src/publisher';

const base = 'a'.repeat(40), sha = 'b'.repeat(40), branch = 'starmate/T-1001';
const config = EzoneConfig.parse({
  executable:'/not-run', credentialFile:'/not-read', origin:'https://repo.example.test',
  company:'org', repository:'team/app', base:'master', gitUsername:'owner', allowRepairReview:true,
});

function fixture() {
  const req: PublishRequest = {
    taskId:'task', publicNumber:'T-1001', branch, sha, delivery:'merge_request', targetBranch:'master',
    title:'External subject', description:reviewSubject('12','T-1001'), cwd:'/unused',repoPath:'/unused',guard:vi.fn(),
  };
  const row = { seq:19, subject:req.description, status:'ONGOING', srcBranchName:branch,
    destBranchName:'master', srcBranch:{commit:{id:sha}} };
  const remote:{head:string|null;reviews:typeof row[]} = {head:null,reviews:[]};
  const head = vi.fn(async () => base);
  const pushRepair = vi.fn(async (r:PublishRequest) => { remote.head = r.sha; });
  const requestReview = vi.fn(async (_:PublishRequest,reserve:()=>void) => {
    reserve();
    remote.reviews.push(row);
    throw Error('response lost');
  });
  const observe = vi.fn(async () => structuredClone(remote));
  const recheck = vi.fn(async () => base);
  const reserve = vi.fn();
  const publisher = new EzoneReviewPublisher(config,{head,pushRepair,requestReview,observe},recheck,reserve);
  return {req,row,remote,head,pushRepair,requestReview,observe,recheck,reserve,publisher};
}

it('recovers a lost confirmation response by exact review identity without writing twice',async()=>{
  const {req,remote,reserve,publisher,recheck,pushRepair,requestReview} = fixture();
  expect(publisher.matchesRepository('org/team/app','https://repo.example.test/org/team/app.git')).toBe(true);
  expect(publisher.matchesRepository('org/team/app','https://repo.example.test/other/team/app.git')).toBe(false);
  const result = await publisher.publish(req);
  expect(result).toEqual({simulated:false,pushed:true,sha,iid:19,url:config.origin+'/code/team/app/-/reviews/19'});
  expect(remote.head).toBe(sha);
  expect(await publisher.publish(req)).toEqual(result);
  expect(recheck).toHaveBeenCalledTimes(2);
  expect(pushRepair).toHaveBeenCalledTimes(1);
  expect(requestReview).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(classifyPublish({delivery:'merge_request',expectedSha:sha,priorShas:[],expectedDescription:req.description,
    observed:await publisher.inspect({...req,guard:undefined})})).toBe('published');
});

it('leaves an indeterminate write for read-back and never confirms it again',async()=>{
  const {req,requestReview,publisher,reserve} = fixture();
  const confirmed = vi.fn();
  requestReview.mockImplementation(async (_,save)=>{ save(); confirmed(); throw Error('timeout'); });
  reserve.mockImplementationOnce(()=>{}).mockImplementation(()=>{throw Error('already reserved');});
  await expect(publisher.publish(req)).rejects.toMatchObject({details:{outcome:'unknown',operation:'create_mr'}});
  await expect(publisher.publish(req)).rejects.toThrow('already reserved');
  expect(confirmed).toHaveBeenCalledTimes(1);
});

it('refuses a mismatched branch, missing guard, stale base, changed grant or unowned remote',async()=>{
  const {req,remote,row,publisher,head,recheck,pushRepair,requestReview} = fixture();
  for (const change of [{branch:'master'},{branch:'starmate/T-2000'},{delivery:'push' as const},{guard:undefined},{targetBranch:'other'}])
    await expect(publisher.publish({...req,...change})).rejects.toThrow();
  head.mockResolvedValueOnce('c'.repeat(40));
  await expect(publisher.publish(req)).rejects.toThrow();
  recheck.mockRejectedValueOnce(Error('reassigned'));
  await expect(publisher.publish(req)).rejects.toThrow('reassigned');
  remote.head=base;
  await expect(publisher.publish(req)).rejects.toThrow();
  remote.head=sha;
  for (const entries of [[row,row],[{...row,destBranchName:'other'}],[{...row,status:'MERGED'}],[{...row,status:'ABANDONED'}],
    [{...row,status:'UNKNOWN'}],[{...row,subject:'changed'}],[{...row,srcBranch:{commit:{id:base}}}]]) {
    remote.reviews = entries;
    await expect(publisher.publish(req)).rejects.toThrow();
  }
  expect(pushRepair).not.toHaveBeenCalled();
  expect(requestReview).not.toHaveBeenCalled();
});

it('rechecks a revoked grant after branch push and before opening a review',async()=>{
  const {req,publisher,recheck,pushRepair,requestReview} = fixture();
  recheck.mockResolvedValueOnce(base).mockRejectedValueOnce(Error('paused'));
  await expect(publisher.publish(req)).rejects.toThrow('paused');
  expect(pushRepair).toHaveBeenCalledTimes(1);
  expect(requestReview).not.toHaveBeenCalled();
});
