import { posix } from 'node:path';
import { z } from 'zod';
import { ancillaryIndex, ProductOutline, WebIndex, type ProductFact } from '@starmeta-ai/contracts/rd';
import type { Ask } from './model';
import { readable, requireWeb, type WebSource } from './source';

const js = /\.[cm]?[jt]sx?$/;
const page = /(?:^|\/)(?:pages|screens|views|windows)\/.*\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const tests = /(?:^|\/)(?:tests?|__tests__|spec|e2e|smoke)\/|\.(?:test|spec)\./;
const ignored = /(?:^|\/)(?:vendor|node_modules|build|dist|coverage|migrations|fixtures|generated|third-party|scripts|ci|deploy)\//;
const plain = (s: string) => s.length <= 120 && readable(s) && !/[\r\n<>@]|https?:|password|token|secret|api.?key|密钥|验证码/i.test(s);
const lineAt = (s: string, i: number) => s.slice(0, i).split('\n').length;
type Index = { kind: ProductOutline['kind']; excluded: string[]; facts: ProductFact[] };

function desktopPages(files: Map<string, string>) {
  const facts: ProductFact[] = [];
  for (const [file, text] of files) {
    const exports = [...text.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const)\s+([a-zA-Z]\w*)/gm)];
    const entry = exports.find(m => /^(?:create|[A-Z])/.test(m[1]!)) ?? exports[0];
    if (entry && plain(entry[1]!)) facts.push({ file, line: lineAt(text, entry.index + entry[0].indexOf('export')), title: entry[1]! });
    else if (/\.(?:vue|svelte)$/.test(file) && /<(?:template|main|section|form)\b/.test(text))
      facts.push({ file, line: lineAt(text, text.search(/<(?:template|main|section|form)\b/)), title: posix.basename(file).slice(0, 120) });
  }
  return facts;
}

