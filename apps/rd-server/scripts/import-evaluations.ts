import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EvaluationBody, requestHash } from '@starmeta-ai/contracts/rd';

function csv(text: string) {
  const rows: string[][] = [];
  let line: string[] = [], cell = '', quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i] ?? '\n';
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (char === '\n' || char === ',')) {
      line.push(cell.replace(/\r$/, ''));
      cell = '';
      if (char === '\n') {
        if (line.some(Boolean)) rows.push(line);
        line = [];
      }
    } else cell += char;
  }
  const fields = rows.shift();
  if (quoted || !fields || new Set(fields).size !== fields.length || !['employeeId', 'projectId', 'score'].every(k => fields.includes(k))) throw Error('invalid_csv');
  return rows.map(row => row.length === fields.length ? Object.fromEntries(fields.map((k, i) => [k, row[i]])) : null);
}

export async function importEvaluations(text: string, origin: string, headers: Record<string, string>, send = fetch) {
  const url = new URL(origin);
  if (url.username || url.password || url.hash || url.search || !['/', '/rd-api', '/rd-api/'].includes(url.pathname)
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw Error('invalid_origin');
  text = text.replace(/^\uFEFF/, '').trim();
  const rows: unknown[] = text.startsWith('[') ? JSON.parse(text) : csv(text);
  if (!Array.isArray(rows) || !rows.length) throw Error('invalid_rows');
  const failed: number[] = [];
  for (const [index, row] of rows.entries()) {
    try {
      if (!row || typeof row !== 'object') throw Error('invalid_row');
      const { employeeId, score, dimensions, source, taskId, requestId, ...rest } = row as Record<string, unknown>;
      if (typeof employeeId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(employeeId)) throw Error('invalid_employee');
      const data = { ...rest, taskId: taskId === '' ? undefined : taskId, source: source ?? '批量导入',
        score: typeof score === 'string' && score.trim().length ? Number(score) : score,
        dimensions: typeof dimensions === 'string' ? JSON.parse(dimensions || '{}') : dimensions };
      const body = EvaluationBody.parse({ ...data, requestId: requestId ?? requestHash([employeeId, data]) });
      const path = url.href.replace(/\/$/, '') + '/api/employees/' + encodeURIComponent(employeeId) + '/evaluations';
      const response = await send(path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': body.requestId }, body: JSON.stringify(body) });
      if (!response.ok || !(await response.json() as { evaluation?: { id?: string } }).evaluation?.id) throw Error('rejected');
    } catch { failed.push(index + 1); }
  }
  return { total: rows.length, succeeded: rows.length - failed.length, failed: failed.length, failedRows: failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [file, origin] = process.argv.slice(2);
    const { STARMATE_SESSION_TOKEN: token, STARMATE_SESSION_COOKIE: cookie, STARMATE_CSRF_TOKEN: csrf } = process.env;
    if (!file || !origin || !(token || (cookie && csrf))) throw Error('configuration_required');
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : { cookie: cookie!, 'x-csrf-token': csrf!, origin: new URL(origin).origin };
    const result = await importEvaluations(readFileSync(file, 'utf8'), origin, headers);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.failed) process.exitCode = 1;
  } catch {
    process.stderr.write('请检查评测文件、服务地址和会话配置。用法 import-evaluations.ts <csv或json文件> <服务地址>\n');
    process.exitCode = 2;
  }
}
