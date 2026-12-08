import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
  '@deepseek-ai/dsh-client-ui-file-drag/client',
  '@deepseek-ai/dsh-client-ui-renderer/client',
  '@deepseek-ai/dsh-client-ui-session/client',
  '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client',
  '@deepseek-ai/dsh-client-ui-sidebar-right/client',
] as const;
const moduleIds = new Set<string>(nativeIds);
const sharedDependencies = ['@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-dockkit', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-slots'];
const virtual = '\0starmate-dsh-client:';
const factory = 'factory:require=>{';
const documentPreview = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client';
const frontmatterChunk = 'starmate:dsh-document-frontmatter';

/** DSH's published client plugins are browser factories. Link their literal imports at build time. */
export function dshClientBundle(): Plugin {
  const files = new Map<string, string>();
  return {
    name: 'starmate-dsh-client',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: [...nativeIds], include: sharedDependencies } }),
    async resolveId(id, importer, options) {
      if (id === frontmatterChunk && files.has(id)) return virtual + id;
      if (!moduleIds.has(id)) return;
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return;
      const file = resolved.id.split('?')[0]!;
      if (!readFileSync(file, 'utf8').trimStart().startsWith('window.__ModuleLoader__.load(')) return;
      files.set(id, file);
      if (id === documentPreview) files.set(frontmatterChunk, join(dirname(file), 'client.frontmatter-fields.js'));
      return virtual + id;
    },
    load(id) {
      if (!id.startsWith(virtual)) return;
      const moduleId = id.slice(virtual.length);
      const file = files.get(moduleId);
      if (!file) throw new Error(`Missing DSH client factory for ${moduleId}`);
      this.addWatchFile(file);
      const source = readFileSync(file, 'utf8');
      const start = source.indexOf(factory);
      const end = source.lastIndexOf('}});');
      if (start < 0 || end <= start) throw new Error(`Unsupported DSH client factory for ${moduleId}`);
      const assets: string[] = [];
      const body = source.slice(start + factory.length, end).replace(/\brequire\.asset\([`"']([^`"']+)[`"']\)/g,
        (_expression, reference: string) => {
          const filename = decodeURIComponent(basename(reference));
          if (basename(filename) !== filename || !reference.startsWith('plugins/')) {
            throw new Error(`Unsupported DSH client asset in ${moduleId}`);
          }
          const index = assets.push(join(dirname(file), 'assets', filename)) - 1;
          return `asset${index}`;
        }).replace(/\brequire\.async\([`"']([^`"']+)[`"']\)/g, (_expression, name: string) => {
          if (moduleId === documentPreview && name === './client.frontmatter-fields.js') return `import(${JSON.stringify(frontmatterChunk)})`;
          return `Promise.reject(new Error(${JSON.stringify(`Unsupported DSH client chunk in ${moduleId}: ${name}`)}))`;
        });
      const dependencies = [...new Set([...body.matchAll(/\brequire\(["'`]([^"'`]+)["'`]\)/g)].map(match => match[1]!))];
      const names = [...new Set([...body.matchAll(/\bexports\.([\w$]+)=/g)].map(match => match[1]!))];
      const commonJsDefault = names.length === 0 && /\bmodule\.exports\s*=/.test(body);
      if (names.length === 0 && !commonJsDefault) throw new Error(`No DSH client exports found for ${moduleId}`);
      return [
        ...assets.map((asset, index) => `import asset${index} from ${JSON.stringify(asset + '?url')};`),
        ...dependencies.map((dep, index) => `import * as dependency${index} from ${JSON.stringify(dep)};`),
        `const dependencies = {${dependencies.map((dep, index) => JSON.stringify(dep) + ': dependency' + index).join(',')}};`,
        'const moduleExports = ((require) => {' + body + '})((id) => {',
        '  if (!Object.hasOwn(dependencies, id)) throw new Error("Unsupported DSH client import " + id);',
        '  return dependencies[id];',
        '});',
        ...names.filter(name => name !== 'default').map(name => `export const ${name} = moduleExports.${name};`),
        ...(commonJsDefault ? ['export default moduleExports;'] : names.includes('default') ? ['export default moduleExports.default;'] : []),
      ].join('\n');
    },
  };
}
