// Settle wrappers: a renderer test waits for React through test-dom's settle() and
// does not write a function of its own for it.
//
// Seventy renderer tests each declared a local `settle` or `flush`, twenty-three of
// them the identical `settle({ turns: 6 })`. Each copy is a chance to get the act
// scope wrong (a bare setTimeout is a wait outside act, and its update lands after
// the DOM has gone), and a count chosen by guess per file. test-dom.ts has the
// shared one and the six-turn preset, settleChain; this holds the rest by name,
// so a new wrapper is a decision somebody wrote down here and not a copy.
//
// What it reads: every declaration under renderer/ in a *.test.ts(x) file whose
// name starts with `settle` or `flush` and whose value is a function (a function
// declaration, a method, an arrow or function expression, bare or in parentheses, as a
// variable or an object property), found in the syntax tree. A comment or a string naming one does not count, and an alias
// import (`settleChain as settle`) is not a declaration. A wrapper under another
// name (`tick`, `wait`), one wrapped in a call (`flush = wrap(() => …)`) and one in a
// helper file that is not a *.test.ts are out of its sight; the list is for the names this
// codebase has used.
//
// Each entry is `path  name`, sorted, one per line. Delete one when its file
// moves to settle() or settleChain(); never add one to make this pass without
// saying why the shared settle will not do.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import ts from "typescript";

const RENDERER = path.dirname(fileURLToPath(import.meta.url));

const LOCAL_WRAPPERS_LEFT: string[] = [
  "app/home/home-card-touch.test.tsx  flushReact",
  "app/mic-slots/mic-slots-page.test.tsx  settle",
  "app/sidebar-rail.test.tsx  settle",
  "components/caption-colors-panel.test.tsx  settle",
  "components/ui/context-menu-trigger.test.tsx  flushReact",
  "components/ui/number-input.test.tsx  flushReact",
  "editor/button-inspector.test.tsx  settleAct",
  "editor/editor-touch-lifecycle.test.tsx  flushReact",
  "editor/layout-editor-group-write-fails.test.tsx  settleAct",
  "editor/layout-editor-late-history.test.tsx  settleAct",
  "editor/layout-editor-names.test.tsx  settleAct",
  "editor/layout-editor-shelf.test.tsx  settleAct",
  "editor/layout-editor-timer.test.tsx  settleAct",
  "editor/slots-grid-board.test.tsx  settle",
  "lib/poll-transport.test.ts  flush",
  "lib/public-live.test.ts  settle",
  "lib/public-mode-api.test.ts  settle",
  "main/cue-button.test.tsx  settle",
  "main/layout-photo-follows-scale.test.tsx  settle",
  "main/plan-attachment-retry.test.tsx  flush",
  "main/servicecue-view-text-size.test.tsx  settleAll",
  "main/stage-view-presence.test.tsx  flush",
  "main/stage-view-preview-live.test.tsx  flush",
  "main/use-plan-checklist.test.tsx  settled",
  "main/video/listen-control.test.tsx  settleFake",
  "main/video/use-video-session.test.ts  flush",
  "main/video/video-object.test.tsx  settleFake",
  "main/video/whep-client.test.ts  flush",
  "settings/panels/scores-favourites-race.test.tsx  settle",
  "settings/panels/scores-teams-panel.test.tsx  settle",
  "settings/sections/baptisms/header-live-e2e.test.tsx  flush",
  "settings/sections/baptisms/header.test.tsx  flush",
  "settings/sections/baptisms/session-chart-refetch.test.tsx  flush",
  "settings/sections/baptisms/use-service-live.test.ts  flush",
  "settings/sections/cue-access-download.test.tsx  settle",
  "settings/sections/history-chart/history-chart.test.tsx  flushReact",
  "settings/sections/history-row-spl-reads.test.tsx  settle",
  "settings/sections/history-sections-chart.test.tsx  flushReact",
  "settings/sections/history-shown.test.tsx  settleReads",
  "settings/sections/history-trends-metric.test.tsx  settleOne",
  "settings/sections/messages-section.test.tsx  flush",
  "settings/sections/screen-confirms-duplicate.test.tsx  settle",
  "settings/sections/slots-preview-target.test.tsx  settle",
  "settings/sections/sound-plot-card.test.tsx  settle",
  "settings/sections/spl-lane-planned.test.tsx  flushReact",
  "settings/sections/spl-metric-toggle.test.tsx  flushReact",
  "settings/sections/spl-series-live.test.tsx  settle",
];

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(full);
    return /\.test\.tsx?$/.test(e.name) ? [full] : [];
  });
}

const WRAPPER_NAME = /^(settle|flush)/i;

/** The names of the wrapper functions a source file declares, at any depth. */
export function wrappersDeclared(source: string, fileName = "x.test.tsx"): string[] {
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const isFunction = (e: ts.Expression | undefined): boolean => {
    while (e && ts.isParenthesizedExpression(e)) e = e.expression;
    return e !== undefined && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name) && WRAPPER_NAME.test(node.name.text)) found.push(node.name.text);
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name) && WRAPPER_NAME.test(node.name.text) && isFunction(node.initializer)) {
      found.push(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

describe("a renderer test does not declare its own settle or flush", () => {
  it("reads declarations, not comments or aliases", () => {
    const src = [
      "// const settle = () => sharedSettle({ turns: 6 });",
      'const text = "async function flush() {}";',
      'import { settleChain as settle } from "../test-dom.js";',
      "const settledWeekends = [1].map((d) => d);",
      "const settle2 = () => 1;",
      "async function flushReact() {}",
      "const flushP = (async () => {}); const o = { settleM: async () => {}, flushK() {} };",
      "describe('x', () => { const settleAct = async () => {}; });",
    ].join("\n");
    assert.deepEqual(wrappersDeclared(src), ["settle2", "flushReact", "flushP", "settleM", "flushK", "settleAct"]);
  });

  it("holds exactly the wrappers listed above", () => {
    const found = testFiles(RENDERER)
      .flatMap((f) => {
        const rel = path.relative(RENDERER, f).split(path.sep).join("/");
        return wrappersDeclared(readFileSync(f, "utf8"), f).map((name) => `${rel}  ${name}`);
      })
      .sort();
    assert.deepEqual(found, [...LOCAL_WRAPPERS_LEFT]);
  });

  it("keeps the list sorted", () => {
    assert.deepEqual(LOCAL_WRAPPERS_LEFT, [...LOCAL_WRAPPERS_LEFT].sort());
  });
});
