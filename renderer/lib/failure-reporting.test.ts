// A failure the operator is told about must also reach /log.
//
// A toast is gone in four seconds, and nothing forwards the browser's console to
// the server (client-log.ts), so a `toast.error(errorMessage(err))` with no
// logging beside it is a failure with no evidence the next morning. Every such
// file reports through the shared reporter (report-failure.ts, client-log.ts,
// optimistic.ts's writers, useFailedReads), or is on the sorted list below.
//
// The scan is syntactic and walks the parsed tree: a comment or a string that
// names `logFailure` satisfies nothing, only a CALL does. Each toast of a caught
// error is held to its own catch: it must sit in a `catch` block, or a function
// passed to `.catch(...)` / the second argument of `.then(...)`, that itself calls
// a logging helper. One logged catch cannot cover a neighbour, which is how a file
// with a dozen reporting catches still toasted one failure the log never heard
// about. A toast outside any catch (a reporter's own body, a branch on a returned
// error) cannot be tied to one, so for it the file merely has to log somewhere.
//
// The list is the debt: each entry is a file this refactor could not touch, with
// the reason beside it. Shrink it; never add to it without saying why.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import ts from "typescript";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RENDERER = path.resolve(HERE, "..");

/** Calls that put a failure on /log. `fail` is useFailedReads'. */
const LOGGING_CALLS = new Set(["logFailure", "logReadFailure", "logToServer", "reportFailure", "reportWrite", "fail", "writeTo", "writeOptimistic"]);

/** Sorted, one file per line. Why each is here is in the report that added this. */
const NOT_YET_LOGGING = [
  "app/mic-slots/saved-layouts.tsx", // mic-slots is held by another branch
  "app/mic-slots/use-mic-slots.ts", // mic-slots is held by another branch
  "components/integrations-panel.tsx", // held by another branch; console.error only
  "settings/sections/advanced-section.tsx", // some catches toast with no log line; found when the scan went per toast
  "settings/sections/rule-editor-dialog.tsx", // a catch toasts with no log line; found when the scan went per toast
  "settings/sections/service-history-section.tsx", // some catches toast with no log line; found when the scan went per toast
];

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(full));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

const calleeName = (call: ts.CallExpression): string | null => {
  const f = call.expression;
  if (ts.isIdentifier(f)) return f.text;
  if (ts.isPropertyAccessExpression(f)) return `${ts.isIdentifier(f.expression) ? f.expression.text : ""}.${f.name.text}`;
  return null;
};

const CATCH_HANDLER_ARG = { catch: 0, then: 1 } as const;

/** The block a caught failure is handled in, when `n` opens one. */
function catchScope(n: ts.Node): ts.Node | null {
  if (ts.isCatchClause(n)) return n.block;
  if (!ts.isArrowFunction(n) && !ts.isFunctionExpression(n)) return null;
  const call = n.parent;
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null;
  const method = call.expression.name.text;
  return (method === "catch" || method === "then") && call.arguments.indexOf(n) === CATCH_HANDLER_ARG[method] ? n : null;
}

function containsCall(node: ts.Node, matches: (name: string) => boolean): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name !== null && matches(name)) found = true;
    }
    if (!found) ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

const logs = (node: ts.Node) => containsCall(node, (name) => LOGGING_CALLS.has(name));

/** The 1-based line of each caught-error toast with no logging call beside it. */
function unloggedToasts(source: string): number[] {
  const sf = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const fileLogs = logs(sf);
  const lines: number[] = [];
  const visit = (n: ts.Node, scope: ts.Node | null): void => {
    const here = catchScope(n) ?? scope;
    if (ts.isCallExpression(n) && calleeName(n) === "toast.error" && n.arguments.some((a) => containsCall(a, (name) => name === "errorMessage"))) {
      if (!(here ? logs(here) : fileLogs)) lines.push(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    }
    ts.forEachChild(n, (c) => visit(c, here));
  };
  visit(sf, null);
  return lines;
}

describe("renderer failures reach /log", () => {
  it("the scan tells a call from prose, and one toast from its neighbour's log line", () => {
    assert.deepEqual(unloggedToasts('// logFailure("x")\nconst s = "reportFailure(";\ntoast.error(`no: ${errorMessage(e)}`);'), [3]);
    assert.deepEqual(unloggedToasts("toast.error(`no: ${errorMessage(e)}`);\nlogFailure(\"x\", \"y\", e);"), []);
    assert.deepEqual(unloggedToasts('toast.error("Pick a file first.");'), []);
    // The file logs, and so does the first catch: the second and third toasts are still silent.
    const several = [
      "async function a() { try { await x(); } catch (e) { toast.error(`a: ${errorMessage(e)}`); logFailure('t', 'a', e); } }",
      "async function b() { try { await x(); } catch (e) { toast.error(`b: ${errorMessage(e)}`); } }",
      "void x().catch((e) => toast.error(`c: ${errorMessage(e)}`));",
      "void x().then(() => 1, (e) => { toast.error(`d: ${errorMessage(e)}`); logToServer('t', 'd'); });",
    ].join("\n");
    assert.deepEqual(unloggedToasts(several), [2, 3]);
  });

  it("every toast of a caught error is logged in its own catch, but the files named here", () => {
    const silent = walkFiles(RENDERER)
      .filter((f) => unloggedToasts(fs.readFileSync(f, "utf8")).length > 0)
      .map((f) => path.relative(RENDERER, f).split(path.sep).join("/"))
      .sort();
    assert.deepEqual(silent, NOT_YET_LOGGING);
  });
});
