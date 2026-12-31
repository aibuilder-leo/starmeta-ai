import { z } from 'zod';
import { ContentHash, GitCommitSha } from './evidence';
import { DesktopReceipt } from './desktop';

const label = z.string().trim().min(1).max(120);
const value = z.string().max(240);
const stamp = z.iso.datetime();
const key = z.string().regex(/^c[1-9]\d{0,2}$/);
const routeId = z.string().regex(/^w[1-9]\d?$/);
// Only Git-relative directory indexes. No user-supplied URL, command or selector.
export const WebIndex = z.string().max(120).regex(/^(?:[\w-][\w.-]*\/){1,6}index\.html$/)
  .refine(file => !file.includes('..'));
// Supplementary sites can be inspected in historical records, never replayed as the application.
export const ancillaryIndex = (path: string) =>
  /(?:^|\/)(?:(?:docs?|documentation)(?:[-_]site)?|landing(?:[-_]page)?|marketing|examples?|storybook|demos?|samples?)(?:\/|$)/i.test(path);
export const WebSite = z.strictObject({ entry: WebIndex, unbuilt: z.array(WebIndex).max(8), template: z.literal(true).optional() });
export type WebSite = z.infer<typeof WebSite>;
// Only paths actually served on the isolated loopback listener. The model may
// choose an operation, never a host, body, header, schema reference or script.
const segment = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,45}$/);
const endpoint = z.string().max(150).regex(/^\/(?:[A-Za-z0-9_-]+\/){0,7}[A-Za-z0-9_-]+\/?$/);
const verb = z.enum(['GET', 'POST']);
export const ApiOperation = z.strictObject({
  method: verb, path: endpoint, kind: z.enum(['read', 'page', 'create', 'get', 'list', 'delete']),
  resource: segment.optional(), parent: segment.optional(), crossPage: z.literal(true).optional(),
}).refine(op => !op.crossPage || op.kind === 'list', '跨页复查只适用于已登记的资源列表')
  .refine(op => op.kind === 'read' || op.method === 'POST' && (
  op.kind === 'page' ? /\/List[A-Z][A-Za-z0-9_]*$/.test(op.path) :
    !!op.resource && !!op.parent && op.path.endsWith('/' + op.kind[0]!.toUpperCase() + op.kind.slice(1) + op.resource + (op.kind === 'list' ? 's' : ''))
), '操作必须来自隔离服务声明的资源接口');
export type ApiOperation = z.infer<typeof ApiOperation>;
export const ApiCheck = z.enum(['读取成功', '分页契约一致', '创建标识一致', '回读标识一致', '列表包含新记录且分页一致', '删除已生效', '已找不到记录']);
export type ApiCheck = z.infer<typeof ApiCheck>;
// Keep the hash of the wire bytes and the small facts needed for independent
// verification. Raw request or response bodies never leave the sandbox.
export const HttpReceipt = z.strictObject({
  method: verb, path: z.union([endpoint, z.literal('/openapi.json')]),
  status: z.int().min(100).max(599), elapsedMs: z.int().min(0).max(120000),
  digest: ContentHash, bytes: z.int().min(0).max(4194304),
  code: z.union([z.int(), z.literal('other')]).optional(), fields: z.array(segment).max(16),
  operations: z.int().nonnegative().optional(),
  coverage: z.strictObject({
    selected: z.int().nonnegative(), restricted: z.int().nonnegative(), inputs: z.int().nonnegative(), other: z.int().nonnegative(),
  }).optional(),
  requested: z.union([
    z.strictObject({ page: z.literal(1), pageSize: z.union([z.literal(20), z.literal(100)]) }),
    z.strictObject({ page: z.literal(2), pageSize: z.literal(1) }),
  ]).optional(),
  matchesSecond: z.boolean().optional(),
  sameId: z.boolean().optional(),
  count: z.int().nonnegative().optional(), total: z.int().optional(),
  page: z.int().optional(), pageSize: z.int().optional(), deleted: z.boolean().optional(),
  sync: z.enum(['pending', 'skipped', 'synced', 'absent', 'other']).optional(),
}).refine(r => !r.coverage || r.method === 'GET' && r.path === '/openapi.json' &&
  Object.values(r.coverage).reduce((n, count) => n + count, 0) === r.operations, '范围计数必须来自本次服务声明')
  .refine(r => r.matchesSecond === undefined || r.requested?.page === 2, '仅在跨页复查时记录第二条标识的比对结果')
  .refine(r => !r.requested || r.method === 'POST' && /\/List[A-Z]/.test(r.path), '只记录固定的分页输入');
