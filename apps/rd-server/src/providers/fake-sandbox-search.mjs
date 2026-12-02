import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const { query, files, limit, ignoreCase } = workerData;
const MAX_FILE_BYTES = 256 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function readText(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = readSync(fd, bytes, used, bytes.length - used, null);
      if (!read) break;
      used += read;
    }
    if (used > stat.size) return null;
    const text = decoder.decode(bytes.subarray(0, used));
    return text.includes('\0') ? null : text;
  } finally {
    closeSync(fd);
  }
}

function search() {
  let expression;
  try { expression = new RegExp(query, ignoreCase ? 'isu' : 'su'); }
  catch { return {}; }
  const matches = [];
  let truncated = false;
  for (const [path, full] of files) {
    if (matches.length === limit) break;
    let text;
    try { text = readText(full); } catch { continue; }
    if (text === null) continue;
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (let index = 0; index < lines.length && matches.length < limit; index++) {
      const line = lines[index];
      if (line.length > 2000) { truncated = true; continue; }
      if (expression.test(line)) matches.push({ path, line: index + 1, text: line.slice(0, 500) });
    }
  }
  return { matches, truncated };
}

parentPort.postMessage(search());
