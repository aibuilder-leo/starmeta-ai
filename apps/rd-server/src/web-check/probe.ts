import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { rmSync } from 'node:fs';
import { z } from 'zod';
import { WebControl, WebScene, WebPass, type WebMap, type WebRoute, type WebWalk } from '@starmeta-ai/contracts/rd';
import type { PodSandboxProvider } from '../providers/pod-sandbox';
import { apiExpectations, apiResults } from './api';
import { exportBundle } from '../runners/bundle';
import { now, requireWeb, WebBlocked, type WebSource } from './source';

export class MissingRuntime extends WebBlocked {}

type Input = {
  id: string; employeeId: string; sha: string; phase: WebPass['phase']; signal: AbortSignal; repo: WebSource;
  preview: WebMap['preview']; site?: WebMap['site']; entryPath: string; controls: WebControl[]; paths: (WebRoute & { variant: boolean })[];
  persist: (sandboxId?: string) => void; save: (bytes: Buffer) => string;
};
const empty = () => {};
const errorMessages: Record<string, string> = {
  schema: '隔离服务没有提供可读取的 OpenAPI 3 声明，请核对启动依赖和接口入口。',
  changed: '服务的接口或参数已变化，请重新建图。',
  request: '未能在隔离服务完成有界的 JSON 请求，未将其判断为业务缺陷。',
  scope: '接口超出已确认的路径，已停止请求。',
  identity: '缺少有效测试身份，未尝试登录或修复',
  preview: '隔离预览未就绪，请核对离线依赖与项目启动入口',
  write: '首次加载触发了写请求，已拦截并停止',
  startup: '预览的页面或接口仍不可用。已保留现场，未把错误页当成产品入口，请稍后重试',
};

// Verify the wire result against the approved program before using any verdict.
function attestResults(actual: string, expected: string, ok: boolean) {
  const steps = actual.split(' → ');
  const restore = expected === '恢复初始数量';
  if (steps.length === 2 && !restore && steps.every(step => /^\d{1,9} 项$/.test(step))) {
    const before = Number.parseInt(steps[0]!, 10), after = Number.parseInt(steps[1]!, 10);
    return before > 0 && (expected === '无匹配项' ? ok === (after === 0) :
      expected === '减少且非空' && ok === (after > 0 && after < before));
  }
  if (steps.length !== (restore ? 3 : 2) || steps.some(s => !/^\d{1,9}\/\d{1,9}$/.test(s))) return false;
  const counts = steps.map(step => {
    const [shown, total] = step.split('/');
    return { shown: Number(shown), total: Number(total) };
  });
  const { shown: before, total } = counts[0]!;
  const filtered = counts[1]!.shown;
  if (!before || counts.some(c => c.total !== total || c.shown > total)) return false;
  if (expected === '无匹配项') return ok === (filtered === 0);
  const narrowed = filtered > 0 && filtered < before;
  return restore ? ok === (narrowed && counts[2]!.shown === before) : expected === '减少且非空' && ok === narrowed;
}

export function attest(paths: Input['paths'], walks: WebWalk[], apiControls?: WebControl[]) {
  requireWeb(paths.length === walks.length && new Set(walks.map(w => w.id)).size === walks.length,
    '返回的浏览器窗口数量或身份不符');
  walks.forEach((w, i) => {
    const path = paths[i]!;
    // Each approved HTTP request has one assertion, including the extra read
    // in a paging variant. Browser actions and assertions can differ in count.
    const expected = apiControls ? apiExpectations(path, apiControls, path.variant) : path.expect;
    const steps = apiControls ? expected.length : path.actions.length;
    const observations = w.frames.at(-1)?.observations ?? [];
    requireWeb(w.route === path.id && w.variant === path.variant &&
      (w.outcome === 'blocked' || w.frames.length === steps + 1 &&
        observations.length === expected.length && observations.every((o, j) => {
          const [, test, value] = expected[j]!;
          if (test === 'results') return o.check === '结果数' && o.expected === value && attestResults(o.actual, value, o.ok);
          return o.expected === value && (test === 'absent' ? o.ok === (o.actual === '未出现') : o.ok === (o.actual === value));
        })), '回放范围、步骤或实测值与确认的条件不符');
  });
}