export type HttpReceipt = z.infer<typeof HttpReceipt>;
export const WebControl = z.strictObject({
  after: key.optional(), maxLength: z.int().min(1).max(240).optional(),
  disclosure: z.literal(true).optional(),
  listTab: z.string().regex(/^[A-Za-z][\w-]{0,39}$/).optional(),
  section: z.strictObject({ id: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/), title: label }).optional(),
  key, role: z.enum(['button', 'link', 'tab', 'textbox', 'combobox', 'checkbox', 'radio', 'switch', 'spinbutton', 'searchbox', 'status', 'operation']), api: ApiOperation.optional(),
  name: label, unnamed: z.literal(true).optional(), byValue: z.literal(true).optional(), liveId: z.string().regex(/^[A-Za-z][\w-]{0,39}$/).optional(), readOnly: z.literal(true).optional(), group: label.optional(), pressed: z.boolean().optional(), selected: label.optional(), options: z.array(label).max(32).optional(), blocked: z.boolean(),
}).refine(c => (c.role === 'operation') === !!c.api && (!c.api || !c.after && !c.blocked && !c.readOnly), '接口入口必须绑定一项真实操作')
  .refine(c => !c.section || c.role === 'link' && !c.blocked && !c.unnamed, '只有可用链接才能绑定页面段落')
  .refine(c => !c.maxLength || ['textbox', 'searchbox'].includes(c.role), '输入长度上限仅适用于文本框')
  .refine(c => !c.disclosure || c.role === 'button' && !c.unnamed && !c.byValue && c.pressed === undefined,
    '展开控件必须绑定可见的分组名称')
  .refine(c => !c.listTab || c.role === 'tab' && !c.unnamed && c.pressed === undefined, '列表导航只能绑定具名页签，选中状态不可推断')
  .refine(c => !c.byValue || (c.role === 'button' && !c.unnamed && /^\p{L}[\p{L}_-]{0,19}$|^[\p{Sm}*/%.-]$/u.test(c.name)), '仅限短按钮标识')
  .refine(c => !c.liveId || (c.role === 'status' && c.readOnly && !c.unnamed), '动态内容仅用于读取结果');
export type WebControl = z.infer<typeof WebControl>;

// References are resolved against the observed controls, never CSS, JS or a URL.
export const WebAction = z.tuple([key, z.enum(['click', 'fill', 'select', 'enter', 'request']), value])
  .refine(([, op, v]) => op !== 'request' || !v, '请求不接受自定义参数');
export const WebExpectation = z.tuple([z.union([key, z.literal('page')]),
  z.enum(['text', 'absent', 'content', 'value', 'pressed', 'selected', 'checked', 'visible', 'section', 'results', 'http']), value])
  .refine(([k, rule, v]) => rule !== 'http' || k !== 'page' && ApiCheck.safeParse(v).success, '只能核对已知的接口契约')
  .refine(([target, rule, expected]) => rule !== 'results' || target === 'page' && ['减少且非空', '无匹配项', '恢复初始数量'].includes(expected),
    '结果数量只能在页面级比较');
