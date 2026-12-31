import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiOperation, HttpReceipt, WebControl, WebPath, WebWalk, type ApiCheck, type WebFrame, type WebRoute } from '@starmeta-ai/contracts/rd';
import type { Ask } from './model';
import { readable, requireWeb } from './source';

type Program = Pick<WebPath, 'actions' | 'expect'>;
const programs = (controls: WebControl[]) => {
  const result: Program[] = [];
  const add = (...steps: [WebControl, ApiCheck][]) => result.push({
    actions: steps.map(([c]) => [c.key, 'request', '']), expect: steps.map(([c, test]) => [c.key, 'http', test]),
  });
  const available = controls.filter(c => c.api && !c.blocked && !c.readOnly);
  for (const c of available) {
    const op = c.api!;
    if (op.kind === 'read') add([c, '读取成功']);
    if (op.kind === 'page') add([c, '分页契约一致']);
    if (op.kind !== 'create') continue;
    const follow = (kind: ApiOperation['kind']) => available.find(x => x.api?.kind === kind &&
      x.api.resource === op.resource && x.api.parent === op.parent &&
      x.api.path.slice(0, x.api.path.lastIndexOf('/')) === op.path.slice(0, op.path.lastIndexOf('/')));
    const read = follow('get'), list = follow('list'), remove = follow('delete');
    if (read) add([c, '创建标识一致'], [read, '回读标识一致']);
    if (list) add([c, '创建标识一致'], [list, '列表包含新记录且分页一致']);
    if (read && remove) add([c, '创建标识一致'], [remove, '删除已生效'], [read, '已找不到记录']);
  }
  return result;
};

export const allowedApiPath = (path: Program, controls: WebControl[]) => programs(controls).some(p =>
  JSON.stringify(p.actions) === JSON.stringify(path.actions) && JSON.stringify(p.expect) === JSON.stringify(path.expect));

const secondPage = '第二页仅返回原列表的第二条记录，且总数不变';
export function apiExpectations(route: WebRoute, controls: WebControl[], variant: boolean) {
  const last = route.expect.at(-1);
  if (!variant || !last || !controls.find(c => c.key === last[0])?.api?.crossPage) return route.expect;
  return [...route.expect, [last[0], 'http', secondPage] as const];
}

// Give the developer the contract and the redacted response shape of one
// failing request. No generated identifiers, hidden inputs or other handlers.
export function failedRequest(route: WebRoute, issue: WebWalk, controls: WebControl[]) {
  const index = issue.frames.at(-1)?.observations.findIndex(o => !o.ok) ?? -1;
  const step = apiExpectations(route, controls, issue.variant)[index];
  if (step?.[1] !== 'http') return;
  const op = controls.find(c => c.key === step[0])?.api;
  const reply = issue.frames[index + 1]?.http;
  requireWeb(op && reply && op.method === reply.method && op.path === reply.path, '无法核对失败的接口。');
  const { resource, kind, method, path } = op;
  let contract = step[2];
  if ((kind === 'get' || kind === 'create') && contract !== '已找不到记录')
    contract += '，Data.' + resource + '.' + resource + 'Id 应与创建时的标识一致';
  if (kind === 'list' || kind === 'page') {
    contract += '，Data.Page 和 Data.PageSize 分别与请求的 Page 和 PageSize 一致';
    if (step[2] === secondPage) contract += '。在相同筛选和排序下，第二页的唯一记录须对应原列表第二条，且总数不变';
    else if (kind === 'list') contract += '，Data.' + resource + 's 中应包含刚创建的标识';
  }
  const { status, code, fields, page, pageSize, count, total, sameId, deleted, sync, matchesSecond } = reply;
  return { method, path, contract, response: { status, code, fields, page, pageSize, count, total, sameId, deleted, sync, matchesSecond } };
}

