import { describe, expect, it } from 'vitest';
import { RuntimeEditFileInput, RuntimeSearchTextInput } from '../src/rd';

describe('runtime file tool contracts', () => {
  it('checks the edit body, whole-file hash format and UTF-8 bounds', () => {
    const edit = { oldText: 'old', newText: '新' };
    const input = { path: 'src/file.ts', edits: [edit], expectedSha256: 'sha256:' + 'a'.repeat(64) };
    expect(RuntimeEditFileInput.safeParse(input).success).toBe(true);
    expect(RuntimeEditFileInput.safeParse({ ...input, edits: Array(21).fill(edit) }).success).toBe(false);
    expect(RuntimeEditFileInput.safeParse({ ...input, edits: [{ ...edit, oldText: '' }] }).success).toBe(false);
    expect(RuntimeEditFileInput.safeParse({ ...input, edits: [{ ...edit, newText: '新'.repeat(22000) }] }).success).toBe(false);
    expect(RuntimeEditFileInput.safeParse({ ...input, expectedSha256: 'invalid' }).success).toBe(false);
  });

  it('advertises portable space and digit patterns to callers using the tool schema', () => {
    const guide = RuntimeSearchTextInput.shape.regex.description;
    expect(guide).toContain('[ ]+');
    expect(guide).toContain('[0-9]');
  });

  it('checks pattern and result caps independently of plain text length', () => {
    expect(RuntimeSearchTextInput.safeParse({ query: 'A'.repeat(300) }).success).toBe(true);
    expect(RuntimeSearchTextInput.safeParse({ query: 'A'.repeat(201), regex: true }).success).toBe(false);
    expect(RuntimeSearchTextInput.safeParse({ query: 'A', maxResults: 201 }).success).toBe(false);
    expect(RuntimeSearchTextInput.safeParse({ query: 'A', glob: '**/*.ts', maxResults: 200 }).success).toBe(true);
  });
});
