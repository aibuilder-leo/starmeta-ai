import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { defaultGatePolicy, GatePolicy, GrowthDecisionReceipt } from '../src/rd/browser';
import { defaultGatePolicy as serverDefault, GrowthDecisionReceipt as serverReceipt } from '../src/rd';

describe('browser contract entry', () => {
  it('has no reachable node: imports and shares the server policy', () => {
    const visited = new Set<string>();
    const walk = (file: string) => {
      if (visited.has(file)) return;
      visited.add(file);
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const check = (specifier: string) => {
        expect(specifier, `${file} imports a Node module`).not.toMatch(/^node:/);
        if (specifier.startsWith('.')) walk(resolve(dirname(file), `${specifier}.ts`));
      };
      const visit = (node: ts.Node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) check(node.moduleSpecifier.text);
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) check(node.arguments[0].text);
        ts.forEachChild(node, visit);
      };
      visit(source);
    };
    walk(fileURLToPath(new URL('../src/rd/browser.ts', import.meta.url)));
    expect(visited.size).toBeGreaterThan(5);
    expect(GrowthDecisionReceipt).toBe(serverReceipt);
    expect(GatePolicy.parse(defaultGatePolicy())).toEqual(serverDefault());
  });
});
