import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { expect, it } from 'vitest';
import { createPreviewFiles } from '../../web/src/v3/chat/preview-files';

it('reads a handoff document by DSH workspace location only within the originating chat and host', async () => {
  const session = 'handoff' as SessionId;
  const files = createPreviewFiles(session);
  const location = { path: '交接说明.md' };
  const text = '# 交接\n核对验收条件';
  files.selectDocument({ ...location, text, version: 'v1' });
  files.ready();

  const reader = files.workspaceFiles;
  expect(await reader.stat(session, location)).toMatchObject({ ok: true, value: { version: 'v1' } });
  expect(await reader.read(session, location, { offset: 2 })).toMatchObject({ ok: true, value: { text: '核对验收条件' } });
  const bytes = await reader.readBytes(session, location);
  expect(bytes.ok && new TextDecoder().decode(bytes.value.data)).toBe(text);

  const otherHost = { ...location, hostId: 'other' };
  expect((await reader.stat(session, otherHost)).ok).toBe(false);
  expect((await reader.read(session, otherHost)).ok).toBe(false);
  expect((await reader.readBytes(session, otherHost)).ok).toBe(false);
  expect((await reader.read('other-chat' as SessionId, location)).ok).toBe(false);
});
