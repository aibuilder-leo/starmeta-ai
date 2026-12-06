/** 结构化日志：每行一个 JSON，错误只输出类型、错误码和脱敏后的摘要。 */
type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function threshold(): number {
  const level = (process.env.STARMATE_LOG_LEVEL ?? 'info').toLowerCase();
  return level in order ? order[level as Level] : order.info;
}

const secretPatterns: Array<[RegExp, string]> = [
  [/(Bearer|token|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/([?&;\s"'](?:access_token|api_key|apikey|token|secret|password|key)=)[^&\s"';]+/gi, '$1[redacted]'],
  [/(https?:\/\/)[^/@\s]+@/gi, '$1[redacted]@'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,})\b/g, '[redacted]'],
];

export function redact(text: string): string {
  return secretPatterns.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text).slice(0, 500);
}

export function errorSummary(error: unknown): { name: string; code?: string; message: string } {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, ...(typeof code === 'string' ? { code } : {}), message: redact(error.message) };
  }
  return { name: typeof error, message: redact(String(error)) };
}

function write(level: Level, event: string, fields: Record<string, unknown>): void {
  if (order[level] < threshold()) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, service: 'starmate-server', event, ...fields });
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

export const log = {
  debug: (event: string, fields: Record<string, unknown> = {}) => write('debug', event, fields),
  info: (event: string, fields: Record<string, unknown> = {}) => write('info', event, fields),
  warn: (event: string, fields: Record<string, unknown> = {}) => write('warn', event, fields),
  error: (event: string, fields: Record<string, unknown> = {}) => write('error', event, fields),
};