export const WebPath = z.strictObject({
  area: z.string().trim().min(1).max(30).optional(), title: label, goal: label, actions: z.array(WebAction).min(1).max(10),
  expect: z.array(WebExpectation).min(1).max(6),
});
export type WebPath = z.infer<typeof WebPath>;
export const WebRoute = WebPath.extend({ id: routeId });
export type WebRoute = z.infer<typeof WebRoute>;
export const WebCall = z.strictObject({
  role: z.enum(['map', 'locate', 'repair', 'judge']), id: z.uuid(), at: stamp, summary: z.string().min(1).max(400),
  receipt: DesktopReceipt, usage: z.strictObject({ input: z.int().nonnegative(), output: z.int().nonnegative(), costMilli: z.number().nonnegative().optional() }).optional(),
  verdict: z.enum(['pass', 'fail', 'unclear']).optional(),
});
export type WebCall = z.infer<typeof WebCall>;
export const WebFrame = z.strictObject({
  at: stamp, action: z.string().min(1).max(420), state: value.optional(), image: ContentHash.optional(), http: HttpReceipt.optional(),
  observations: z.array(z.strictObject({ check: label, expected: value, actual: value, ok: z.boolean() })).max(6),
}).refine(f => !!f.image !== !!f.http, '每步必须有且仅有一种现场证据');
export type WebFrame = z.infer<typeof WebFrame>;
export const WebWalk = z.strictObject({
  id: z.uuid(), route: routeId, variant: z.boolean(), outcome: z.enum(['pass', 'fail', 'blocked']),
  frames: z.array(WebFrame).min(1).max(11), note: value, denied: z.int().nonnegative(),
}).refine(w => w.outcome === 'blocked' || w.frames.length > 0 && w.frames.at(-1)!.observations.length > 0 &&
  (w.outcome === 'pass') === w.frames.at(-1)!.observations.every(o => o.ok) && w.denied === 0,
'结论与实际断言或副作用不符');
export type WebWalk = z.infer<typeof WebWalk>;

// The map's preview is stable across later attempts. A failed assertion is
// still reproducible. Older maps without previews keep their existing scope.
export function webMapReadiness(samples: Pick<WebWalk, 'route' | 'outcome' | 'denied'>[] = [], api = false) {
  const unavailable = samples.filter(w => w.outcome === 'blocked');
  const blocked = new Set(unavailable.map(w => w.route));
  const captured = samples.length - unavailable.length;
  if (!captured && unavailable.length) {
    const reason = unavailable.every(w => w.denied > 0) ? '隔离浏览器拦截了写请求。请提供不依赖写请求的只读预览，再重新建图。' :
      '请查看各路径的受阻步骤，核对隔离预览和测试身份后重新建图。';
    return { blocked, status: 'blocked' as const, message: `全部 ${samples.length} 条候选路径受阻，暂时无法走查。${reason}` };
  }
  const mismatches = samples.filter(w => w.outcome === 'fail').length;
  const message = `已${api ? '实测' : '实拍'} ${captured} / ${samples.length} 条候选路径。` +
    (blocked.size ? `${blocked.size} 条受阻，只能回看。` : '') +
    (mismatches ? `${mismatches} 条与推测的预期不符，请先核对产品约定。` : '请选出要检查的路径，核对预期结果。');
  return { blocked, status: 'draft' as const, message };
}