// Only offer the body of an unambiguous, directly decorated function. If
// routing uses computed paths, the reviewer can still inspect the failed run.
export function handlerBody(source: string, op: Pick<ApiOperation, 'method' | 'path'>) {
  const matches = [...source.matchAll(/^@[\w.]+\.(get|post)\(\s*["'](\/[\w/-]+)["'][^\n]*\)[ \t]*\n(?=(?:async )?def \w+\()/gm)]
    .filter(m => m[1]!.toUpperCase() === op.method && op.path.endsWith(m[2]!));
  if (matches.length !== 1) return '';
  const start = matches[0]!.index! + matches[0]![0].length;
  const lines = source.slice(start).split('\n');
  const signature = lines.findIndex(line => /\)[ \t]*(?:->[^:\n]+)?:[ \t]*$/.test(line));
  if (signature < 0 || signature > 40 || lines.slice(1, signature).some(line => /^\S/.test(line))) return '';
  const body = lines.slice(signature + 1).join('\n').split(/\n(?=\S)/, 1)[0]!.trimEnd();
  return /^[ \t]/.test(body) && body.length <= 18000 ? body : '';
}

const title = z.string().trim().min(1).max(120).refine(readable);
const selection = z.strictObject({
  summary: z.string().min(1).max(400).refine(readable),
  routes: z.array(z.strictObject({ index: z.int().positive(), area: title.max(30), title, goal: title })).min(1).max(10),
});
export async function mapApiPaths(ask: Ask, controls: WebControl[], titles: string) {
  const plans = programs(controls);
  requireWeb(plans.length, '接口声明已读取，尚无可在临时数据上独立验证的操作。');
  const options = plans.map((p, i) => ({ index: i + 1, steps: p.expect.map(([key, , rule]) => {
    const op = controls.find(c => c.key === key)!.api!;
    return [op.method, op.path, rule];
  }) }));
  const answer = await ask('map', '你是后端产品地图制作者。根据隔离服务实时登记的操作、断言和测试名称，选出值得验证的互不重复的业务路径，优先覆盖创建后回读、列表分页、删除反查等不同契约。每项只选一次。概括中文功能区、用户操作和可观测结果，避免用 HTTP 状态代替业务结果。只在本地临时库检查，不涉及外部服务或远端运行时同步。不能改变步骤或增加接口。输出 {summary,routes:[{index,area,title,goal}]}，index 为给定的方案编号。', { options, titles }, selection);
  const seen = new Set<number>();
  const routes: WebRoute[] = [];
  for (const { index, ...name } of answer.routes) {
    const p = plans[index - 1];
    if (!p || seen.has(index)) continue;
    seen.add(index);
    routes.push({ id: 'w' + (routes.length + 1), ...WebPath.parse({ ...name, ...p }) });
  }
  requireWeb(routes.length, '模型没有选出来自本次服务的可执行路径。');
  return routes;
}

const trace = z.strictObject({ at: z.iso.datetime(), http: HttpReceipt });
const records = z.strictObject({ entry: trace, operations: z.array(ApiOperation).max(32), traces: z.array(z.array(trace).min(1).max(3)).max(20) });
const same = (a: ApiOperation, b: ApiOperation) => a.method === b.method && a.path === b.path &&
  a.kind === b.kind && a.parent === b.parent && a.resource === b.resource && a.crossPage === b.crossPage;

// Compute verdicts here from wire facts. The application cannot supply a verdict
// or substitute a new assertion, even when it changes its own OpenAPI document.
function actual(r: HttpReceipt, check: string, variant: boolean, previous?: HttpReceipt) {
  const success = r.status >= 200 && r.status < 300 && (r.code === 0 || (r.method === 'GET' && r.code === undefined));
  const page = r.page === 1 && r.pageSize === (variant ? 20 : 100) && r.count !== undefined && r.count <= r.pageSize &&
    r.total !== undefined && r.total >= r.count;
  const status = 'HTTP ' + r.status + (r.code !== undefined ? ' · 业务码 ' + r.code : '');
  if (check === '已找不到记录') return (r.status === 404 || r.status === 200 && r.code === 404) && r.sameId === false ? check : status;
  if (!success) return status;
  if (check === secondPage) {
    if ((previous?.count ?? 0) < 2) return '原列表不足两条，无法核对第二条标识';
    if (r.page !== 2 || r.pageSize !== 1 || r.count !== 1 || r.total !== previous?.total)
      return '返回第 ' + r.page + ' 页 · 每页 ' + r.pageSize + ' 条 · 本页 ' + r.count + ' 条 · 总数 ' + r.total;
    return r.matchesSecond ? check : '第二页的标识与原列表第二条不一致';
  }
  if (check === '删除已生效') return r.deleted === true && r.sync !== 'pending' ? check : '未确认删除';
  if (check === '读取成功') return (r.count !== undefined || r.method === 'GET' && !!r.fields.length) ? check : '未返回有效集合或字段';
  if (check !== '分页契约一致' && !r.sameId) return '返回标识不匹配或未找到新记录';
  if (check.includes('分页') && !page) return '页码 ' + r.page + ' · 每页 ' + r.pageSize + ' · 本页 ' + r.count + ' · 总数 ' + r.total;
  return check;
}

export function apiResults(output: unknown, mapped: WebControl[], paths: (WebRoute & { variant: boolean })[]) {
  const { entry, operations, traces } = records.parse(output);
  requireWeb(entry.http.path === '/openapi.json' && entry.http.method === 'GET' && entry.http.status === 200 &&
    entry.http.operations && entry.http.operations >= new Set(operations.map(op => op.path)).size &&
    (!entry.http.coverage || entry.http.coverage.selected === new Set(operations.map(op => op.path)).size) &&
    new Set(operations.map(op => op.method + op.path)).size === operations.length &&
    traces.length === paths.length, '未收到与服务声明和走查范围一致的记录。');
  const controls = operations.map((api, i) => WebControl.parse({ api, blocked: false, key: 'c' + (i + 1),
    role: 'operation', name: api.path.split('/').filter(Boolean).at(-1) }));
  const walks = traces.map((rows, i) => {
    const path = paths[i]!;
    requireWeb(allowedApiPath(path, mapped), '无法核对本次接口走查的步骤和预期。');
    const observations: WebFrame['observations'] = [];
    const frames: WebFrame[] = [{ ...entry, observations: [], action: '读取本次服务的接口声明' }];
    const expectedSteps = apiExpectations(path, mapped, path.variant);
    requireWeb(rows.length <= expectedSteps.length, '返回了未确认的接口请求。');
    for (const [index, row] of rows.entries()) {
      const [key, , expected] = expectedSteps[index]!;
      const op = mapped.find(c => c.key === key)?.api;
      const r = row.http;
      requireWeb(op && operations.some(current => same(op, current)) && r.method === op.method && r.path === op.path,
        '实际接口与确认的地图不一致。');
      if (expected === secondPage)
        requireWeb(r.requested?.page === 2 && r.requested.pageSize === 1 && r.matchesSecond !== undefined,
          '跨页复查的请求或标识比对证据不完整。');
      else if (op.kind === 'list' || op.kind === 'page')
        requireWeb(r.requested?.page === 1 && r.requested.pageSize === (path.variant ? 20 : 100),
          '实测请求与确认的分页输入不一致。');
      const value = actual(r, expected, path.variant, rows[index - 1]?.http);
      const check = op.path.split('/').filter(Boolean).at(-1)!;
      observations.push({ check, expected, actual: value, ok: value === expected });
      frames.push({ ...row, action: r.method + ' ' + r.path, observations: [], state: value });
    }
    const last = rows.at(-1)!.http;
    const missingPage = expectedSteps.length > rows.length && rows.length === path.actions.length &&
      last.status >= 200 && last.status < 300 && last.code === 0;
    const incomplete = rows.length < path.actions.length || missingPage;
    const restricted = rows.some(({ http }) => [401, 403, 429, 503].includes(http.status) ||
      [401, 403, 429].some(code => http.code === code));
    const outcome = restricted || incomplete ? 'blocked' : observations.every(o => o.ok) ? 'pass' : 'fail';
    const note = restricted ? '隔离身份或依赖服务不可用，未判为代码缺陷。' :
      missingPage ? '缺少第二页的独立回执。' : incomplete ? '测试记录创建未确认，已停止后续请求。' : '';
    frames.at(-1)!.observations = observations;
    return WebWalk.parse({ id: randomUUID(), route: path.id, variant: path.variant, frames, outcome, denied: 0, note });
  });
  return { http: entry.http, controls, walks };
}