// Record only the declared verb and local route. A router prefix, auth and runtime result cannot be inferred.
function endpoints(files: Map<string, string>) {
  const facts: ProductFact[] = [];
  for (const [file, text] of files) {
    const route = file.endsWith('.py') ?
      /^[ \t]*@[\w.]+\.(get|post|put|patch|delete)\(\s*["'](\/[\w.:{}/-]*)["']/gim :
      /^[ \t]*(?:app|router|server|fastify)\.(get|post|put|patch|delete)\(\s*["'](\/[\w.:{}/-]*)["']/gim;
    for (const m of text.matchAll(route)) {
      const title = m[1]!.toUpperCase() + ' ' + m[2];
      if (plain(title)) facts.push({ title, file, line: lineAt(text, m.index) });
      if (facts.length === 500) return facts;
    }
  }
  return facts;
}

function testLinks(target: Index, files: Map<string, string>) {
  for (const [file, text] of files) {
    if (target.kind === 'desktop') {
      const imports = new Set([...text.matchAll(/\b(?:from\s+|require\(\s*)['"](\.[\w./-]+)['"]/g)]
        .map(m => posix.join(posix.dirname(file), m[1]!).replace(js, '')));
      const title = [...text.matchAll(/^\s*(?:it|test)\(\s*['"]([^'"\n]{4,120})['"]/gm)].find(m => plain(m[1]!));
      if (!title) continue;
      for (const fact of target.facts) if (!fact.test && imports.has(fact.file.replace(js, '')) && text.includes(fact.title))
        fact.test = { file, line: lineAt(text, title.index + title[0].indexOf(title[1]!)), title: title[1]! };
    } else {
      for (const fact of target.facts) {
        if (fact.test) continue;
        const path = fact.title.split(' ')[1]!;
        if (path.length <= 1) continue;
        const literals = [path, path.slice(1)].flatMap(p => ['"', "'"].map(q => q + p + q));
        const i = literals.map(s => text.indexOf(s)).find(i => i >= 0);
        if (i === undefined) continue;
        const name = [...text.slice(0, i).matchAll(/^\s*(?:async\s+)?def\s+(test_\w+)\(/gm)].at(-1)?.[1];
        fact.test = { file, line: lineAt(text, i), title: name && plain(name) ? name : path };
      }
    }
  }
}

export function productIndex(repo: WebSource): Index | undefined {
  const all = repo.files;
  const excluded = all.filter(f => ancillaryIndex(f) && WebIndex.safeParse(f).success).slice(0, 8);
  const pkg = all.includes('package.json') ? JSON.parse(repo.read(repo.base, 'package.json') || '{}') : {};
  const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies });
  const desktop = deps.some(p => /^(?:electron|@electron\/asar|electron-builder|@tauri-apps\/api)$/.test(p)) ||
    all.some(f => /(?:^|\/)(?:electron\/main\.[cm]?[jt]s|src-tauri\/tauri\.conf\.json)$/.test(f));
  const dev = pkg?.scripts?.dev;
  const docs = typeof dev === 'string' && /(?:vitepress|docusaurus|storybook|\bcd\s+(?:docs|landing|examples?)(?:[-/]|\s|$))/i.test(dev);
  requireWeb(desktop || !docs, '默认开发命令仅用于文档或示例。请核对实际应用入口。');
  const web = all.includes('index.html') || typeof dev === 'string' && /\b(?:vite|next|nuxt|astro|react-scripts|angular|webpack|parcel|remix)\b/i.test(dev);
  if (!desktop && web) return;
  const files = all.filter(f => !ignored.test(f) && !ancillaryIndex(f) && plain(f));
  const candidates = files.filter(f => !tests.test(f));
  const kind = desktop ? 'desktop' : 'service';
  const possible = desktop ? candidates.filter(f => page.test(f)) :
    candidates.filter(f => (f.endsWith('.py') || js.test(f)) && /(?:^|\/)(?:api|routers?|controllers?|routes?|actions?|endpoints?|server|main|app|index)(?:[/.]|$)|(?:_actions|_routes|_api)\.py$/.test(f));
  if (!desktop && !possible.length) return;
  const facts = desktop ? desktopPages(repo.readBatch(possible)) : endpoints(repo.readBatch(possible));
  if (desktop) requireWeb(facts.length, '发现桌面客户端，未能定位页面源码。已排除宣传站和示例，需在独立桌面环境验收。');
  if (!facts.length) return;
  const target: Index = { kind, excluded, facts };
  const testFiles = files.filter(f => tests.test(f) && (js.test(f) || f.endsWith('.py')));
  const priority = (f: string) => /lifecycle|[.-]ui[.-]/.test(f) ? 2 : /smoke|e2e|integration/.test(f) ? 1 : 0;
  testLinks(target, repo.readBatch(testFiles.sort((a, b) => priority(b) - priority(a))));
  return target;
}

export async function outlineProduct(index: Index, ask: Ask): Promise<ProductOutline> {
  const { kind, excluded } = index;
  const facts = [...index.facts].sort((a, b) => Number(!!b.test) - Number(!!a.test)).slice(0, 100);
  const ids = z.array(z.int().min(1).max(facts.length)).min(1).max(6).refine(xs => new Set(xs).size === xs.length);
  const schema = z.object({ summary: z.string().trim().min(1).max(400).refine(readable), paths: z.array(z.object({
    title: z.string().trim().min(1).max(80).refine(plain), goal: z.string().trim().min(1).max(120).refine(plain), steps: ids,
  })).min(1).max(12) });
  const answer = await ask('map', '根据按编号给出的真实源码入口和相关测试，按用户目的规划可复核的中文路径。仅生成待验证的计划，未运行客户端或请求服务。不得声称已执行或已通过，不得推测生产地址或编造接口。优先选取有测试关联的代表性业务动作，尽量覆盖不同功能。服务端按同一资源的生命周期排列，客户端按页面先后关系排列。不足以串联时可单列一个入口。禁止宣传页。返回 {summary,paths:[{title,goal,steps:[编号]}]}，最多 12 条不重复的路径，每条 1 到 6 个不同的编号，编号从 1 开始。title 只写用户动作，goal 是待核实的预期。', {
    kind, entries: facts.map(({ file, title, test }, i) => ({ id: i + 1, file, title, test: test?.title })),
  }, schema);
  const seen = new Set<string>();
  const paths = answer.paths.flatMap(({ title, goal, steps }) => {
    const key = steps.join(',');
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ title, goal, steps: steps.map(id => facts[id - 1]!) }];
  });
  return ProductOutline.parse({ kind, excluded, paths });
}
