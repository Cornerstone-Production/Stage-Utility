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

/** `node` with any `satisfies`, `as` or parentheses around it taken off. */
function bare(node: ts.Expression): ts.Expression {
  let e = node;
  while (ts.isSatisfiesExpression(e) || ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/** Parsed source files, by repo-relative path: a resolution reads one module many times. */
const parsed = new Map<string, ts.SourceFile>();
function parse(file: string, text?: string): ts.SourceFile {
  if (text !== undefined) return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let source = parsed.get(file);
  if (!source) {
    source = ts.createSourceFile(file, readFileSync(path.join(REPO, file), "utf8"), ts.ScriptTarget.Latest, true);
    parsed.set(file, source);
  }
  return source;
}

/**
 * The string `name` holds in `source`: a top-level `const name = "…"` there, or
 * an import of it from a relative module, followed to that module's own
 * `export const`. Null for anything else (a `let`, a parameter, a computed value,
 * a package import), which the caller lists rather than skips.
 */
function constantText(source: ts.SourceFile, name: string, depth = 0): string | null {
  if (depth > 8) return null;
  for (const st of source.statements) {
    if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== name || !d.initializer) continue;
        const init = bare(d.initializer);
        if (ts.isStringLiteralLike(init)) return init.text;
        return ts.isIdentifier(init) ? constantText(source, init.text, depth + 1) : null;
      }
    }
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith(".")) {
      const bindings = st.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const spec = bindings.elements.find((e) => e.name.text === name);
      if (!spec) continue;
      const from = path.join(path.dirname(source.fileName), st.moduleSpecifier.text).replace(/\.js$/, ".ts");
      return constantText(parse(from), (spec.propertyName ?? spec.name).text, depth + 1);
    }
  }
  return null;
}

/**
 * The string at argument `index` of every call to a function or method named
 * `callee` in `file` (`broadcast("x")` and `hub.broadcast("x")` alike, and
 * `"x" satisfies T`), with a constant read through to its string: a
 * `const X = "x"` in the file, or one imported from a relative module.
 * `unresolved` is every call whose argument there is none of those, as
 * `<file>:<function>: <argument>`, for the caller to hold to an exact list: a
 * call skipped is a channel the scan cannot see. A comment or a string naming
 * the call is not a call. `text` is the file as it is in the repo unless given.
 */
export function stringArgs(file: string, callee: string, index: number, text?: string): { values: string[]; unresolved: string[] } {
  const source = parse(file, text);
  const values: string[] = [];
  const unresolved: string[] = [];
  scanSource(file, (n) => {
    if (!ts.isCallExpression(n)) return false;
    const e = n.expression;
    const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null;
    const raw = n.arguments[index];
    if (name !== callee || !raw) return false;
    const arg = bare(raw);
    const value = ts.isStringLiteralLike(arg) ? arg.text : ts.isIdentifier(arg) ? constantText(source, arg.text) : null;
    if (value === null) return true;
    values.push(value);
    return false;
  }, source.getFullText()).forEach(({ node, at }) => {
    unresolved.push(`${at}: ${(node as ts.CallExpression).arguments[index]!.getText()}`);
  });
  return { values, unresolved };
}
