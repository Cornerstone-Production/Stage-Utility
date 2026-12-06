// canonical-modules.test.ts — the "Canonical modules" table in docs/contributing.md names
// real modules and real exports.
//
// The table is how a contributor finds the one home of a job before writing a second.
// A module renamed or a function moved leaves a row that sends the next reader to a file
// that is not there, or to a name it does not export, and nothing else reads the table.
// So each row is held to the code: the module file exists, and every identifier in the
// Call column is something that module declares and exports, read from its syntax tree
// (a name in a comment or a string does not count). A backticked word in the Call column
// that is not an identifier (`/log`) is prose and is skipped. A module re-exporting with
// `export *` is not followed: name the module that declares the thing.
//
// The table also says it is sorted by module path, one row per module, and holds
// that here, since two changes adding a row only merge cleanly while it is true.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Row {
  module: string;
  calls: string[];
}

/** The rows of the table under the "### Canonical modules" heading. */
export function tableRows(markdown: string): Row[] {
  const start = markdown.indexOf("### Canonical modules");
  assert.ok(start >= 0, "docs/contributing.md has no '### Canonical modules' heading");
  const rest = markdown.slice(start + 1);
  const end = rest.search(/\n##+ /);
  const section = rest.slice(0, end === -1 ? undefined : end);
  const rows: Row[] = [];
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    // "| module | answers | call |" splits to ["", module, answers, call, ""].
    const module = /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1];
    if (cells.length !== 5 || !module) continue;
    const calls = [...(cells[3] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]!).filter((t) => /^[A-Za-z_$][\w$]*$/.test(t));
    rows.push({ module, calls });
  }
  return rows;
}

/** What a source file exports by name: its own declarations and its `export { a, b as c }` lists. */
export function exportedNames(source: string, fileName: string): Set<string> {
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Set<string>();
  const exported = (node: ts.Node): boolean => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const node of tree.statements) {
    if (ts.isVariableStatement(node) && exported(node)) {
      for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && exported(node) && node.name) {
      names.add(node.name.text);
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) names.add(el.name.text);
    }
  }
  return names;
}

const TABLE = tableRows(readFileSync(path.join(ROOT, "docs", "contributing.md"), "utf8"));

describe("the Canonical modules table in docs/contributing.md", () => {
  it("has rows to check, and reads the cases the checker is built for", () => {
    assert.ok(TABLE.length > 30, `read ${TABLE.length} rows`);
    assert.deepEqual(
      tableRows("### Canonical modules\n\n| Module | Answers | Call |\n|---|---|---|\n| `a/b.ts` | x | `f`, `g` (not `h:mm`); `/log` |\n\n## Next\n| `c/d.ts` | y | `z` |"),
      [{ module: "a/b.ts", calls: ["f", "g"] }],
    );
    assert.deepEqual([...exportedNames('export function f() {}\nconst g = 1;\nexport { g, g as h };\n// export const nope = 1;\nexport const k = "export const no = 2";', "x.ts")].sort(), ["f", "g", "h", "k"]);
  });

  it("is sorted by module path, one row per module", () => {
    const paths = TABLE.map((r) => r.module);
    assert.deepEqual(paths, [...paths].sort());
    assert.deepEqual(paths, [...new Set(paths)]);
  });

  it("names modules that exist and calls they export", () => {
    const problems: string[] = [];
    for (const { module, calls } of TABLE) {
      let source: string;
      try {
        source = readFileSync(path.join(ROOT, module), "utf8");
      } catch {
        problems.push(`${module}: no such file`);
        continue;
      }
      const have = exportedNames(source, module);
      for (const call of calls) if (!have.has(call)) problems.push(`${module}: does not export ${call}`);
    }
    assert.deepEqual(problems, []);
  });
});
