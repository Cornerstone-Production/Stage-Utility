// ast-scan.ts — what source code does, for a test that lists calls or comparisons
// across files. Parsed by the TypeScript parser, not grepped: a comment or a
// string that names a call is not one.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** The nearest enclosing function's name: a declaration, a method, a getter, a
 *  constructor, or the variable or property an arrow or function expression is
 *  assigned to. `<module>` outside all of them. */
function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isConstructorDeclaration(n)) return "constructor";
    if (ts.isFunctionExpression(n) || ts.isArrowFunction(n)) {
      const p = n.parent;
      if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
    }
  }
  return "<module>";
}

/** Every node of `file` that `pick` accepts, with where it is as `<file>:<function>`.
 *  `text` is the file as it is in the repo unless given. */
export function scanSource(
  file: string,
  pick: (node: ts.Node) => boolean,
  text = readFileSync(path.join(REPO, file), "utf8"),
): { node: ts.Node; at: string }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: { node: ts.Node; at: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (pick(node)) out.push({ node, at: `${file}:${enclosingName(node)}` });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The string literal at argument `index` of every call to a function or method
 *  named `callee` in `file` (`broadcast("x")` and `hub.broadcast("x")` alike, and
 *  `"x" satisfies T`). A call whose argument there is not a literal is skipped; a
 *  comment or a string naming the call is not a call. */
export function literalArgs(file: string, callee: string, index: number, text?: string): string[] {
  const out: string[] = [];
  scanSource(file, (n) => {
    if (!ts.isCallExpression(n)) return false;
    const e = n.expression;
    const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null;
    let arg = n.arguments[index];
    // `"x" satisfies typeof CHANNEL` and `("x")` are the literal still.
    while (arg && (ts.isSatisfiesExpression(arg) || ts.isAsExpression(arg) || ts.isParenthesizedExpression(arg))) arg = arg.expression;
    if (name === callee && arg && ts.isStringLiteralLike(arg)) out.push(arg.text);
    return false;
  }, text);
  return out;
}
