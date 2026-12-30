import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import type TS from 'typescript';

const require = createRequire(import.meta.url);

// Compare literal outcomes locally. No historical code or solution diff enters the model request.
export function swapsStateText(file: string, original: string, edited: string, expected: string[], baseline: () => string) {
  if (!/\.[cm]?[jt]sx?$/.test(file) || !expected.some(value => original.includes(value))) return false;
  const ts = require('typescript') as typeof TS;
  function outcomes(code: string) {
    const labels: string[] = [];
    function visit(node: TS.Node) {
      if (ts.isConditionalExpression(node)) {
        for (const arm of [node.whenTrue, node.whenFalse]) {
          if (ts.isStringLiteralLike(arm)) labels.push(arm.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest));
    return labels;
  }
  const before = outcomes(original);
  const after = outcomes(edited);
  if (!before.some((text, i) => expected.includes(text) && after[i] !== text)) return false;
  if (!isDeepStrictEqual([...before].sort(), after.sort())) return false;
  return isDeepStrictEqual(before, outcomes(baseline()));
}
