import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256, skillSigningPayload, type SkillPackage } from '@starmeta-ai/contracts/rd';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const catalog = join(root, 'templates/skills-catalog');
const privatePath = join(root, '.local/skill-signing/dev-catalog.key');
const publicPath = join(catalog, 'keys/dev-catalog.pub');
mkdirSync(dirname(privatePath), { recursive: true, mode: 0o700 });
mkdirSync(dirname(publicPath), { recursive: true });
if (!existsSync(privatePath)) {
  if (existsSync(publicPath)) throw new Error('Existing catalog public key has no matching local private key');
  const pair = generateKeyPairSync('ed25519');
  writeFileSync(privatePath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
}
const privateKey = createPrivateKey(readFileSync(privatePath));
const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
if (existsSync(publicPath)) {
  if (readFileSync(publicPath, 'utf8') !== publicKey) throw new Error('Existing catalog public key does not match the local private key');
} else writeFileSync(publicPath, publicKey, { flag: 'wx' });
const definitions = [
  ['bug-fix', 'bug_fix', '复现并修复缺陷', ['read_code', 'edit_code']],
  ['add-tests', 'tests', '添加有针对性的回归测试', ['read_code', 'edit_code']],
  ['dependency-upgrade', 'dependency_upgrade', '受控升级依赖', ['read_code', 'edit_code']],
  ['code-review', 'code_review', '基于证据的只读评审', ['read_code', 'submit_report']],
  ['ci-triage', 'ci_triage', '分析持续集成失败', ['read_code']],
] as const;
const packages: SkillPackage[] = [];
for (const [skillId, category, summary, capabilities] of definitions) {
  const bytes = readFileSync(join(catalog, skillId, 'SKILL.md'));
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const manifest = {
    skillId, version: '1.0.0', entrypoint: 'SKILL.md', source: 'platform-catalog', sourceRevision: '1.0.0',
    license: 'platform-owned-internal-use', attribution: 'StarMate project maintainers', reviewStatus: 'approved' as const,
    files: ['SKILL.md'], fileHashes: { 'SKILL.md': digest }, contentHash: sha256(canonicalJson([{ relativePath: 'SKILL.md', sha256: digest }])),
    requiredCapabilities: [...capabilities], requestedTools: [], environmentRequirements: [],
  };
  const pkg: SkillPackage = { manifest, category, summary, publishedAt: new Date().toISOString(),
    signature: { keyId: 'dev-catalog-1', algorithm: 'ed25519', value: 'AA==' } };
  pkg.signature.value = sign(null, Buffer.from(skillSigningPayload(pkg)), privateKey).toString('base64');
  writeFileSync(join(catalog, skillId, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  packages.push(pkg);
}
writeFileSync(join(catalog, 'index.json'), `${JSON.stringify({ schemaVersion: 1, keyId: 'dev-catalog-1', packages }, null, 2)}\n`);
