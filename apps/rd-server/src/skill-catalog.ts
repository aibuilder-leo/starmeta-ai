import { createHash, verify } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCodes, RdError, SkillManifest, SkillPackage, canonicalJson, isAllowedSkillFile, sha256, skillSigningPayload,
  type SkillManifest as Manifest, type SkillPackage as Package } from '@starmeta-ai/contracts/rd';
import type { FrozenSkill } from './knowledge-store';

export const DEFAULT_SKILL_CATALOG = fileURLToPath(new URL('../../../templates/skills-catalog/', import.meta.url));
const limit = 64 * 1024;
const digest = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

function safeRead(root: string, path: string): Buffer {
  if (!isAllowedSkillFile(path)) throw new Error('file_type_not_allowed');
  let current = root;
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('unsafe_directory');
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw new Error('unsafe_file');
  }
  const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('file_too_large');
    const bytes = readFileSync(fd);
    if (bytes.length > limit) throw new Error('file_too_large');
    return bytes;
  } finally { closeSync(fd); }
}

export function skillContentHash(files: Array<{ relativePath: string; sha256: string }>): string {
  return sha256(canonicalJson([...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'))));
}

function verifyFiles(root: string, manifest: Manifest, installed = false): Map<string, Buffer> {
  if (!manifest.contentHash || !manifest.fileHashes || !manifest.files.includes(manifest.entrypoint) ||
    new Set(manifest.files).size !== manifest.files.length || Object.keys(manifest.fileHashes).length !== manifest.files.length) {
    throw new Error('manifest_incomplete');
  }
  const contents = new Map<string, Buffer>();
  const allowed = new Set([...manifest.files, 'manifest.json', ...(installed && manifest.source === 'platform-catalog' ? ['package.json'] : [])]);
  const inspect = (dir: string, prefix = '') => {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe_directory');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error('unsafe_file');
      if (entry.isDirectory()) inspect(join(dir, entry.name), path);
      else if (!entry.isFile() || !allowed.has(path) || !isAllowedSkillFile(path)) throw new Error('file_type_not_allowed');
    }
  };
  inspect(root);
  const hashes = manifest.files.map((path) => {
    const bytes = safeRead(root, path); const hash = digest(bytes);
    if (manifest.fileHashes![path] !== hash) throw new Error('file_hash_mismatch');
    contents.set(path, bytes);
    return { relativePath: path, sha256: hash };
  });
  if (skillContentHash(hashes) !== manifest.contentHash) throw new Error('content_hash_mismatch');
  return contents;
}

export interface CatalogView {
  skillId: string; version: string; category: string; summary: string; contentHash: string | null;
  keyId: string; valid: boolean; reason?: string; package?: Package;
}

export class SkillCatalog {
  constructor(readonly dataDir: string, readonly catalogRoot = DEFAULT_SKILL_CATALOG) {}

  list(): CatalogView[] {
    const index = JSON.parse(safeRead(this.catalogRoot, 'index.json').toString('utf8')) as { schemaVersion?: unknown; keyId?: unknown; packages?: unknown };
    if (index.schemaVersion !== 1 || typeof index.keyId !== 'string' || !Array.isArray(index.packages)) throw new RdError(ErrorCodes.validation, '技能目录无效');
    return index.packages.map((raw: unknown) => {
      const object = raw && typeof raw === 'object' ? raw as { manifest?: { skillId?: unknown; version?: unknown }; category?: unknown; summary?: unknown } : {};
      const skillId = typeof object.manifest?.skillId === 'string' ? object.manifest.skillId : 'invalid';
      const version = typeof object.manifest?.version === 'string' ? object.manifest.version : '';
      const base = { skillId, version, category: typeof object.category === 'string' ? object.category : 'other',
        summary: typeof object.summary === 'string' ? object.summary : '', contentHash: null as string | null, keyId: index.keyId as string };
      try {
        const pkg = SkillPackage.parse(raw);
        if (pkg.manifest.source !== 'platform-catalog') throw new Error('invalid_source');
        if (pkg.signature.keyId !== index.keyId) throw new Error('key_id_mismatch');
        const keyName = pkg.signature.keyId === 'dev-catalog-1' ? 'dev-catalog.pub' : `${pkg.signature.keyId}.pub`;
        if (!/^[A-Za-z0-9._-]+\.pub$/.test(keyName)) throw new Error('unknown_key');
        const keyRoot = join(this.catalogRoot, 'keys');
        const key = safeReadKey(keyRoot, keyName);
        if (!verify(null, Buffer.from(skillSigningPayload(pkg)), key, Buffer.from(pkg.signature.value, 'base64'))) throw new Error('invalid_signature');
        const dir = join(this.catalogRoot, pkg.manifest.skillId);
        const diskManifest = SkillManifest.parse(JSON.parse(safeRead(dir, 'manifest.json').toString('utf8')));
        if (canonicalJson(diskManifest) !== canonicalJson(pkg.manifest)) throw new Error('manifest_mismatch');
        verifyFiles(dir, pkg.manifest);
        return { ...base, contentHash: pkg.manifest.contentHash!, valid: true, package: pkg };
      } catch (error) {
        const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_catalog_entry';
        return { ...base, valid: false, reason };
      }
    });
  }
  installCatalog(skillId: string, version: string): { manifest: Manifest; source: 'catalog' } {
    const entry = this.list().find((item) => item.skillId === skillId && item.version === version);
    if (!entry?.valid || !entry.package) throw new RdError(ErrorCodes.validation, '技能无效或不存在', { reason: entry?.reason ?? 'not_found' });
    const manifest = entry.package.manifest;
    this.writeImmutable(manifest, verifyFiles(join(this.catalogRoot, skillId), manifest), entry.package);
    return { manifest, source: 'catalog' };
  }
  installLocal(input: { skillId: string; version: string; content: string; contentHash: string }): { manifest: Manifest; source: 'local' } {
    const bytes = Buffer.from(input.content);
    if (bytes.length > limit) throw new RdError(ErrorCodes.validation, '技能内容过大');
    const manifest = SkillManifest.parse({ skillId: input.skillId, version: input.version, entrypoint: 'SKILL.md', source: 'local',
      sourceRevision: input.version, license: 'local', attribution: 'local user', reviewStatus: 'approved', files: ['SKILL.md'],
      fileHashes: { 'SKILL.md': digest(bytes) }, contentHash: input.contentHash, requiredCapabilities: [], requestedTools: [], environmentRequirements: [] });
    if (skillContentHash([{ relativePath: 'SKILL.md', sha256: digest(bytes) }]) !== input.contentHash) throw new RdError(ErrorCodes.validation, '技能摘要不一致');
    this.writeImmutable(manifest, new Map([['SKILL.md', bytes]]));
    return { manifest, source: 'local' };
  }
  load(item: FrozenSkill): { skillId: string; version: string; contentHash: string; source: 'catalog' | 'local'; content: string } {
    const root = this.installedPath(item.skillId, item.version);
    this.assertInstalledParents(item.skillId, item.version);
    const manifest = SkillManifest.parse(JSON.parse(safeRead(root, 'manifest.json').toString('utf8')));
    if (manifest.skillId !== item.skillId || manifest.version !== item.version || manifest.contentHash !== item.contentHash ||
      manifest.requestedTools.length || (item.source === 'local' ? manifest.source !== 'local' : manifest.source !== 'platform-catalog')) {
      throw new Error('skill.binding_mismatch');
    }
    if (item.source === 'catalog') {
      const pkg = SkillPackage.parse(JSON.parse(safeRead(root, 'package.json').toString('utf8')));
      if (canonicalJson(pkg.manifest) !== canonicalJson(manifest)) throw new Error('skill.manifest_mismatch');
      const name = pkg.signature.keyId === 'dev-catalog-1' ? 'dev-catalog.pub' : `${pkg.signature.keyId}.pub`;
      if (!/^[A-Za-z0-9._-]+\.pub$/.test(name) ||
        !verify(null, Buffer.from(skillSigningPayload(pkg)), safeReadKey(join(this.catalogRoot, 'keys'), name), Buffer.from(pkg.signature.value, 'base64'))) {
        throw new Error('skill.invalid_signature');
      }
    }
    const files = verifyFiles(root, manifest, true);
    const content = [...files].map(([name, bytes]) => `${name}\n${new TextDecoder('utf-8', { fatal: true }).decode(bytes)}`).join('\n\n');
    return { ...item, content };
  }
  private installedPath(skillId: string, version: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(version)) throw new Error('skill.invalid_id');
    return join(this.dataDir, 'skills', skillId, version);
  }
  private assertInstalledParents(skillId: string, version: string): void {
    let current = this.dataDir;
    for (const part of ['skills', skillId, version]) {
      current = join(current, part);
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('skill.unsafe_directory');
    }
  }
  private writeImmutable(manifest: Manifest, files: Map<string, Buffer>, pkg?: Package): void {
    const root = this.installedPath(manifest.skillId, manifest.version);
    if (existsSync(root)) {
      this.assertInstalledParents(manifest.skillId, manifest.version);
      const prior = SkillManifest.parse(JSON.parse(safeRead(root, 'manifest.json').toString('utf8')));
      if (canonicalJson(prior) !== canonicalJson(manifest)) throw new RdError(ErrorCodes.conflict, '同版本技能内容不可变');
      if (pkg && canonicalJson(SkillPackage.parse(JSON.parse(safeRead(root, 'package.json').toString('utf8')))) !== canonicalJson(pkg)) {
        throw new RdError(ErrorCodes.conflict, '同版本技能签名不可变');
      }
      verifyFiles(root, prior, true); return;
    }
    let current = this.dataDir;
    for (const part of ['skills', manifest.skillId, manifest.version]) {
      current = join(current, part);
      if (!existsSync(current)) mkdirSync(current, { mode: 0o700 });
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('skill.unsafe_directory');
    }
    for (const [path, bytes] of files) {
      const parts = path.split('/'); let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
        if (lstatSync(parent).isSymbolicLink() || !lstatSync(parent).isDirectory()) throw new Error('skill.unsafe_directory');
      }
      const target = join(root, path);
      writeFileSync(target, bytes, { mode: 0o400, flag: 'wx' });
    }
    writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest)}\n`, { mode: 0o400, flag: 'wx' });
    if (pkg) writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg)}\n`, { mode: 0o400, flag: 'wx' });
    verifyFiles(root, manifest, true);
  }
}

function safeReadKey(root: string, filename: string): Buffer {
  try {
    if (lstatSync(root).isSymbolicLink()) throw new Error('unknown_key');
    const path = join(root, filename); const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('unknown_key');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return readFileSync(fd); } finally { closeSync(fd); }
  } catch { throw new Error('unknown_key'); }
}
