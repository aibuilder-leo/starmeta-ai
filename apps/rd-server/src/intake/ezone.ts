import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseEnv } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ErrorCodes, RdError, requestHash, type IntakeBranch } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv, gitOk } from '../git';
import { pushWithAskpass, type PublishRequest } from '../publisher';

const name = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,62}$/);
const absolute = z.string().refine(isAbsolute);
export const EzoneConfig = z.strictObject({
  executable: absolute, credentialFile: absolute,
  origin: z.url().refine(value => new URL(value).origin === value && value.startsWith('https://')),
  repository: z.string().min(3).max(128).refine(value => {
    const parts = value.split('/');
    return parts.length >= 2 && parts.every(part => name.safeParse(part).success);
  }),
  company: name, base: name, allowCreateBranch: z.boolean().default(false),
  gitUsername: name.optional(), allowRepairReview: z.literal(true).optional(),
}).refine(c=>!c.allowRepairReview || !!c.gitUsername);
export type EzoneConfig = z.infer<typeof EzoneConfig>;

export interface BranchGateway {
  head(branch: string): Promise<string | null>;
  create(plan: IntakeBranch, authorize: () => void | Promise<void>): Promise<void>;
  syncBase?(path: string, sha: string): Promise<void>;
}

const invalid = () => new RdError(ErrorCodes.not_ready, 'EzOne 连接或返回结果不可用，请核对服务端配置及仓库授权');
const rows = z.object({
  ok: z.literal(true), code: z.literal(0), status: z.literal(200),
  data: z.array(z.object({ name: z.string(), commit: z.object({ id: z.string().regex(/^[0-9a-f]{40}$/) }) })),
});
type Call = (params: Record<string, unknown>) => Promise<unknown>;

const reviews = rows.extend({data:z.array(z.object({
  seq:z.coerce.number().int().positive(),status:z.string(),subject:z.string(),
  srcBranchName:z.string(),destBranchName:z.string(),
  srcBranch:z.object({commit:z.object({id:z.string().regex(/^[0-9a-f]{40}$/)})}),
}))});
export function ezoneRemote(config:EzoneConfig) {
  return config.origin+'/'+config.company+'/'+config.repository+'.git';
}

// A fixed set of control-plane operations on one repository. No MCP tool is exposed to the model.
export class EzoneBranches implements BranchGateway {
  constructor(private readonly config: EzoneConfig, private readonly resolveToken?:()=>string) {}

  private async credentials() {
    if(this.resolveToken) return this.resolveToken();
    const {credentialFile,origin,company,repository} = this.config;
    try {
      const file = await stat(credentialFile);
      if (!file.isFile() || (file.mode & 0o077) || (process.getuid && file.uid !== process.getuid()) || file.size > 65536) throw invalid();
      const env = parseEnv(await readFile(credentialFile, 'utf8'));
      if (env.EZONE_BASE_URL?.replace(/\/$/, '') !== origin || !env.EZONE_ACCESS_TOKEN || env.EZONE_COMPANY_NAME !== company ||
          (this.config.gitUsername && env.EZONE_REPOSITORY !== repository)) throw invalid();
      return env.EZONE_ACCESS_TOKEN;
    } catch { throw invalid(); }
  }

  async syncBase(path: string, sha: string) {
    const {gitUsername,base}=this.config;
    if (!gitUsername) return;
    const ref='refs/heads/'+base, remote=ezoneRemote(this.config);
    const git=(...args:string[])=>gitOk(path,args,path);
    if (!/^[0-9a-f]{40}$/.test(sha) || git('remote','get-url','origin')!==remote ||
        git('rev-parse','--is-bare-repository')!=='true') throw invalid();
    if (git('rev-parse',ref)===sha) return;
    const auth='Authorization: Basic '+Buffer.from(gitUsername+':'+await this.credentials()).toString('base64');
    try {
      // Explicit, non-forced refspec. A rewritten upstream must be reviewed by the project owner.
      await promisify(execFile)('git',['-c','core.hooksPath=/dev/null','-c','protocol.version=0',
        '-c','http.followRedirects=false','fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',
        '--no-auto-maintenance','--',remote,ref+':'+ref],{cwd:path,timeout:90000,maxBuffer:256000,
        env:{...gitEnv(path),GIT_CONFIG_COUNT:'4',GIT_CONFIG_KEY_3:'http.'+remote+'.extraHeader',GIT_CONFIG_VALUE_3:auth}});
    } catch { throw invalid(); }
    if (git('rev-parse',ref)!==sha) throw invalid();
  }

  async pushRepair(input: PublishRequest) {
    const {allowRepairReview,gitUsername}=this.config;
    if (!allowRepairReview || !gitUsername || !input.guard || input.delivery!=='merge_request') throw invalid();
    await pushWithAskpass(input,{token:await this.credentials(),httpRemote:ezoneRemote(this.config)},gitUsername);
  }

