export const hiddenReviewReference = '[引用已隐藏]';

/** Process links before package names, including URLs used as dependency specifiers.
 * Preserve the scoped name and its version separator. Leave the range as plain text
 * so spaces, comparisons and || survive without treating later mentions as a tag. */
export function maskReviewReferences(text: string): string {
  // A full stop following a URL starts a new requirement. Accept an ideographic
  // domain separator inside the host when an explicit path follows it.
  const withoutLinks = text.replace(
    /!?\[[^\]\n]*\]\([^)\n]*\)|(?:[a-z][\w+.-]*:\/\/|\/\/(?=[\p{L}\p{M}\p{N}_-]+[.。．:/?#]|\[[\da-f:]+\]))(?:[\p{L}\p{M}\p{N}_-]+(?:。[\p{L}\p{M}\p{N}_-]+)+\/)?[^\s，。；、：！？）】]+/giu,
    hiddenReviewReference);
  return withoutLinks.replace(
    /(?<![\w.+-])(@[\w.-]+\/[\w.-]+(?:@(?=['"]?[\w~^.*+<>=-]))?|@(?:-[a-z]+-)?keyframes(?=\s+[\p{L}_-]))|[\w.+-]*[@＠](?=[\p{L}\p{M}\p{N}\p{So}_.-])[^\s，。；、：！？）】]*/gu,
    (_match, literal?: string) => literal ?? hiddenReviewReference);
}
