// Trusted verifier. Never import from the candidate or follow its links.
// The only destination is the other container in this disposable, offline pod.
import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const origin = 'http://127.0.0.1:5173';
const endpoint = /^\/(?:[A-Za-z0-9_-]+\/){0,7}[A-Za-z0-9_-]+\/?$/;
const skip = /secret|key|admin|token|password|credential|authorization|auth|callback|login|logout|internal|identity|payment|access|billing|privilege|cookie|upload|download|files?|export|jobs?|events?|logs?|stream|health|metrics|ready|debug|deleteall|jwks|proxy|config|settings|envpreset|docs|schema|openapi/i;
const field = name => /^[A-Za-z][A-Za-z0-9_]{0,45}$/.test(name) && !skip.test(name);
const props = (spec, verb) => {
  const raw = verb?.requestBody?.content?.['application/json']?.schema ?? {};
  const ref = raw.$ref?.match(/^#\/components\/schemas\/([\w.-]{1,120})$/)?.[1];
  return ref ? spec.components?.schemas?.[ref] : raw;
};

// Only offer the additional read for plain numeric page parameters that
// explicitly allow the narrow probe. Treat unfamiliar constraints as unsupported.
function acceptsPage(schema, value) {
  return schema?.type === 'integer' &&
    Object.keys(schema).every(k => ['type', 'title', 'description', 'default', 'minimum', 'maximum', 'examples', 'example'].includes(k)) &&
    (schema.minimum ?? 1) <= value && (schema.maximum ?? value) >= value;
}

// Recognize keyed CRUD contracts, paged collection actions and simple GETs.
// The bodies, dependencies and assertions are fixed by the observed shape.
export function discoverOperations(spec) {
  if (!spec.openapi?.startsWith('3.') || !spec.paths || typeof spec.paths !== 'object') throw Error('schema');
  const eligible = Object.keys(spec.paths).filter(p => p.length <= 150 && endpoint.test(p) && !skip.test(p) &&
    !(spec.paths[p]?.parameters ?? []).some(v => v.required || v.$ref));
  const known = new Set(eligible);
  const accepts = verb => verb && !(verb.security ?? spec.security)?.length &&
    !(verb.parameters ?? []).some(p => p.required || p.$ref);
  const resources = [], pages = [], reads = [];
  const parents = new Set();
  for (const path of eligible) {
    const parts = path.match(/^(.*\/)Create([A-Z]\w{0,39})$/);
    if (!parts) continue;
    const [, base, resource] = parts;
    const paths = [path, base + 'Get' + resource, base + 'List' + resource + 's', base + 'Delete' + resource];
    if (!paths.every(p => known.has(p) && accepts(spec.paths[p].post))) continue;
    const [create, get, list, del] = paths.map(p => props(spec, spec.paths[p].post));
    const id = resource + 'Id';
    const parentId = create?.required?.[0];
    if (create?.required?.length !== 1 || !/^[A-Z]\w{0,39}Id$/.test(parentId) || !field(parentId) || parentId === id ||
        ![create, get, del].every(s => s?.properties?.[id]) || !list?.properties?.[parentId] ||
        !list.properties.Page || !list.properties.PageSize ||
        [get, del].some(s => s.required?.some(k => k !== id)) || list.required?.some(k => k !== parentId)) continue;
    const parent = parentId.slice(0, -2);
    parents.add(base + 'List' + parent + 's');
    const crossPage = [1, 2].every(v => acceptsPage(list.properties.Page, v)) &&
      [1, 20, 100].every(v => acceptsPage(list.properties.PageSize, v));
    for (const [i, kind] of ['create', 'get', 'list', 'delete'].entries())
      resources.push({ kind, path: paths[i], method: 'POST', resource, parent,
        ...(kind === 'list' && crossPage ? { crossPage: true } : {}) });
    if (resources.length >= 12) break;
  }
  for (const path of eligible) {
    const { get, post } = spec.paths[path];
    if (accepts(get) && !/\/(?:create|update|set|remove|delete|enable|disable|execute|send|restart|shutdown|purge|reset|run|invoke|sync|trigger|start|stop)/i.test(path) &&
        !get.requestBody && !get.parameters?.some(p => p.in === 'path') &&
        get.responses?.['200']?.content?.['application/json']) reads.push({ method: 'GET', path, kind: 'read' });
    if (!accepts(post) || !/\/List[A-Z]\w{0,40}$/.test(path)) continue;
    const body = props(spec, post);
    if (!body || body.required?.length) continue;
    if (parents.has(path) && body.properties?.Page && body.properties.PageSize)
      pages.push({ method: 'POST', path, kind: 'page' });
    else if (/(?:Presets|Types|Categories|Formats|Catalogs)$/.test(path) && !Object.keys(body.properties ?? {}).length)
      reads.push({ method: 'POST', path, kind: 'read' });
  }
  return [...resources, ...pages, ...reads.slice(0, 8)];
}

// Count unique declared paths, not verbs. For unsupported or protected
// operations expose totals only, never URLs, field values or parameter names.
export function coverage(spec, operations) {
  const selected = new Set(operations.map(op => op.path));
  const result = { selected: selected.size, restricted: 0, inputs: 0, other: 0 };
  for (const [path, row] of Object.entries(spec.paths)) {
    if (selected.has(path)) continue;
    const verbs = [row?.get, row?.post].filter(Boolean);
    if (skip.test(path) || verbs.some(v => (v.security ?? spec.security)?.length)) result.restricted++;
    else if (path.includes('{') || row?.parameters?.some(p => p.required) ||
        verbs.some(v => v.parameters?.some(p => p.required) || props(spec, v)?.required?.length)) result.inputs++;
    else result.other++;
  }
  return result;
}

const number = n => Number.isSafeInteger(n) ? n : undefined;
async function request(op, headers, body) {
  const { method, path } = op;
  if (path !== '/openapi.json' && !endpoint.test(path)) throw Error('scope');
  const start = Date.now();
  const response = await fetch(origin + path, { method, redirect: 'error', signal: AbortSignal.timeout(7500),
    headers, ...(body && { body: JSON.stringify(body) }) });
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length;
    if (bytes > 4194304) throw Error('size');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const digest = 'sha256:' + createHash('sha256').update(raw).digest('hex');
  const json = JSON.parse(raw.toString());
  const data = json?.Data ?? json;
  const fields = Object.keys(data ?? {}).filter(field).slice(0, 16);
  return { json, data, receipt: { method, path, status: response.status, elapsedMs: Date.now() - start,
    bytes, digest, fields, code: json?.Code === undefined ? undefined : number(json.Code) ?? 'other' } };
}

function pageFacts(data, key, { Page: page, PageSize: pageSize }) {
  return { requested: { page, pageSize }, page: number(data?.Page), pageSize: number(data?.PageSize),
    count: Array.isArray(data?.[key]) ? data[key].length : undefined, total: number(data?.Total) };
}

const matches = (a, b) => ['method', 'path', 'kind', 'resource', 'parent', 'crossPage'].every(k => a[k] === b[k]);
export function resolveCalls(path, controls, available) {
  const ops = path.actions.map(([key, action, value]) => {
    const c = controls.find(item => item.key === key && !item.blocked && item.role === 'operation');
    if (!c?.api || action !== 'request' || value !== '') throw Error('scope');
    const op = available.find(o => matches(c.api, o));
    if (!op) throw Error('changed');
    return op;
  });
  const kinds = ops.map(o => o.kind).join(',');
  if (!['read', 'page', 'create,get', 'create,list', 'create,delete,get'].includes(kinds)) throw Error('scope');
  const first = ops[0];
  if (ops.some(op => op.resource !== first.resource || op.parent !== first.parent ||
    op.path.slice(0, op.path.lastIndexOf('/')) !== first.path.slice(0, first.path.lastIndexOf('/')))) throw Error('scope');
  return ops;
}

async function exercise(spec, path, controls, operations) {
  const calls = resolveCalls(path, controls, operations);
  const id = 'sample-' + randomUUID().replaceAll('-', '').slice(0, 20);
  const traces = [];
  for (const op of calls) {
    const { method, kind, resource, parent } = op;
    const reference = resource + 'Id';
    const parentId = parent + 'Id';
    const headers = { accept: 'application/json' };
    const params = spec.paths[op.path][method.toLowerCase()].parameters ?? [];
    for (const param of params) {
      if (param.in === 'header' && /^X-(?:[A-Za-z0-9]+-)?Account-Id$/i.test(param.name)) headers[param.name] = '100000000000000000';
    }
    let input;
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      input = {};
      if (kind === 'create' || kind === 'list') input[parentId] = 'fixture-1';
      if (['create', 'get', 'delete'].includes(kind)) input[reference] = id;
      if (kind === 'page' || kind === 'list') Object.assign(input, { Page: 1, PageSize: path.variant ? 20 : 100 });
    }
    const { data, receipt } = await request(op, headers, input);
    if (kind === 'get' || kind === 'create') receipt.sameId = data?.[resource]?.[reference] === id;
    if (kind === 'list' || kind === 'page') {
      const key = kind === 'list' ? resource + 's' : op.path.split('/').at(-1).slice(4);
      Object.assign(receipt, pageFacts(data, key, input));
      if (kind === 'list') receipt.sameId = Array.isArray(data?.[key]) && data[key].some(r => r?.[reference] === id);
    }
    if (kind === 'read' && (method === 'POST' || Array.isArray(data))) {
      const collection = Array.isArray(data) ? data : Object.values(data ?? {}).find(Array.isArray);
      if (collection) receipt.count = collection.length;
    }
    if (kind === 'delete') receipt.deleted = data?.Deleted === true;
    if (typeof data?.RuntimeSync === 'string') receipt.sync =
      /^(pending|skipped|synced|absent)\b/.exec(data.RuntimeSync.replaceAll('_', ' '))?.[1] ?? 'other';
    traces.push({ at: new Date().toISOString(), http: receipt });
    // No new writes. The original walk and its variant have each just made
    // a distinct record in this disposable database. Use the existing list
    // as the reference and never return raw identifiers to the controller.
    if (path.variant && op.crossPage && kind === 'list' && receipt.status >= 200 && receipt.status < 300 && receipt.code === 0) {
      const query = { ...input, Page: 2, PageSize: 1 };
      const second = await request(op, headers, query);
      const key = resource + 's';
      const records = data?.[key];
      const expected = Array.isArray(records) && records[1]?.[reference];
      const matchesSecond = typeof expected === 'string' && expected.length > 0 && expected !== records[0]?.[reference] &&
        Array.isArray(second.data?.[key]) && second.data[key][0]?.[reference] === expected;
      traces.push({ at: new Date().toISOString(),
        http: { ...second.receipt, ...pageFacts(second.data, key, query), matchesSecond } });
    }
    if (kind === 'create' && (!receipt.sameId || receipt.status !== 200 || receipt.code !== 0)) break;
  }
  return traces;
}

async function main() {
  const plan = JSON.parse(inflateRawSync(Buffer.from(process.argv[2], 'base64url'), { maxOutputLength: 65536 }));
  if (plan.preview !== 'asgi') throw Error('scope');
  let schema;
  for (let i = 0; i < 88; i++) {
    try { schema = await request({ path: '/openapi.json', method: 'GET' }); break; }
    catch (e) {
      if (e.cause?.code !== 'ECONNREFUSED') throw Error('schema', { cause: e });
      await delay(500);
    }
  }
  if (!schema || schema.receipt.status !== 200) throw Error('schema');
  const operations = discoverOperations(schema.json);
  schema.receipt.operations = Object.keys(schema.json.paths).length;
  schema.receipt.coverage = coverage(schema.json, operations);
  const entry = { at: new Date().toISOString(), http: schema.receipt };
  const traces = [];
  for (const path of plan.paths) traces.push(await exercise(schema.json, path, plan.controls, operations));
  process.stdout.write(JSON.stringify({ entry, operations, traces }));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main().catch(error => process.stdout.write(JSON.stringify({ error: ['changed', 'schema', 'scope'].includes(error.message) ? error.message : 'request' })));
