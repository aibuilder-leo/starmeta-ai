import { sanitizeEvidenceText } from './evidence-text';
import { hiddenReviewReference, maskReviewReferences } from './review-references';

/**
 * A rejection is a request for this delivery. Only a separately labelled line
 * opts into a reusable project rule. Do not infer policy from the rest of the
 * message, quoted examples, or a partial/redacted input.
 */
export function reviewLesson(comment: string, paths?: string[]): string | undefined {
  let fence: string | undefined;
  const rules: string[] = [];
  for (const line of comment.split(/\r\n?|\n/)) {
    const delimiter = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (delimiter?.[1]?.startsWith(fence) && !delimiter[2]?.trim()) fence = undefined;
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    const match = /^项目约定\s*[:：](.*)$/u.exec(line);
    if (match) rules.push(match[1]!.trim());
  }
  const rule = rules[0];
  if (rules.length !== 1 || !rule || rule.length > 500 || !/[\p{L}\p{N}]/u.test(rule)) return;
  if (maskReviewReferences(rule).includes(hiddenReviewReference)) return;
  if (/(?:本次|这次|本轮|本版|此次|这版|当前交付)|\bT-\d+\b|\[REDACTED/iu.test(rule)) return;
  const safe = sanitizeEvidenceText(rule, { maxBytes: 2000, ...(paths ? { paths } : {}) });
  if (!safe.redacted && !safe.truncated) return safe.text;
}
