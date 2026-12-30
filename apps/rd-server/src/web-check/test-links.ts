import { createRequire } from 'node:module';
import { posix } from 'node:path';
import type TS from 'typescript';
import type { ProductFact } from '@starmeta-ai/contracts/rd';

const require = createRequire(import.meta.url);
const moduleName = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, '');

// Bind one test file in memory. Never resolve imports, load a repository config or execute its code.
export function linkPageTests(facts: ProductFact[], file: string, text: string, plain: (s: string) => boolean) {
  if (!facts.some(f => !f.test && text.includes(f.title))) return;
  const ts = require('typescript') as typeof TS;
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports = new Map<TS.Identifier, ProductFact>();
  function bind(path: string, name: string, local: TS.Identifier) {
    if (!path.startsWith('.')) return;
    const target = moduleName(posix.join(posix.dirname(file), path));
    const match = facts.find(f => f.title === name && moduleName(f.file) === target);
    if (match && !match.test) imports.set(local, match);
  }
  for (const stmt of tree.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && !stmt.importClause?.isTypeOnly) {
      const clause = stmt.importClause;
      if (clause?.name) bind(stmt.moduleSpecifier.text, clause.name.text, clause.name);
      const named = clause?.namedBindings;
      if (named && ts.isNamedImports(named)) for (const e of named.elements)
        if (!e.isTypeOnly) bind(stmt.moduleSpecifier.text, (e.propertyName ?? e.name).text, e.name);
    }
    if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) {
      const init = d.initializer;
      if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || init.expression.text !== 'require') continue;
      const path = init.arguments[0];
      if (!path || !ts.isStringLiteral(path) || !ts.isObjectBindingPattern(d.name)) continue;
      for (const e of d.name.elements) if (ts.isIdentifier(e.name) && !e.dotDotDotToken)
        bind(path.text, e.propertyName?.getText(tree) ?? e.name.text, e.name);
    }
  }
  if (!imports.size) return;
  const program = ts.createProgram([file], { allowJs: true, noResolve: true, noLib: true, types: [] }, {
    getSourceFile: f => f === file ? tree : undefined, fileExists: f => f === file, readFile: f => f === file ? text : undefined,
    getCurrentDirectory: () => '', getDefaultLibFileName: () => '', getCanonicalFileName: f => f,
    useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', writeFile() {},
  });
  if (program.getSyntacticDiagnostics(tree).length) return;
  const checker = program.getTypeChecker();
  const symbols = new Map<TS.Symbol, ProductFact>();
  for (const [id, fact] of imports) {
    const symbol = checker.getSymbolAtLocation(id);
    if (symbol) symbols.set(symbol, fact);
  }
  // Many suites mount a page through a local harness. Follow one explicit call only.
  const visited = new Set<TS.FunctionDeclaration>();
  function visit(node: TS.Node, test?: ProductFact['test']) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(it|test)$/.test(node.expression.text)) {
      const title = node.arguments[0], body = node.arguments.at(-1);
      if (title && ts.isStringLiteral(title) && title.text.trim() && plain(title.text) && body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))) {
        const line = tree.getLineAndCharacterOfPosition(title.getStart(tree)).line + 1;
        visit(body.body, { file, line, title: title.text, basis: 'symbol' });
      }
      return;
    }
    if (test && ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const fact = symbol && symbols.get(symbol);
      if (fact && !fact.test) fact.test = test;
      const helper = symbol?.valueDeclaration;
      if (test.basis === 'symbol' && ts.isCallExpression(node.parent) && node.parent.expression === node &&
        helper && ts.isFunctionDeclaration(helper) && helper.parent === tree && helper.body && !visited.has(helper)) {
        visited.add(helper);
        visit(helper.body, { ...test, basis: 'helper' });
      }
    }
    ts.forEachChild(node, child => visit(child, test));
  }
  visit(tree);
}