  private async reviews(call:Call, branch:string) {
    const {data}=reviews.parse(await call({operation_id:'code:v2ListReviewsUsingGET_1',
      query:{listType:'ALL',srcBranch:branch,pageNumber:1,pageSize:10}}));
    if (data.length>=10 || data.some(r=>r.srcBranchName!==branch)) throw invalid();
    return data;
  }

  observe(branch:string) {
    return this.using(false,async call=>({
      head:await this.lookup(call,branch),reviews:await this.reviews(call,branch),
    }));
  }

  async requestReview(input:PublishRequest,reserve:()=>void) {
    if (!this.config.allowRepairReview || input.targetBranch!==this.config.base || !input.guard ||
        input.delivery!=='merge_request' || input.branch!=='starmate/'+input.publicNumber) throw invalid();
    await this.using(true,async call=>{
      if (await this.lookup(call,input.branch)!==input.sha || (await this.reviews(call,input.branch)).length) throw invalid();
      const body={srcBranch:input.branch,destBranch:input.targetBranch,subject:input.description};
      const args={operation_id:'code:v2AddReviewUsingPOST_1',body,
        idempotency_key:requestHash([this.config.repository,body,input.sha])};
      input.guard!();
      const challenge=z.object({needs_confirmation:z.literal(true),confirm_token:z.string().min(1)}).parse(await call(args));
      input.guard!();
      reserve();
      await call({...args,confirm_token:challenge.confirm_token});
    });
  }

  private async using<T>(write: boolean, run: (call: Call) => Promise<T>): Promise<T> {
    const { executable, origin, repository } = this.config;
    const client = new Client({ name: 'starmate-intake', version: '1' });
    try {
      const transport = new StdioClientTransport({ command: executable, stderr: 'ignore', cwd: '/', env: {
        EZONE_BASE_URL: origin, EZONE_ACCESS_TOKEN: await this.credentials(), EZONE_COMPANY_NAME: this.config.company,
        EZONE_TOOLSET: 'discovery', EZONE_READ_ONLY: String(!write), EZONE_CONFIRM_WRITES: 'all',
        EZONE_ALLOW_RUNTIME_TOKEN: 'false', EZONE_TIMEOUT: '12', EZONE_VERIFY_SSL: 'true', PYTHONDONTWRITEBYTECODE: '1',
      } });
      await client.connect(transport, { timeout: 15000 });
      return await run(async params => {
        this.resolveToken?.();
        const result = await client.callTool({ name: 'ezone_call_api', arguments: {
          ...params, path_params: { repoKey: repository },
        } }, { timeout: 20000 });
        if (result.isError) throw invalid();
        if (result.structuredContent) return result.structuredContent;
        const first = result.content[0];
        if (first?.type !== 'text') throw invalid();
        return JSON.parse(first.text) as unknown;
      });
    } catch (error) {
      if (error instanceof RdError) throw error;
      throw invalid();
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async lookup(call: Call, branch: string) {
    const { data } = rows.parse(await call({ operation_id: 'code:v2ListBranchesUsingGET_1',
      query: { query: branch, pageNumber: 1, pageSize: 30 } }));
    const exact = data.filter(row => row.name === branch);
    if (exact.length > 1 || (!exact.length && data.length >= 30)) throw invalid();
    return exact[0]?.commit.id ?? null;
  }

  head(branch: string) {
    return this.using(false, call => this.lookup(call, branch));
  }

  async create(plan: IntakeBranch, authorize: () => void | Promise<void>) {
    const { repository, base, allowCreateBranch } = this.config;
    if (!allowCreateBranch || repository !== plan.repository || base !== plan.base ||
        !/^starmate-galaxy-[1-9]\d{0,18}-[a-f0-9]{12}$/.test(plan.branch) || base === plan.branch)
      throw new RdError(ErrorCodes.unauthorized_action, '未授权创建此验收分支');
    await this.using(true, async call => {
      if (await this.lookup(call, base) !== plan.sha || await this.lookup(call, plan.branch))
        throw new RdError(ErrorCodes.conflict, '基线已变化或目标分支已存在，请重新核对');
      const args = { operation_id: 'code:v2AddBranchUsingPOST_1', idempotency_key: requestHash([repository, plan.branch, plan.sha]),
        body: { name: plan.branch, refType: 'COMMIT', refName: plan.sha, commitId: plan.sha } };
      await authorize();
      const challenge = z.object({ needs_confirmation: z.literal(true), confirm_token: z.string().min(1) }).parse(await call(args));
      await authorize();
      await call({ ...args, confirm_token: challenge.confirm_token });
      // The only proof of success is a separate read of the requested branch and exact commit.
    });
  }
}
