import { api, openSandboxStream } from '../api';
import type { SandboxOutputPage, V3Session } from '../types';

/** 新运行尚未接入时不读上轮记录。兼容没有运行绑定字段的旧快照。 */
export function workOutputOf({ task, session }: V3Session) {
  const source = session.workOutput;
  if (source !== undefined) {
    if (!source || source.runId !== task.runId) return undefined;
    const sandbox = session.sandboxes.find(s => s.id === source.sandboxId && s.purpose === 'work');
    return sandbox && { sandbox, afterSeq: source.afterSeq };
  }
  const work = session.sandboxes.filter(s => s.purpose === 'work');
  const sandbox = work.at(-1);
  if (!sandbox || work.length < task.deliveryVersion) return undefined;
  return { sandbox, afterSeq: 0 };
}

type Chunk = SandboxOutputPage['chunks'][number];

/** 先按独占游标读完快照，再从最后收到的 seq 接流。快照与推流不能互相覆盖。 */
export async function followSandboxOutput(taskId: string, sandboxId: string, after: number, live: boolean,
  receive: (chunks: Chunk[], truncated: boolean) => void, signal: AbortSignal) {
  let cursor = after;
  let lastSeq: number | undefined;
  do {
    const page = await api.sandboxOutput(taskId, sandboxId, cursor, signal);
    if (signal.aborted) return;
    if (page.sandbox.id !== sandboxId) throw new Error('沙箱输出与当前沙箱不匹配');
    lastSeq ??= page.stats.lastSeq;
    const chunks = page.chunks.filter(c => c.sandboxId === sandboxId && c.seq > cursor);
    if (!chunks.length && cursor < lastSeq) throw new Error('沙箱输出读取不完整');
    receive(chunks, page.stats.truncated);
    cursor = chunks.at(-1)?.seq ?? cursor;
  } while (cursor < lastSeq);
  if (live) openSandboxStream(taskId, sandboxId, cursor, chunk => {
    if (!signal.aborted && chunk.sandboxId === sandboxId) receive([chunk], false);
  }, signal);
}
