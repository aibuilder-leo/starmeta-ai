import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client';
import type {} from '@deepseek-ai/dsh-api-workspace-files/client';
import type {} from '@deepseek-ai/dsh-api-workspace-files/remote';
import type { WorkspaceByteReadOptions, WorkspaceFileRange, WorkspaceFileStat, WorkspaceLocation } from '@deepseek-ai/dsh-api-workspace-files/types';
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path';
import type { ChatTurn } from '@starmeta-ai/contracts/rd/browser';
import { fromMarkdown } from 'mdast-util-from-markdown';

const codeExtensions = new Map([
  ['html', 'html'], ['htm', 'html'], ['css', 'css'], ['js', 'js'], ['javascript', 'js'], ['jsx', 'jsx'],
  ['ts', 'ts'], ['typescript', 'ts'], ['tsx', 'tsx'], ['json', 'json'], ['py', 'py'], ['python', 'py'],
  ['sh', 'sh'], ['bash', 'sh'], ['sql', 'sql'], ['yaml', 'yaml'], ['yml', 'yaml'], ['xml', 'xml'],
]);

export interface DshPreviewDocument {
  path: string;
  version: string;
  text: string;
}

interface PreviewFile {
  readonly address: string;
  readonly text: string;
  readonly stat: WorkspaceFileStat;
}

function documents(reply: string, turnNumber: number): Array<{ name: string; text: string }> {
  const replyFile = { name: `回复-${turnNumber}.md`, text: reply };
  const code = fromMarkdown(reply).children.flatMap(node => {
    if (node.type !== 'code' || !node.lang || !node.value.trim()) return [];
    const extension = codeExtensions.get(node.lang.toLowerCase());
    return extension ? [{ extension, text: node.value }] : [];
  });
  const preferred = code.find(block => block.extension === 'html') ?? code[0];
  return preferred ? [replyFile, { name: `产物-${turnNumber}.${preferred.extension}`, text: preferred.text }] : [replyFile];
}

function notFound(path: string) {
  const error = Object.assign(new Error('该文件不在当前对话的预览范围内'), {
    code: 'workspace-file/not-found' as const, details: { path }, isDSHRemoteError: true as const,
  });
  return { ok: false, error } as const;
}

/** DSH reads virtual files made from the active chat's authorized responses. */
export function createPreviewFiles(sessionId: SessionId) {
  let markReady = () => {};
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  const filesByPath = new Map<string, PreviewFile>();
  const filesByAddress = new Map<string, PreviewFile>();
  const indexed = new Map<string, readonly PreviewFile[]>();
  let latest: readonly PreviewFile[] = [];

  function register({ path, version, text }: DshPreviewDocument): PreviewFile {
    const file = {
      address: fileAddressFor(sessionId, undefined, path), text,
      stat: { absolutePath: '/' + path, version, bytes: new TextEncoder().encode(text).length },
    };
    filesByPath.set(path, file);
    filesByAddress.set(file.address, file);
    return file;
  }

  function find(id: SessionId, location: WorkspaceLocation) {
    return id === sessionId && location.hostId === undefined ? filesByPath.get(location.path) : undefined;
  }

  const provider: ResourceProvider<'file'> = {
    protocol: 'file',
    async *open(address, { signal }) {
      await ready;
      if (signal.aborted) return;
      const file = filesByAddress.get(address);
      yield file ? { ok: true, value: file.stat } : notFound(address);
    },
  };

  return {
    provider,
    selectDocument(document: DshPreviewDocument) {
      const file = register(document);
      latest = [file];
      return file.address;
    },
    update(turns: readonly ChatTurn[]) {
      const fileGroups = turns.flatMap((turn, index) => {
        if (turn.state === 'running' || !turn.reply.trim()) return [];
        const existing = indexed.get(turn.id);
        if (existing) return [existing];
        const files = documents(turn.reply, index + 1).map(({ name, text }) =>
          register({ path: name, version: turn.id, text }));
        indexed.set(turn.id, files);
        return [files];
      });
      latest = fileGroups.at(-1) ?? [];
    },
    latest: () => latest,
    ready: markReady,
    workspaceFiles: {
      async stat(id: SessionId, location: WorkspaceLocation) {
        await ready;
        const file = find(id, location);
        return file ? { ok: true, value: file.stat } as const : notFound(location.path);
      },
      async read(id: SessionId, location: WorkspaceLocation, range: WorkspaceFileRange = {}, signal?: AbortSignal) {
        await ready;
        const file = find(id, location);
        if (!file || signal?.aborted) return notFound(location.path);
        const text = file.text.split('\n');
        if (text.at(-1) === '') text.pop();
        const offset = range.offset ?? 1;
        const page = text.slice(offset - 1, offset - 1 + (range.limit ?? 500));
        return { ok: true, value: { ...file.stat, offset, lines: page.length, eof: offset - 1 + page.length >= text.length, text: page.join('\n') } } as const;
      },
      async readBytes(id: SessionId, location: WorkspaceLocation, options: WorkspaceByteReadOptions = {}, signal?: AbortSignal) {
        await ready;
        const file = find(id, location);
        if (!file || options.baseFile !== undefined || signal?.aborted) return notFound(location.path);
        const bytes = new TextEncoder().encode(file.text);
        const offset = options.range?.offset ?? 0;
        const data = bytes.slice(offset, offset + (options.range?.length ?? bytes.length));
        return { ok: true, value: { ...file.stat, offset, data, eof: offset + data.length >= bytes.length } } as const;
      },
    } satisfies Pick<ClientRemote['workspaceFiles'], 'stat' | 'read' | 'readBytes'>,
  };
}