export async function probe(provider: PodSandboxProvider, input: Input) {
  const { signal, repo, sha, phase, paths } = input;
  const startedAt = now();
  const used = new Set(paths.flatMap(path => [...path.actions, ...path.expect].map(a => a[0])));
  const groups = new Set(input.controls.filter(c => c.group && used.has(c.key)).map(c => c.group));
  const script = JSON.stringify({ paths: paths.map(({ id, actions, expect, variant }) => ({ id, actions, expect, variant })), preview: input.preview, entry: input.entryPath,
    controls: input.controls.filter(c => used.has(c.key) || groups.has(c.group)) });
  const encoded = deflateRawSync(scriptBuffer(script)).toString('base64url');
  requireWeb(encoded.length <= 6600, '路径过多，请缩小本次走查范围');
  const bundle = exportBundle(repo.path, repo.home, repo.home, sha, sha);
  let sandboxId: string | undefined;
  const stopping = new AbortController();
  let preview: Promise<void> | undefined;
  try {
    const sandbox = await provider.acquire({ taskId: input.id, employeeId: input.employeeId, purpose: 'verify', epoch: 1, egress: [],
      signal, onProvision: handle => { sandboxId = handle.sandboxId; input.persist(sandboxId); },
      limits: { cpus: 1, memoryMb: 2048, wallMs: 540000 } });
    const id = sandbox.sandboxId;
    signal.throwIfAborted();
    await provider.importBundle(id, bundle.path, bundle.digest, sha, sha);
    signal.throwIfAborted();
    if (input.preview === 'asgi' || input.preview === 'dsh') {
      const preflight = await provider.exec(id, {
        cwd: '.', readOnly: false, timeoutMs: 15000, signal,
        argv: ['/usr/local/bin/node', '/opt/starmate/runtime.mjs', 'check', input.preview],
      }, empty);
      signal.throwIfAborted();
      if (!preflight.simulated && preflight.status === 'exited' && preflight.exitCode === 78)
        throw new MissingRuntime('当前提交没有匹配的离线依赖包，请核对锁文件并更新走查镜像。');
      requireWeb(!preflight.simulated && preflight.status === 'exited' && preflight.exitCode === 0, '无法确认走查镜像的离线依赖。');
    }
    let exited = false;
    preview = provider.exec(id, {
      cwd: '.', readOnly: false, timeoutMs: 360000, signal: AbortSignal.any([signal, stopping.signal]),
      argv: ['/usr/local/bin/node', '/opt/starmate/preview.mjs', input.preview, ...(input.site ? [input.site.entry] : [])],
    }, empty).then(empty, empty).finally(() => { exited = true; });
    let stdout = '';
    const browser = await provider.exec(id, {
      cwd: '.', readOnly: true, timeoutMs: 320000, signal,
      argv: ['/usr/bin/env', '-i', 'HOME=/tmp', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LANG=C.UTF-8',
        'PLAYWRIGHT_BROWSERS_PATH=/ms-playwright', '/usr/local/bin/node', input.preview === 'asgi' ? '/opt/starmate/api.mjs' : '/opt/starmate/browser.mjs', encoded],
    }, part => { if (part.stream === 'stdout' && stdout.length <= 32_000_000) stdout += part.text; });
    signal.throwIfAborted();
    requireWeb(!exited && !browser.simulated && browser.status === 'exited' && browser.exitCode === 0 &&
      stdout.length <= 32_000_000, input.preview === 'asgi' || input.preview === 'dsh' ?
      '隔离运行未完成。请核对离线依赖与锁文件、构建结果和服务启动情况。' : '预览进程退出、沙箱超时或浏览器未正常结束');
    const output = JSON.parse(stdout);
    if (output.error && !(phase === 'discover' && output.error === 'startup' && output.entry)) throw new WebBlocked(errorMessages[output.error] ?? '隔离浏览器未完成操作，未判定产品缺陷');
    if (input.preview === 'asgi') {
      const { controls, http, walks } = apiResults(output, input.controls, paths);
      const pass = WebPass.parse({ phase, id: randomUUID(), startedAt, endedAt: now(), sandbox: sandbox.remoteRef,
        sha, snapshot: bundle.digest, entry: http.digest, http, walks, browser: 'HTTP · OpenAPI 3' });
      attest(paths, pass.walks, input.controls);
      return { pass, controls, scenes: [], labels: '', blocked: undefined };
    }
    const save = (image: string) => {
      const bytes = Buffer.from(image, 'base64');
      requireWeb(bytes.length > 512 && bytes.length <= 460800 && bytes[0] === 255 && bytes[1] === 216 &&
        bytes.at(-2) === 255 && bytes.at(-1) === 217, '截图缺失或格式不符');
      return input.save(bytes);
    };
    for (const walk of output.walks) for (const frame of walk.frames) frame.image = save(frame.image);
    const controls = z.array(WebControl).max(160).parse(output.controls);
    const scenes = z.array(WebScene).max(10).parse((output.scenes ?? []).map((s: WebScene) =>
      ({ ...s, frame: { ...s.frame, image: save(s.frame.image!) },
        next: s.next?.map(n => ({ ...n, frame: { ...n.frame, image: save(n.frame.image!) } })) })));
    requireWeb(controls.every(c => !c.api), '页面不得声明接口操作。');
    const observed = new Set(scenes.map(s => s.via));
    const roots = new Set(controls.filter(c => !c.blocked && !c.readOnly && !c.after &&
      ['button', 'tab', 'link'].includes(c.role)).map(c => c.key));
    const aliases = scenes.flatMap(s => s.aliases ?? []);
    requireWeb((!scenes.length || phase === 'discover') && observed.size === scenes.length &&
      new Set(controls.map(c => c.key)).size === controls.length &&
      aliases.every(key => roots.has(key) && !observed.has(key)) && new Set(aliases).size === aliases.length &&
      scenes.every(s => roots.has(s.via) && (s.next ?? []).every(n => controls.some(c =>
        c.key === n.key && !c.blocked && !c.readOnly && c.after === s.via && ['tab', 'combobox'].includes(c.role)))) &&
      controls.every(c => !c.after || observed.has(c.after)), '观察到的页面与导航入口不一致');
    const pass = WebPass.parse({ phase, id: randomUUID(), startedAt, endedAt: now(), sandbox: sandbox.remoteRef,
      sha, startupRetries: output.startupRetries, snapshot: bundle.digest, entry: save(output.entry.image), walks: output.walks, browser: output.browser });
    attest(paths, pass.walks);
    return { pass, blocked: output.error ? errorMessages.startup : undefined, controls, scenes, labels: z.string().max(1200).parse(output.labels) };
  } finally {
    stopping.abort();
    rmSync(bundle.path, { force: true });
    await preview;
    if (sandboxId) {
      const done = await provider.release(sandboxId, input.id).catch(() => ({ confirmed: false }));
      requireWeb(done.confirmed, '隔离环境回收未确认，暂停后续执行');
      input.persist();
    }
  }
}

function scriptBuffer(source: string) {
  const data = Buffer.from(source);
  requireWeb(data.length <= 65536, '路径材料过大');
  return data;
}
