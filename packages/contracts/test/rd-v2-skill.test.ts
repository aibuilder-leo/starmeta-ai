import { describe, expect, it } from 'vitest';
import { InstallSkillBody, isAllowedSkillFile, LocalSkillDraft, SkillCatalogIndex, SkillPackage, skillSetHash, skillSigningPayload } from '../src/rd';

const pkg = {
  manifest: { skillId: 's', version: '1', entrypoint: 'readme.md', source: 'x', sourceRevision: '1', license: 'MIT', attribution: 'a', reviewStatus: 'approved' as const, files: ['readme.md'], requiredCapabilities: [], requestedTools: [], environmentRequirements: [] },
  signature: { keyId: 'k', algorithm: 'ed25519' as const, value: 'YQ==' }, publishedAt: '2026-01-01T00:00:00Z', category: 'other' as const, summary: 'test',
};
describe('skill packages', () => {
  it('allows data files and rejects executable or unsafe paths', () => {
    for (const path of ['a.md', 'dir/a.YAML', 'a.json', 'a.txt']) expect(isAllowedSkillFile(path)).toBe(true);
    for (const path of ['../a.md', 'a.sh', 'a.js', 'a.py', 'README', '.evil.md']) expect(isAllowedSkillFile(path)).toBe(false);
    expect(SkillPackage.safeParse({ ...pkg, manifest: { ...pkg.manifest, requestedTools: ['shell'] } }).success).toBe(false);
    expect(SkillPackage.safeParse({ ...pkg, manifest: { ...pkg.manifest, files: ['evil.sh'] } }).success).toBe(false);
  });
  it('signs metadata without signature and requires scope references', () => {
    const parsed = SkillPackage.parse(pkg);
    expect(SkillCatalogIndex.parse({ schemaVersion: 1, keyId: 'k', packages: [parsed] }).packages).toHaveLength(1);
    expect(LocalSkillDraft.safeParse({ skillId: 's', version: '1', title: 't', summary: 's', category: 'other', content: '# x', sourceSessionId: 't' }).success).toBe(true);
    expect(LocalSkillDraft.safeParse({ skillId: 's', version: '1', title: 't', summary: 's', category: 'other', content: '# x', sourceSessionId: 't', extra: true }).success).toBe(false);
    expect(skillSigningPayload(parsed)).toBe(skillSigningPayload({ ...parsed, signature: { ...parsed.signature, value: 'Yg==' } }));
    expect(InstallSkillBody.safeParse({ requestId: 'r', skillId: 's', version: '1', scope: 'project' }).success).toBe(false);
    expect(InstallSkillBody.safeParse({ requestId: 'r', skillId: 's', version: '1', scope: 'global' }).success).toBe(true);
    const entries = [{ skillId: 's', version: '1', contentHash: 'x' }, { skillId: 'a', version: '2', contentHash: 'y' }];
    expect(skillSetHash(entries)).toBe(skillSetHash([...entries].reverse()));
  });
});
