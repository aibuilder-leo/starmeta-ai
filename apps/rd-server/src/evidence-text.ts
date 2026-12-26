import { EvidenceText } from '@starmeta-ai/contracts/rd';
import type { TestRecord } from './commands';

export function unavailableEvidenceText(reason: string): EvidenceText {
  return { status: 'unavailable', text: '', truncated: false, redacted: false, reason };
}

export function persistedTestEvidence(value: unknown): Array<TestRecord & { log: EvidenceText }> {
  if (!Array.isArray(value)) return [];
  return value.map((item: TestRecord) => {
    const parsed = EvidenceText.safeParse(item.log);
    return { ...item, log: parsed.success ? parsed.data : unavailableEvidenceText(item.log === undefined ? 'legacy_not_recorded' : 'capture_failed') };
  });
}

type SanitizeOptions = { maxBytes: number; paths?: string[]; truncated?: boolean; startsMidLine?: boolean; balanced?: boolean; redactLocalPaths?: boolean };
const sensitiveName = /(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|CREDENTIAL|PRIVATE_?KEY|COOKIE|AUTHORIZATION)/i;
const sensitiveNames = () => Object.keys(process.env).filter(name => sensitiveName.test(name));

/** Sanitize before persistence. Never emit or retain provider values as evidence metadata. */
export function sanitizeEvidenceText(raw: string, options: SanitizeOptions): EvidenceText {
  return sanitize(raw, options, sensitiveNames());
}

/** Scan environment names once per synchronous batch. Never cache secrets or names across requests. */
export function sanitizeEvidenceBatch(values: readonly string[], options: SanitizeOptions): EvidenceText[] {
  if (values.length === 0) return [];
  const names = sensitiveNames();
  return values.map(raw => sanitize(raw, options, names));
}

function sanitize(raw: string, options: SanitizeOptions, names: string[]): EvidenceText {
  let text = raw;
  let redacted = false;
  const replace = (pattern: string | RegExp, replacement: string) => {
    const next = typeof pattern === 'string' ? text.split(pattern).join(replacement) : text.replace(pattern, replacement);
    redacted ||= next !== text;
    text = next;
  };
  // A bounded tail may start halfway through a secret assignment; discard that fragment.
  if (options.startsMidLine) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '';
  // Remove terminal decoration first so it cannot split a credential name or value.
  // eslint-disable-next-line no-control-regex -- Match untrusted OSC controls for removal before persistence.
  replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '');
  // eslint-disable-next-line no-control-regex -- Match untrusted ANSI CSI controls for removal before persistence.
  replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  // eslint-disable-next-line no-control-regex -- Remove nonprinting controls from the retained evidence snapshot.
  replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  for (const name of names) {
    const value = process.env[name];
    if (!value || value.length < 4) continue;
    replace(value, '[REDACTED]');
    if (encodeURIComponent(value) !== value) replace(encodeURIComponent(value), '[REDACTED]');
  }
  replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]');
  // A bounded log tail can contain only the end of a PEM block.
  replace(/^[\s\S]*?-----END [^-\n]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
  replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=_~.-]+/gi, '$1 [REDACTED]');
  replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]');
  const tsTypeKeyword = /^(?:string|number|boolean|undefined|null|unknown|never|void|object|readonly)(?:[\s|&;,)\]}]|$)/;
  const credPattern = /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth(?:orization)?|token|secret|password|passwd|passphrase|client[_-]?secret)\b\s*['"]?\s*([:=])\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;
  const nextCred = text.replace(credPattern, (full, prefix: string, sep: string, val: string) => {
    if (sep === ':' && !val.startsWith('"') && !val.startsWith("'") && tsTypeKeyword.test(val)) return full;
    return `${prefix}[REDACTED]`;
  });
  redacted ||= nextCred !== text;
  text = nextCred;
  replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@');
  replace(/([?&](?:token|key|api_key|access_token|secret|password)=)[^\s&#"']+/gi, '$1[REDACTED]');
  if (options.redactLocalPaths !== false) {
    for (const path of [...new Set(options.paths ?? [])].filter((value) => value.length > 1).sort((a, b) => b.length - a.length)) replace(path, '[LOCAL_PATH]');
    replace(/\b[A-Za-z]:[\\/][^\s"'`<>|;,\])}]+/g, '[LOCAL_PATH]');
    replace(/(?<![\w.:/])\/(?:Users|home|var|private|tmp|opt|etc|usr|root|mnt|Volumes|Library|System|proc|sys|run|data)(?:\/[^\s"'`<>|;,\])}]+)+/g, '[LOCAL_PATH]');
  }
  const bytes = Buffer.from(text);
  const truncated = Boolean(options.truncated) || bytes.length > options.maxBytes;
  if (bytes.length > options.maxBytes) {
    if (options.balanced) {
      const marker = '\n[... output truncated ...]\n';
      const headBytes = Math.floor((options.maxBytes - Buffer.byteLength(marker)) / 2);
      let tailStart = bytes.length - headBytes;
      while (tailStart < bytes.length && (bytes[tailStart]! & 0xc0) === 0x80) tailStart++;
      text = new TextDecoder().decode(bytes.subarray(0, headBytes), { stream: true }) + marker + bytes.subarray(tailStart).toString();
    } else text = new TextDecoder().decode(bytes.subarray(0, options.maxBytes), { stream: true });
  }
  return { status: 'available', text, truncated, redacted };
}
