import { z } from 'zod';
import { readBoundedJson } from '../bounded-json';
import { galaxyDetails, privateJson, type IntakeProfile } from './galaxy';
import { projectSnapshot } from './issue-list';

type Scope = IntakeProfile['galaxy'];
const credentials = z.strictObject({
  origin: z.string(), token: z.string().regex(/^glx_[A-Za-z0-9_-]{12,256}$/),
});
export type GalaxyCredential = z.infer<typeof credentials>;
const id = z.int().positive();
const page = z.object({
  count: z.int().min(0).max(500), page_size: id, page_total: z.int().nonnegative(),
  next: z.union([z.string(),z.number(),z.boolean()]).nullable(),
  results: z.array(z.object({ id, projectId:id, requirementId:z.int().nullable() }).passthrough()).max(500),
});
const issue = z.object({
  processorId:id.nullable(), title:z.string(), description:z.string().nullish(), priorityName:z.string().nullish(),
  statusNameObj:z.object({name:z.string()}), solutionNameObj:z.object({name:z.string()}).nullish(),
  createTime:z.string(), updateTime:z.string(),
});

export class GalaxyReadError extends Error {}

function failed(code: number) {
  if (code === 401) return new GalaxyReadError('Galaxy 未通过身份验证（401），请核对只读令牌和有效期');
  if (code === 403) return new GalaxyReadError('Galaxy 拒绝读取问题（403），请核对项目、需求读取权限和空间授权');
  if (code === 429) return new GalaxyReadError('Galaxy 读取受限（429），稍后自动重试');
  return new GalaxyReadError('Galaxy 问题列表暂时不可用，请检查服务状态和网络');
}

function tokenFor(origin: string, file: string | undefined, secret?: GalaxyCredential) {
  try {
    const key = credentials.parse(file ? privateJson(file) : secret);
    if (key.origin === origin) return key.token;
  } catch { /* Credential values and paths must never enter the project view. */ }
  throw new GalaxyReadError(file ? '请核对 Galaxy 凭证文件的归属、权限和服务地址' : '星伴服务尚未载入此项目的 Galaxy 只读凭证');
}

// Discard inline images and markup before the existing redaction and storage limits.
// Only the current assignee's description may be used as evidence.
function summary(html: string) {
  return html.replace(/<[^<>]*>/g,' ').replace(/data:\S+/gi,' ').replace(/\s+/g,' ').trim().slice(0,2000);
}

export async function readGalaxyApi(scope: Scope, signal: AbortSignal, request = fetch, secret?: GalaxyCredential) {
  const { origin,project,requirement,watch } = scope;
  if (!watch?.api || scope.snapshotFile) throw new Error('galaxy_api_disabled');
  const { processorId,api } = watch;
  const headers = {
    Accept:'application/json', Authorization:'Bearer '+tokenFor(origin,api.credentialFile,secret),
    'X-Issue-User-Id-Contract':'user-info-v2', currentSpaceId:String(api.spaceId),
  };
  const ids = new Set<number>();
  const rows = [];
  let count: number | undefined, size: number | undefined;
  const incomplete = () => new GalaxyReadError('Galaxy 问题列表不完整或字段有变化，已暂停接单，等待下次完整核验');
  // Rebuild the URL for every page. Never follow an upstream link with the server's credential.
  for (let n=1; ; n++) {
    const url = new URL('/galaxy-api/issue/list',origin);
    url.search = new URLSearchParams({project__in:project,relatedToMe:String(processorId),page:String(n)}).toString();
    let response: Response;
    try {
      response = await request(url,{method:'GET',headers,redirect:'error',credentials:'omit',signal});
    } catch { throw failed(0); }
    if (!response.ok) {
      void response.body?.cancel().catch(()=>undefined);
      throw failed(response.status);
    }
    try {
      // Rich text may contain large screenshot data URLs. Bound the decoded page, then discard raw data.
      const body = z.object({code:z.int(),data:z.unknown().optional()}).parse(await readBoundedJson(response,16*1024*1024));
      if (body.code !== 200) throw failed(body.code);
      const data = page.parse(body.data);
      count ??= data.count;
      size ??= data.page_size;
      const pages = Math.ceil(count/size);
      if (data.count !== count || data.page_size !== size ||
          (data.page_total !== pages && !(count === 0 && data.page_total === 1)) ||
          data.results.length !== Math.min(size,count-ids.size) || Boolean(data.next) !== (n < pages)) throw incomplete();
      for (const item of data.results) {
        if (String(item.projectId) !== project || ids.has(item.id)) throw incomplete();
        ids.add(item.id);
        if (String(item.requirementId) !== requirement) continue;
        const detail = issue.parse(item);
        rows.push({
          id:item.id,projectId:item.projectId,requirementId:item.requirementId,processorId:detail.processorId,
          title:detail.title,description:detail.processorId===processorId ? summary(detail.description ?? '') : '',
          status:detail.statusNameObj.name,resolution:detail.solutionNameObj?.name ?? '',priority:detail.priorityName ?? '',
          created:detail.createTime,updated:detail.updateTime,
        });
      }
      if (n >= pages) break;
    } catch (error) {
      if (error instanceof GalaxyReadError) throw error;
      throw incomplete();
    }
  }
  try {
    const data = projectSnapshot(scope,{url:origin+'/projectInfo/issue/'+project,processorId,
      offset:-api.utcOffsetMinutes,count,scanned:ids.size,rows});
    return galaxyDetails(scope,data);
  } catch { throw incomplete(); }
}
