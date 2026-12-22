// ast-scan.ts — what source code does, for a test that lists calls or comparisons
// across files. Parsed by the TypeScript parser, not grepped: a comment or a
// string that names a call is not one. SourceProgram goes on to the type checker,
// for a scan that has to know what a name is bound to, not what it is called.

import { readdirSync, readFileSync } from "node:fs";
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

/** Every .ts under a repo-relative directory except tests, recursively, repo-relative. */
export function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(rel);
  }
  return out;
}

/**
 * The source as the type checker sees it, for a scan that must know what a name
 * is bound to rather than what it is called: `import { broadcast as send }` is
 * still broadcast, and a parameter named like a constant is not that constant.
 * Package imports are not followed, so the checker reads only this repo's files;
 * nothing here asks it for diagnostics. `files` are what a scan walks; `texts`
 * replaces files, by repo-relative path, or adds new ones to walk; `context` is
 * loaded for what it declares and not walked.
 */
export class SourceProgram {
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly files: readonly string[];

  constructor(files: readonly string[], texts: ReadonlyMap<string, string> = new Map(), context: readonly string[] = []) {
    const options: ts.CompilerOptions = {
      noLib: true,
      types: [],
      noEmit: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.Latest,
      strict: true,
    };
    const host = ts.createCompilerHost(options);
    const byPath = new Map([...texts].map(([rel, text]) => [path.join(REPO, rel), text]));
    const readFile = host.readFile.bind(host);
    host.readFile = (name) => byPath.get(name) ?? readFile(name);
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (name) => byPath.has(name) || fileExists(name);
    host.resolveModuleNameLiterals = (literals, containing, _redirect, opts) =>
      literals.map((l) => (l.text.startsWith(".") ? ts.resolveModuleName(l.text, containing, opts, host) : { resolvedModule: undefined }));
    this.files = [...new Set([...files, ...texts.keys()])];
    this.program = ts.createProgram([...this.files, ...context].map((f) => path.join(REPO, f)), options, host);
    this.checker = this.program.getTypeChecker();
  }

  /** The symbol `name` exported from `file`. Throws if there is none, so a
   *  rename fails the scan rather than emptying it. */
  exported(file: string, name: string): ts.Symbol {
    const source = this.program.getSourceFile(path.join(REPO, file));
    const symbol = source && this.checker.getSymbolAtLocation(source)?.exports?.get(ts.escapeLeadingUnderscores(name));
    if (!symbol) throw new Error(`${file} exports no ${name}`);
    return symbol;
  }

  /** The symbol declared at the top level of `file` as `name`, exported or not. */
  topLevel(file: string, name: string): ts.Symbol {
    const source = this.program.getSourceFile(path.join(REPO, file));
    const symbol = source && this.checker.getSymbolsInScope(source, ts.SymbolFlags.Value).find((s) => s.name === name && s.declarations?.some((d) => d.getSourceFile() === source));
    if (!symbol) throw new Error(`${file} declares no ${name}`);
    return symbol;
  }

  /** What an identifier refers to, through any import, export or `as` alias. */
  private resolve(node: ts.Node): ts.Symbol | undefined {
    const parent = node.parent;
    let symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node ? this.checker.getShorthandAssignmentValueSymbol(parent) : this.checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
    return symbol;
  }

  /** The one string an expression can hold, as its type says: a literal, a
   *  `const` holding one (here or imported), `"x" satisfies T`. Null for a
   *  parameter, a `let`, a template or anything else that could be more than one. */
  private literal(node: ts.Expression | undefined): string | null {
    if (!node || ts.isSpreadElement(node)) return null;
    const type = this.checker.getTypeAtLocation(node);
    return type.isStringLiteral() ? type.value : null;
  }

  private repoPath(source: ts.SourceFile): string {
    return path.relative(REPO, source.fileName);
  }

  private walk(visit: (node: ts.Node, source: ts.SourceFile) => void): void {
    for (const file of this.files) {
      const source = this.program.getSourceFile(path.join(REPO, file))!;
      const step = (node: ts.Node): void => {
        visit(node, source);
        ts.forEachChild(node, step);
      };
      step(source);
    }
  }

