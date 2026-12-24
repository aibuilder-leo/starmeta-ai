import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';

const nativeIds = [
  '@deepseek-ai/dsh-api-gateway/client',
  '@deepseek-ai/dsh-api-session-controller/client',
  '@deepseek-ai/dsh-client-locale/client',
  '@deepseek-ai/dsh-client-resources/client',
  '@deepseek-ai/dsh-client-shortcuts/client',
  '@deepseek-ai/dsh-client-ui-chat/client',
  '@deepseek-ai/dsh-client-ui-context-menu/client',
  '@deepseek-ai/dsh-client-ui-conversation/client',
  '@deepseek-ai/dsh-client-ui-dockkit/client',
  '@deepseek-ai/dsh-client-ui-file-drag/client',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-renderer/client',
  '@deepseek-ai/dsh-client-ui-responsive/client',
  '@deepseek-ai/dsh-client-ui-session/client',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client',
  '@deepseek-ai/dsh-client-ui-sidebar-right/client',
] as const;
const moduleIds = new Set<string>(nativeIds);
const virtual = '\0starmate-dsh-client:';
const registration = 'window.__ModuleLoader__.load(';
const documentPreview = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client';
const previewChunks = new Set(['./client.frontmatter-fields.js', './client.source-preview.js']);

/** Link the published DSH client factories without installing a global desktop module loader. */
export function dshClientBundle(): Plugin {
  const modules = new Map<string, { file: string; owner: string; definition?: string }>();
  return {
    name: 'starmate-dsh-client',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: [...nativeIds], include: ['@deepseek-ai/dsh-client-store'] } }),
    async resolveId(id, importer, options) {
      if (modules.has(id)) return virtual + id;
      if (!moduleIds.has(id)) return;
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return;
      const file = resolved.id.split('?')[0]!;
      if (!readFileSync(file, 'utf8').trimStart().startsWith(registration)) return;
      modules.set(id, { file, owner: id });
      return virtual + id;
    },
    load(id) {
      if (!id.startsWith(virtual)) return;
      const moduleId = id.slice(virtual.length);
      const info = modules.get(moduleId);
      if (!info) throw new Error(`Missing DSH client factory for ${moduleId}`);
      const { file, owner } = info;
      this.addWatchFile(file);

      // DSH 0.3 can preload several named chunks before the main registration in client.js.
      // All chunks belong to the same package, including the ones imported by another lazy chunk.
      const chunkId = (name: string) => `starmate:chunk:${owner}/${name}`;
      const chunk = (ref: string) => {
        if (!/^\.\/client\.[\w-]+\.js$/.test(ref)) throw new Error(`Unsupported DSH client chunk: ${ref}`);
        const key = chunkId(ref.slice(2));
        if (!modules.has(key)) modules.set(key, { owner, file: join(dirname(file), ref) });
        return key;
      };
      let source = info.definition;
      if (!source) {
        const entries = readFileSync(file, 'utf8').split(registration).slice(1).map(entry => entry.slice(0, entry.lastIndexOf(');')));
        source = entries.pop();
        for (const definition of entries) {
          const name = definition.match(/,chunk:[\x60"'](client\.[\w-]+\.js)[\x60"']/)?.[1];
          if (!name) throw new Error(`Missing DSH chunk name in ${moduleId}`);
          modules.set(chunkId(name), { file, owner, definition });
        }
      }
      if (!source?.includes('factory:require=>')) throw new Error(`Unsupported DSH client factory for ${moduleId}`);

      const assets: string[] = [];
      const definition = source.replace(/\b(?:require|context)\.asset\([\x60"']([^\x60"']+)[\x60"']\)/g,
        (_expression, reference: string) => {
          const prefix = `plugins/${owner.slice(0, -'/client'.length)}/assets/`;
          const path = decodeURIComponent(reference.slice(prefix.length));
          if (!reference.startsWith(prefix) || path.split('/').some(part => !/^[\w@.-]+$/.test(part) || part === '..')) {
            throw new Error(`Unsupported DSH client asset in ${moduleId}`);
          }
          return `asset${assets.push(join(dirname(file), 'assets', path)) - 1}`;
        });
      const dependencies = [...new Set([...definition.matchAll(/\brequire\([\x60"']([^\x60"']+)[\x60"']\)/g)].map(match => match[1]!))];
      const lazy = [...new Set([...definition.matchAll(/\brequire\.async\([\x60"']([^\x60"']+)[\x60"']/g)].map(match => match[1]!))]
        // The embedded file provider only offers Markdown and source files, never binary Office or PDF documents.
        .filter(ref => owner !== documentPreview || previewChunks.has(ref));
      const names = moduleId === owner ? [...new Set([...definition.matchAll(/\bexports\.([\w$]+)=/g)].map(match => match[1]!))] : [];
      const commonJsDefault = names.length === 0 && /\bmodule\.exports\s*=/.test(definition);
      if (moduleId === owner && !names.length && !commonJsDefault) throw new Error(`No DSH client exports found for ${moduleId}`);
      return [
        ...assets.map((asset, i) => `import asset${i} from ${JSON.stringify(asset + '?url')};`),
        ...dependencies.map((dep, i) => dep.startsWith('./')
          ? `import dependency${i} from ${JSON.stringify(chunk(dep))};`
          : `import * as dependency${i} from ${JSON.stringify(dep)};`),
        `const dependencies = {${dependencies.map((dep, i) => JSON.stringify(dep) + ': dependency' + i).join(',')}};`,
        `const lazy = {${lazy.map(ref => JSON.stringify(ref) + ': () => import(' + JSON.stringify(chunk(ref)) + ').then(m => m.default)').join(',')}};`,
        'function resolve(id) {',
        '  if (!Object.hasOwn(dependencies, id)) throw new Error("Unsupported DSH client import " + id);',
        '  return dependencies[id];',
        '}',
        'resolve.async = async id => {',
        '  if (!Object.hasOwn(lazy, id)) throw new Error("Unsupported DSH client chunk " + id);',
        '  return lazy[id]();',
        '};',
        `const plugin = ${definition};`,
        'const moduleExports = plugin.factory(resolve);',
        'if (plugin.meta && typeof document !== "undefined") {',
        '  const style = document.createElement("style");',
        '  style.textContent = Object.values(plugin.meta().stylesheets ?? {}).map(sheet => sheet.text({})).join("\\n");',
        '  document.head.append(style);',
        '  if (import.meta.hot) import.meta.hot.dispose(() => style.remove());',
        '}',
        ...names.filter(name => name !== 'default').map(name => `export const ${name} = moduleExports.${name};`),
        ...(moduleId !== owner || commonJsDefault ? ['export default moduleExports;'] : names.includes('default') ? ['export default moduleExports.default;'] : []),
      ].join('\n');
    },
  };
}
