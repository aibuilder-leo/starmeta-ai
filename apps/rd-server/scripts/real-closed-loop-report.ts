/**
 * F1 现场报告：读取一次运行的数据目录，输出脱敏结论（工作项编号、交付版本、候选提交、PR 编号、验证结果、令牌扫描命中数）。
 *   node --import tsx apps/rd-server/scripts/real-closed-loop-report.ts --data <数据目录> [--out .local/real-runs/<日期>]
 * 令牌扫描使用当前环境里的 GITHUB_TOKEN、STARMATE_MODEL_API_KEY、STARMATE_K8S_TOKEN 等的值，只报告命中数。
 */
import { constants, closeSync, fstatSync, openSync, readSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Include all credential-bearing server settings, including optional providers enabled for a field run.
function secretNames(env: NodeJS.ProcessEnv) {
  return Object.keys(env).filter(name => /^(?:GITHUB_TOKEN|GITLAB_TOKEN|STARMATE_.*_(?:KEY|TOKEN|SECRET|SESSION|COOKIE))$/.test(name));
}

export interface LoopReport {
  generatedAt: string;
  workItems: Array<{ publicNumber: string; state: string; deliveryVersion: number; candidates: string[]; pullRequest: number | null; verificationPassed: boolean[]; decisions: string[] }>;
  tokenScan: { secretsChecked: number; hits: number; filesScanned: number; complete: boolean };
}

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    // 不跟随符号链接：只递归真实目录、只读普通文件，悬空链接不会中止报告。
    const stat = lstatSync(path);
    if (stat.isDirectory()) { if (name !== '.git' && name !== 'node_modules') yield* files(path); }
    else if (stat.isFile()) yield path;
  }
}

// Count at most one hit per file and secret, even at a chunk boundary. Never retain file contents.
function scanFile(path: string, needles: Buffer[]): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error('unexpected_file_type');
    const overlap = Math.max(...needles.map(needle => needle.length)) - 1;
    const buffer = Buffer.allocUnsafe(256 * 1024 + overlap);
    const found = new Set<number>();
    let offset = 0, keep = 0;
    while (offset < before.size) {
      const n = readSync(fd, buffer, keep, Math.min(256 * 1024, before.size - offset), offset);
      if (!n) throw new Error('short_read');
      const bytes = buffer.subarray(0, keep + n);
      needles.forEach((needle, i) => { if (!found.has(i) && bytes.includes(needle)) found.add(i); });
      keep = Math.min(overlap, bytes.length);
      bytes.copy(buffer, 0, bytes.length - keep);
      offset += n;
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('file_changed');
    return found.size;
  } finally { closeSync(fd); }
}

export function buildLoopReport(dataDir: string, env: NodeJS.ProcessEnv, now = new Date()): LoopReport {
  const db = new DatabaseSync(join(dataDir, 'starmate.sqlite'), { readOnly: true });
  try {
    const tasks = db.prepare('SELECT id, public_number, state, delivery_version, branch FROM tasks ORDER BY created_at').all() as Array<{ id: string; public_number: string; state: string; delivery_version: number; branch: string }>;
    const workItems = tasks.map((task) => {
      const evidence = db.prepare('SELECT commit_sha, passed FROM evidence WHERE task_id=? ORDER BY delivery_version, rowid').all(task.id) as Array<{ commit_sha: string; passed: number }>;
      const mr = db.prepare("SELECT result_json FROM external_ops WHERE idempotency_key=? AND state='done'").get('create_mr:' + task.branch) as { result_json: string | null } | undefined;
      const iid = mr?.result_json ? (JSON.parse(mr.result_json) as { iid?: unknown }).iid : null;
      const decisions = (db.prepare('SELECT delivery_version, decision FROM reviews WHERE task_id=? ORDER BY rowid').all(task.id) as Array<{ delivery_version: number; decision: string }>)
        .map((item) => `v${item.delivery_version}:${item.decision}`);
      return { publicNumber: task.public_number, state: task.state, deliveryVersion: task.delivery_version,
        candidates: [...new Set(evidence.map((item) => item.commit_sha.slice(0, 12)))], pullRequest: typeof iid === 'number' ? iid : null,
        verificationPassed: evidence.map((item) => item.passed === 1), decisions };
    });
    const names = secretNames(env);
    const secrets = names.map((name) => env[name]?.trim()).filter((value): value is string => Boolean(value && value.length >= 8));
    // 与 Pod 沙箱相同的优先级：没有直接令牌时读取投影令牌文件；读不到时标记扫描不完整。
    let complete = true;
    const tokenFile = env.STARMATE_K8S_TOKEN?.trim() ? undefined : env.STARMATE_K8S_TOKEN_FILE?.trim();
    if (tokenFile) {
      try { const value = readFileSync(tokenFile, 'utf8').trim(); if (value.length >= 8) secrets.push(value); else complete = false; }
      catch { complete = false; }
    }
    let hits = 0, filesScanned = 0;
    const needles = secrets.map(secret => Buffer.from(secret));
    if (!needles.length || names.some(name => env[name] && env[name]!.trim().length < 8)) complete = false;
    try {
      for (const path of files(dataDir)) {
        if (!needles.length) break;
        try { hits += scanFile(path, needles); filesScanned++; }
        catch { complete = false; }
      }
    } catch { complete = false; }
    return { generatedAt: now.toISOString(), workItems, tokenScan: { secretsChecked: secrets.length, hits, filesScanned, complete } };
  } finally { db.close(); }
}

function arg(name: string) { const index = process.argv.indexOf(name); return index === -1 ? undefined : process.argv[index + 1]; }

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const data = arg('--data');
  if (!data) { process.stderr.write('用法：real-closed-loop-report.ts --data <数据目录> [--out <目录>]\n'); process.exit(2); }
  const report = buildLoopReport(resolve(data), process.env);
  const out = resolve(arg('--out') ?? join('.local', 'real-runs', report.generatedAt.slice(0, 10)));
  mkdirSync(out, { recursive: true, mode: 0o700 });
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ out: 'report.json', workItems: report.workItems.length, tokenHits: report.tokenScan.hits }) + '\n');
  process.exitCode = report.tokenScan.hits || !report.tokenScan.complete ? 1 : 0;
}