  /**
   * The string at argument `index` of every call to `target`, however it is
   * reached: by its own name, an `as` import, a re-export or a namespace
   * (`events.broadcast(…)`). A call whose argument there is no single string is
   * listed in `unresolved` as `<file>:<function>: <argument>`, and so is every
   * other reference to `target` (`const fire = broadcast`, `broadcast.call(…)`,
   * passing it along), as `<file>:<function>: <the expression around it>`: a call
   * made through one of those is a call the scan cannot read. So is a call made
   * through its whole module held as a value (`await import(…)`, or a namespace
   * import passed or destructured), which is listed the same way. The caller holds
   * `unresolved` to an exact list. A comment or a string naming it is not a reference.
   */
  callArgs(target: ts.Symbol, index: number): { values: string[]; unresolved: string[] } {
    const values: string[] = [];
    const unresolved: string[] = [];
    const home = target.declarations?.[0]?.getSourceFile();
    const module = home && this.checker.getSymbolAtLocation(home);
    // The module itself, held whole: `import("./broadcaster.js")`, or a namespace
    // import used as anything but `hub.name`. What is taken out of it is a new name
    // the checker cannot tie back to the target.
    const held: ts.Node[] = [];
    if (module) {
      this.walk((node, source) => {
        const isImportCall = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const arg = isImportCall ? node.arguments[0] : ts.isIdentifier(node) && !ts.isNamespaceImport(node.parent) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) ? node : undefined;
        if (!arg || this.resolve(arg) !== module) return;
        const whole = isImportCall ? node : node.parent;
        held.push(whole);
        unresolved.push(`${this.repoPath(source)}:${enclosingName(node)}: ${whole.getText()}`);
      });
    }
    for (const ref of this.references(target)) {
      // A name taken out of a held module (`const { broadcast } = hub`) is already listed with it.
      if (held.some((h) => h.getSourceFile() === ref.node.getSourceFile() && h.pos <= ref.node.pos && ref.node.end <= h.end)) continue;
      if (!ref.call) {
        unresolved.push(`${ref.at}: ${ref.around.getText()}`);
        continue;
      }
      const arg = ref.call.arguments[index];
      const value = this.literal(arg);
      if (value === null) unresolved.push(`${ref.at}: ${arg?.getText() ?? `no argument ${index}`}`);
      else values.push(value);
    }
    return { values, unresolved };
  }

  /**
   * What a node names when it is a reference by some route other than a plain
   * identifier: the key of an element access (`updater["restart"]`, or a `const`
   * holding the string), or a name destructured off an object without renaming it
   * (`const { restart } = updater`). Both take the property off the object's type;
   * the checker binds the second to the new local, which no one could tie back.
   */
  private memberNamed(node: ts.Node): { symbol: ts.Symbol | undefined; name: ts.Node } | undefined {
    if (ts.isElementAccessExpression(node)) {
      const key = this.literal(node.argumentExpression);
      return key === null ? undefined : { symbol: this.checker.getTypeAtLocation(node.expression).getProperty(key), name: node.argumentExpression };
    }
    const parent = node.parent;
    if (ts.isIdentifier(node) && ts.isBindingElement(parent) && parent.name === node && !parent.propertyName && ts.isObjectBindingPattern(parent.parent)) {
      return { symbol: this.checker.getTypeAtLocation(parent.parent).getProperty(node.text), name: node };
    }
    return undefined;
  }

  /**
   * Every reference to `target` (a function, or a class member such as a method)
   * that is not its declaration or an import or export of it, with where it is as
   * `<file>:<function>`, the call it is the callee of (if it is one) and the
   * expression around it. A reference that is not a call (`const go =
   * updater.restart`, `const { restart } = updater`) is the caller's to list too:
   * a call made through it is one the scan cannot place. A member reached by a
   * string (`updater["restart"]()`) is a reference like any other.
   *
   * Not seen, by the nature of a type checker: the object handed to a parameter
   * typed structurally (`{ restart(): unknown }`) and called there, and an element
   * access by a key that is not one string.
   */
  references(target: ts.Symbol): { node: ts.Node; at: string; called: boolean; call: ts.CallExpression | undefined; around: ts.Node }[] {
    const out: ReturnType<SourceProgram["references"]> = [];
    const declared = target.declarations?.[0];
    this.walk((visited, source) => {
      let node = visited;
      let symbol: ts.Symbol | undefined;
      let callee: ts.Node;
      const member = this.memberNamed(visited);
      if (member) {
        node = member.name;
        symbol = member.symbol;
        callee = ts.isElementAccessExpression(visited) ? visited : node;
      } else if (ts.isIdentifier(visited)) {
        symbol = this.resolve(visited);
        const parent = visited.parent;
        callee = ts.isPropertyAccessExpression(parent) && parent.name === visited ? parent : visited;
      } else return;
      // By declaration, not identity: a member read off an instance can come back
      // as a transient copy of its symbol (seen for `updater.applyUpdate`).
      if (!symbol || (symbol !== target && (!declared || symbol.declarations?.[0] !== declared))) return;
      if (target.declarations?.some((d) => ts.getNameOfDeclaration(d) === node)) return;
      if (ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent) || ts.isImportClause(node.parent)) return;
      const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : undefined;
      out.push({ node, at: `${this.repoPath(source)}:${enclosingName(node)}`, called: call !== undefined, call, around: callee.parent });
    });
    return out;
  }

  /** True when `cls` is `base` or extends it, through any number of classes. */
  private derives(cls: ts.ClassLikeDeclaration, base: ts.Symbol): boolean {
    for (let c: ts.ClassLikeDeclaration | undefined = cls, depth = 0; c && depth < 32; depth++) {
      if (c.name && this.resolve(c.name) === base) return true;
      const heritage: ts.Expression | undefined = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
      if (!heritage) return false;
      const named: ts.MemberName | undefined = ts.isIdentifier(heritage) ? heritage : ts.isPropertyAccessExpression(heritage) ? heritage.name : undefined;
      const symbol: ts.Symbol | undefined = named && this.resolve(named);
      c = symbol?.declarations?.find(ts.isClassLike);
    }
    return false;
  }

  /**
   * The string every `super(…)` and `new …(…)` passes for parameter `param` of a
   * constructor declared by `base` or a class extending it: what each subclass of
   * an integration base hands it as its channel. A subclass's own constructor
   * with no parameter of that name takes none, and is read where it calls
   * `super`. Unreadable arguments are listed as `callArgs` lists them.
   */
  constructorArgs(base: ts.Symbol, param: string): { values: string[]; unresolved: string[] } {
    const values: string[] = [];
    const unresolved: string[] = [];
    this.walk((node, source) => {
      const isSuper = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword;
      if (!isSuper && !ts.isNewExpression(node)) return;
      const declaration = this.checker.getResolvedSignature(node)?.declaration;
      if (!declaration || !ts.isConstructorDeclaration(declaration) || !this.derives(declaration.parent, base)) return;
      const index = declaration.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === param);
      if (index < 0) return;
      const arg = node.arguments?.[index];
      const value = this.literal(arg);
      if (value === null) unresolved.push(`${this.repoPath(source)}:${enclosingName(node)}: ${arg?.getText() ?? `no argument ${index}`}`);
      else values.push(value);
    });
    return { values, unresolved };
  }
}
