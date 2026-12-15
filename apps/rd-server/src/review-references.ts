export const hiddenReviewReference = '[引用已隐藏]';

/** Process links before package names, including URLs used as dependency specifiers.
 * Preserve the scoped name and its version separator. Leave the range as plain text
 * so spaces, comparisons and || survive without treating later mentions as a tag. */
export function maskReviewReferences(text: string): string {
  const withoutLinks = text.replace(
    /!?\[[^\]\n]*\]\([^)\n]*\)|(?:[a-z][\w+.-]*:\/\/|\/\/(?=[\p{L}\p{M}\p{N}_-]+[.。．:/?#]|\[[\da-f:]+\]))[^\s，；、：]+/giu,
    hiddenReviewReference);
  return withoutLinks.replace(
    /(?<![\w.+-])(@[\w.-]+\/[\w.-]+(?:@(?=['"]?[\w~^.*+<>=-]))?)|[\w.+-]*[@＠](?=[\p{L}\p{M}\p{N}\p{So}_.-])[^\s，。；、：]*/gu,
    (_match, packageName?: string) => packageName ?? hiddenReviewReference);
}