// Discovery observations have no verdict. They remain available when inference fails.
const observation = WebFrame.refine(f => !!f.image && !f.observations.length, '探索现场没有验收结论');
export const WebScene = z.strictObject({
  via: key, title: label, labels: z.array(label).max(14), frame: observation,
  aliases: z.array(key).max(9).optional(),
  next: z.array(z.strictObject({ key, frame: observation })).max(3).optional(),
});
export type WebScene = z.infer<typeof WebScene>;
export const WebHint = z.strictObject({ file: label, line: z.int().positive(), title: label });
export type WebHint = z.infer<typeof WebHint>;
export const WebSurvey = z.strictObject({
  site: WebSite.optional(), preview: z.enum(['static', 'dev', 'dsh', 'asgi']), http: HttpReceipt.optional(), entryPath: z.string().regex(/^\/(?:#\/[a-z0-9_/?=&.-]{0,96})?$/i), sources: z.array(label).max(40), controls: z.array(WebControl).max(160),
  entry: ContentHash, scenes: z.array(WebScene).max(10).optional(), hints: z.array(WebHint).max(32).optional(),
}).refine(s => s.preview === 'asgi'
  ? s.http?.path === '/openapi.json' && s.http.method === 'GET' && s.http.status === 200 && s.http.digest === s.entry &&
    !s.site && !s.scenes?.length && s.controls.every(c => c.api)
  : !s.http && s.controls.every(c => !c.api), '接口证据与页面证据不可混用');
export type WebSurvey = z.infer<typeof WebSurvey>;
export const WebMapBody = WebSurvey.safeExtend({
  projectId: label, sha: GitCommitSha, environment: ContentHash, at: stamp,
  routes: z.array(WebRoute).max(10), samples: z.array(WebWalk).max(10).optional(), discovery: WebCall,
});
export const WebMap = WebMapBody.safeExtend({ revision: ContentHash });
export type WebMap = z.infer<typeof WebMap>;
export const WebPass = z.strictObject({
  id: z.uuid(), phase: z.enum(['discover', 'preview', 'walk', 'replay', 'verify']), sha: GitCommitSha,
  startedAt: stamp, endedAt: stamp, sandbox: label, browser: label, snapshot: ContentHash,
  startupRetries: z.int().min(1).max(4).optional(),
  entry: ContentHash, http: HttpReceipt.optional(), walks: z.array(WebWalk).max(20),
});
export type WebPass = z.infer<typeof WebPass>;
// from is the Git parent used for this attempt. A rejected, ineffective edit may be skipped.
// patch is always the cumulative diff against WebRun.sha, including on a retry.
export const WebCandidate = z.strictObject({
  sha: GitCommitSha, from: GitCommitSha, files: z.array(z.string().min(1).max(280)).min(1).max(6),
  patch: ContentHash, at: stamp, attempt: z.int().min(1).max(3), status: z.enum(['checking', 'accepted', 'rejected', 'blocked']),
});
// An outline is an index of source locations, with no runtime outcomes or executable actions.
const relative = z.string().max(226).regex(/^[\w-][\w./-]*$/).refine(path => !path.includes('..'));
const citation = z.strictObject({ file: relative, line: z.int().positive(), title: label });
// Older maps only recorded a test-file hint. A static reference is never a runtime verdict.
const testReference = citation.extend({ basis: z.enum(['symbol', 'helper', 'route']).optional() });
export const ProductFact = citation.extend({ test: testReference.optional() });
export type ProductFact = z.infer<typeof ProductFact>;
export const ProductOutline = z.strictObject({
  kind: z.enum(['desktop', 'service']), excluded: z.array(WebIndex).max(8),
  paths: z.array(z.strictObject({
    title: label, goal: value.min(1), steps: z.array(ProductFact).min(1).max(6),
  })).min(1).max(12),
});
export type ProductOutline = z.infer<typeof ProductOutline>;
export const WebRun = z.strictObject({
  id: z.uuid(), requestId: z.uuid(), projectId: label, actor: label, employeeId: label, employeeRevision: label, sha: GitCommitSha, environment: ContentHash,
  outline: ProductOutline.optional(), survey: WebSurvey.optional(), mapRevision: ContentHash.optional(), scope: z.array(routeId).max(10), repair: z.boolean(),
  source: z.enum(['checkout', 'github']).optional(), triggeredBy: z.uuid().optional(), worker: ContentHash.optional(),
  startedAt: stamp, endedAt: stamp.optional(), status: z.enum(['running', 'draft', 'outline', 'passed', 'reproduced', 'review', 'blocked', 'stopped', 'failed']),
  message: value, passes: z.array(WebPass).max(5), calls: z.array(WebCall).max(24), candidates: z.array(WebCandidate).max(3),
}).refine(r => r.status === 'outline'
  ? !!r.outline && !r.survey && !r.mapRevision && !r.scope.length && !r.repair && !r.passes.length && !r.candidates.length &&
    r.calls.every(call => call.role === 'map' && !call.verdict)
  : !r.outline, '源码路径只能用于阅读，不能作为走查或验收证据');
export type WebRun = z.infer<typeof WebRun>;

// Only an explicit opt-in allows bounded, read-only replays on later revisions.
const command = { requestId: z.uuid() };
const confirmed = { ...command, employeeId: label, confirmed: z.literal(true), sha: GitCommitSha };
export const WebCheckCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('discover'), ...confirmed }),
  z.strictObject({ action: z.literal('run'), ...confirmed, revision: ContentHash, repair: z.boolean(), follow: z.literal(true).optional(),
    scope: z.array(routeId).min(1).max(5).refine(xs => new Set(xs).size === xs.length) }),
  z.strictObject({ action: z.literal('unfollow'), ...command, runId: z.uuid() }),
  z.strictObject({ action: z.literal('stop'), ...command, runId: z.uuid() }),
]);
export type WebCheckCommand = z.infer<typeof WebCheckCommand>;
export type WebCheckView = {
  enabled: boolean; source?: 'github' | 'checkout'; follow?: { runId: string; remaining: number; until: string };
  employees: { id: string; name: string; repair: boolean }[]; reason?: string; sha?: string; environment?: string; map?: WebMap; current?: WebRun; history: WebRun[];
};
