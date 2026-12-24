import { sanitizeEvidenceText } from '../evidence-text';

/** Keep explicit transport credentials private even with an injected environment. */
export function knowledgeRedactor(...credentials: Array<string | undefined>) {
  const values = [...new Set(credentials.flatMap(raw => {
    const value = raw?.trim();
    return value ? [value, encodeURIComponent(value)] : [];
  }))].sort((a, b) => b.length - a.length);

  return (raw: string) => {
    // Input is bounded by the task and response schemas. Redact the whole string
    // before applying any query, title or chunk limits, including UTF-16 limits.
    let text = sanitizeEvidenceText(raw, { maxBytes: Number.MAX_SAFE_INTEGER }).text;
    for (const value of values) text = text.replaceAll(value, '[REDACTED]');
    // File-mounted permits rotate independently of this redactor, including while a request is in flight.
    text = text.replace(/drp1\.[\w-]{16,}(?:\.[a-f0-9]+)?/g, '[REDACTED]');
    // Object storage links can carry credentials under vendor-specific names.
    return text.replace(/([?&](?:(?:x-(?:amz|ksc|kss)-)?(?:signature|credential|security-token)|(?:aws|kss)?accesskeyid)=)[^&#\s"']+/gi,
      '$1[REDACTED]');
  };
}

const redact = knowledgeRedactor();

/** Keep the persisted query and the provider query identical. */
export function safeKnowledgeQuery(raw: string, scrub = redact, maxChars?: number): string {
  const text = scrub(raw).slice(0, 4_000).replace(/[\uD800-\uDBFF]$/, '');
  return maxChars ? Array.from(text).slice(0, maxChars).join('') : text;
}
