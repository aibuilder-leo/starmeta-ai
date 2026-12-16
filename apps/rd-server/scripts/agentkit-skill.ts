import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { requestHash, sha256 } from '@starmeta-ai/contracts/rd';
import { Db } from '../src/db';
import { ksyunClientFromEnv, type KsyunClient } from '../src/knowledge/ksyun';
import { acquireDataDirLock } from '../src/lock';
import { recordP1Audit } from '../src/p1/project-access';
import { SkillCatalog, skillContentHash } from '../src/skill-catalog';
import { Store } from '../src/store';

const skillName = 'starmate-evidence-review';
const template = fileURLToPath(new URL('../../../templates/rd/agentkit/starmate-evidence-review/SKILL.md', import.meta.url));
const identifier = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,199}$/i);
const binding = z.strictObject({
  projectId: identifier, spaceId: identifier, skillId: identifier, versionId: identifier,
  version: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}$/i),
  // ZIP digest reported by AgentKit, distinct from the reviewed local Markdown digest.
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  sha256: z.string().regex(/^(sha256:)?[a-f0-9]{64}$/i).transform(value => 'sha256:' + value.toLowerCase().replace(/^sha256:/, '')),
});
type Binding = z.infer<typeof binding>;
const pageSize = 50;
const directory = z.object({ Data: z.object({
  SkillSpaceId: z.string().optional(), SpaceId: z.string().optional(),
  TotalCount: z.number().int().nonnegative().optional(),
  Skills: z.array(z.object({
    SkillId: z.string(), Name: z.string(), VersionId: z.string().optional(),
    Version: z.string().optional(), Status: z.string().optional(), ContentHash: z.string().optional(),
  })).max(pageSize),
}) });

// The cloud directory is an admission check only. Never download or execute an archive.
async function verifyDirectory(client: KsyunClient, expected: Binding) {
  for (let page = 1; page <= 20; page++) {
    const result = directory.safeParse(await client.call('ListSkillsBySpaceId', {
      SpaceId: expected.spaceId, PageNumber: page, PageSize: pageSize,
    }));
    if (!result.success) throw new Error('invalid_skill_directory');
    // Some releases omit the signed request's SpaceId and publication status from the reply.
    const { SkillSpaceId, SpaceId, Skills, TotalCount } = result.data.Data;
    if ([SkillSpaceId, SpaceId].some(id => id !== undefined && id !== expected.spaceId)) throw new Error('invalid_skill_directory');
    const matches = Skills.filter(skill => skill.SkillId === expected.skillId);
    if (matches.length) {
      const item = matches[0]!;
      if (matches.length !== 1 || item.Name !== skillName || item.VersionId !== expected.versionId ||
        item.Version !== expected.version || item.ContentHash !== expected.contentHash) throw new Error('skill_revision_mismatch');
      if (item.Status !== undefined && !['active', 'published', 'enabled', 'available'].includes(item.Status.toLowerCase())) {
        throw new Error('skill_not_active');
      }
      return item.Status === undefined ? 'not_reported' : 'active';
    }
    if (Skills.length < pageSize || (TotalCount !== undefined && page * pageSize >= TotalCount)) break;
  }
  throw new Error('skill_not_found');
}

function reviewedText(expected: Binding) {
  const stat = lstatSync(template);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('invalid_skill_template');
  const content = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(template)).replaceAll('\r\n', '\n');
  if (!content.startsWith('---\nname: ' + skillName + '\n') || sha256(content) !== expected.sha256) throw new Error('skill_digest_mismatch');
  return content;
}

// Use an existing writable store under its normal single-instance lock. No migrations or server boot.
function updateInstallation(dataDir: string, expected: Binding, content?: string) {
  const path = join(dataDir, 'starmate.sqlite');
  if (!lstatSync(dataDir).isDirectory() || !lstatSync(path).isFile()) throw new Error('invalid_data_directory');
  const unlock = acquireDataDirLock(dataDir);
  let db: Db | undefined;
  try {
    db = new Db(new DatabaseSync(path));
    const store = new Store(db);
    return store.atomic(() => {
      const db = store.database;
      const { projectId, version } = expected;
      if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_preview_snapshot'")) throw new Error('preview_read_only');
      store.mustProject(projectId);
      const enterprise = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_project_members'");
      if (content && enterprise && !db.get("SELECT 1 FROM p1_project_members WHERE project_id=? AND role='owner'", projectId)) {
        throw new Error('project_not_admitted');
      }
      const contentHash = skillContentHash([{ relativePath: 'SKILL.md', sha256: expected.sha256 }]);
      const revision = requestHash({ provider: 'agentkit', ...expected });
      const installed = store.knowledge.installed().filter(item =>
        item.skill_id === skillName && item.scope === 'project' && item.scope_ref === projectId);
      const current = installed[0];
      if (installed.length > 1 || (current && (current.source !== 'local' || current.request_hash !== revision ||
        current.version !== version || current.content_hash !== contentHash))) throw new Error('installed_skill_conflict');
      let installId: string;
      if (content === undefined) {
        if (!current) return 'absent';
        store.knowledge.removeInstall(current.id);
        installId = current.id;
      } else {
        new SkillCatalog(dataDir).installLocal({ skillId: skillName, version, content, contentHash });
        if (current) return 'unchanged';
        installId = store.knowledge.insertInstall({ skillId: skillName, version, contentHash, scope: 'project',
          scopeRef: projectId, source: 'local', requestId: randomUUID(), requestHash: revision }).id;
      }
      const action = content === undefined ? 'skill.remove' : 'skill.install';
      const summary = (content === undefined ? '移除' : '安装') + '已核对的 AgentKit 项目技能 ' + skillName + ' ' + version;
      if (enterprise) recordP1Audit(db, { kind: 'service', issuer: 'starmate', subjectId: 'agentkit-skill', traceId: randomUUID() },
        { projectId, action, targetType: 'skill', targetId: installId, summary }, new Date().toISOString());
      else store.audit(action, summary, {});
      return content === undefined ? 'removed' : 'installed';
    });
  } finally {
    try { db?.raw.close(); } finally { unlock(); }
  }
}

export async function manageAgentkitSkill(action: string, env: NodeJS.ProcessEnv, client?: KsyunClient) {
  if (!['check', 'install', 'remove'].includes(action)) throw new Error('invalid_skill_action');
  let raw: unknown;
  try { raw = JSON.parse(env.STARMATE_AGENTKIT_SKILL ?? ''); } catch { throw new Error('invalid_skill_config'); }
  const parsed = binding.safeParse(raw);
  if (!parsed.success) throw new Error('invalid_skill_config');
  const expected = parsed.data;
  const dataDir = env.STARMATE_DATA_DIR?.trim();
  if (action !== 'check' && !dataDir) throw new Error('data_directory_required');
  if (action === 'remove') return { result: updateInstallation(resolve(dataDir!), expected) };
  const content = reviewedText(expected);
  const service = client ?? ksyunClientFromEnv(env);
  if (!service) throw new Error('skill_provider_missing');
  const status = await verifyDirectory(service, expected);
  const result = action === 'check' ? 'verified' : updateInstallation(resolve(dataDir!), expected, content);
  return { result, status, sha256: expected.sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length > 3) throw new Error('invalid_skill_action');
    process.stdout.write(JSON.stringify(await manageAgentkitSkill(process.argv[2] ?? 'check', process.env)) + '\n');
  } catch (error) {
    const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'skill_operation_failed';
    process.stderr.write('AgentKit 技能操作失败（' + code + '）。核对项目、版本、摘要和数据目录，安装或移除前请先停止对应实例。\n');
    process.exitCode = 2;
  }
}
