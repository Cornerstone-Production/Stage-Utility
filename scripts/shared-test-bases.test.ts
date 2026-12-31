// A test starts from the shared bases (docs/contributing.md, "Shared test bases") and
// does not write a second one by hand.
//
// More than three hundred test files stood in for the network themselves, nearly
// all differently, and most answered a URL they never thought of with a quiet 200, so a
// wrong or missing route could not turn them red. Eighty-two wrote out a History record's
// identity, many of them cast past the type that would have named a missing field. About
// four hundred took the console over at the levels each had thought of, and a line at any
// other was seen by nobody. Thirty moved Date.now by hand, and some never put it back. A
// hundred and thirty gave the page an EventSource of their own, most of them one that
// delivers nothing, and two did not have the CLOSED that api.ts reads off the real one. Fifty-odd gave elements a
// size by hand, mostly one that stayed on the prototype for good, and twenty-two wrote a
// ResizeObserver of their own.
// BASES below is one entry per base: what doing its job by hand looks like, the module to
// use instead, and the files that still do. A file not on the list fails, and so does a
// line no longer needed.
//
// It reads the syntax tree, so a comment or a string naming the shape neither trips it
// nor satisfies it. It follows a name declared as the global (`const g = globalThis as
// …`), not one handed to a function or read back off an object, it takes a
// provider given another name for one used by hand, and it does not see a temporary folder
// made under a fixed name.
//
// It reads the tests' helpers too: every file in a fixtures folder, and every other one
// that only tests import. One helper that replaced fetch served 17 test files unseen. It
// does not see one outside a fixtures folder that nothing imports, or the app imports too.
//
// `byHand` only shrinks: delete a file's line when it moves to the base. Never add one.
// `exceptions` is for a file the base can never serve, with the reason.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

import { REPO, scanSource } from "../main/services/fixtures/ast-scan.js";
import { buildImportGraph } from "./affected-tests.js";
import { isTestFile } from "./run-tests.js";

interface Base {
  name: string;
  /** What to use instead. */
  use: string;
  /** What every by-hand copy contains, so that a file without it is not parsed. */
  word: string | RegExp;
  /** Does this file do the base's job by hand? */
  byHandIn: (file: string, text: string) => boolean;
  byHand: string[];
  exceptions: Record<string, string>;
}

/** The expression inside casts, `!` and parentheses. */
function bare(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

const GLOBALS = ["global", "globalThis", "self", "window"];

/** The member a property or element access names: `X` of `a.X` and of `a["X"]`. */
const nameOf = (e: ts.Expression): string | undefined => (ts.isPropertyAccessExpression(e) ? e.name.text : ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : undefined);

/** Does an object literal give a value for `name`? */
const gives = (given: ts.Expression, name: string): boolean => ts.isObjectLiteralExpression(given) && given.properties.some((p) => p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name);

/** Does the file replace the global `name`: an assignment to it, `mock.method` or `property`,
 *  `Object.defineProperty` or `Object.assign`, on the global or a name declared as it?
 *  With `anyMember`, does it replace a member of the global, whichever, instead? */
function replacesGlobal(name: string, file: string, text: string, anyMember = false, isBase: (given: ts.Expression) => boolean = () => false): boolean {
  const owners = new Set(anyMember ? [name] : GLOBALS);
  const isOwner = (e: ts.Expression | undefined): boolean => {
    const b = e && bare(e);
    if (b === undefined) return false;
    if (ts.isIdentifier(b)) return owners.has(b.text);
    // `globalThis.console` is console.
    if (!anyMember || nameOf(b) !== name) return false;
    const holder = bare((b as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
    return ts.isIdentifier(holder) && GLOBALS.includes(holder.text);
  };
  const isName = (e: ts.Node | undefined): boolean => anyMember || (e !== undefined && ts.isStringLiteralLike(e) && e.text === name);
  const isTarget = (e: ts.Expression): boolean => {
    const b = bare(e);
    return (ts.isPropertyAccessExpression(b) || ts.isElementAccessExpression(b)) && isOwner(b.expression) && (anyMember || nameOf(b) === name);
  };
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isOwner(node.initializer)) owners.add(node.name.text);
        if (ts.isBinaryExpression(node)) return node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isTarget(node.left) && !isBase(node.right);
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || !isOwner(node.arguments[0])) return false;
        const given = node.arguments[1];
        if (["defineProperty", "method", "property"].includes(node.expression.name.text)) return isName(given) && !(node.arguments[2] && isBase(node.arguments[2]));
        if (node.expression.name.text !== "assign" || given === undefined) return false;
        return anyMember || gives(given, name);
      },
      text,
    ).length > 0
  );
}

const EVENT_SOURCE_BASE = /(^|\/)fake-event-source(\.js)?$/;
const RESIZE_OBSERVER_BASE = /(^|\/)fake-resize-observer(\.js)?$/;

/** Is this what a test hands the global `member` without writing a stand-in: the `fake`
 *  it imported from the base file `from`, a descriptor or value read back off the global to
 *  put it back after, or a descriptor whose `value` is one of those? */
function sharedStandIn(member: string, fake: string, from: RegExp): (given: ts.Expression) => boolean {
  const isShared = (given: ts.Expression): boolean => {
    const e = bare(given);
    if (ts.isObjectLiteralExpression(e)) {
      const value = e.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "value");
      return value !== undefined && isShared(value.initializer);
    }
    if (!ts.isIdentifier(e)) return false;
    let found = false;
    const visit = (n: ts.Node): void => {
      if (ts.isImportSpecifier(n) && n.name.text === e.text) {
        found ||= (n.propertyName ?? n.name).text === fake && from.test((n.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text);
      } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === e.text && n.initializer) {
        // `const real = g.EventSource` and `getOwnPropertyDescriptor(g, "EventSource")`: put back after.
        const init = bare(n.initializer);
        found ||= nameOf(init) === member || (ts.isCallExpression(init) && lastName(init.expression) === "getOwnPropertyDescriptor");
      } else if (ts.isBindingElement(n) && ts.isIdentifier(n.name) && n.name.text === e.text && (n.propertyName ?? n.name).getText() === fake) {
        const imported = n.parent.parent.kind === ts.SyntaxKind.VariableDeclaration ? (n.parent.parent as ts.VariableDeclaration).initializer : undefined;
        const call = imported && bare(ts.isAwaitExpression(imported) ? imported.expression : imported);
        found ||= !!call && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(call.arguments[0]) && from.test(call.arguments[0].text);
      }
      ts.forEachChild(n, visit);
    };
    visit(e.getSourceFile());
    return found;
  };
  return isShared;
}

const isSharedStream = sharedStandIn("EventSource", "FakeEventSource", EVENT_SOURCE_BASE);
const isSharedObserver = sharedStandIn("ResizeObserver", "FakeResizeObserver", RESIZE_OBSERVER_BASE);

/** Does the file give the page an EventSource of its own, not the shared one? */
function standsInForStream(file: string, text: string): boolean {
  return replacesGlobal("EventSource", file, text, false, isSharedStream);
}

/** Does the file give the page a ResizeObserver of its own, not the shared one, or take
 *  the page's away? Putting back one read off the global is not either. */
function standsInForObserver(file: string, text: string): boolean {
  const own = (node: ts.Node): boolean =>
    (ts.isDeleteExpression(node) && nameOf(bare(node.expression)) === "ResizeObserver") ||
    (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "setProperty" && isSetPropertyOf(node, new Set(["ResizeObserver"])));
  return replacesGlobal("ResizeObserver", file, text, false, isSharedObserver) || scanSource(file, own, text).length > 0;
}

/** `setProperty(target, "name", …)`, the bases' own put-back (layered-property.ts), handed one of `names`. */
const isSetPropertyOf = (call: ts.CallExpression, names: ReadonlySet<string>): boolean => ts.isStringLiteralLike(call.arguments[1] ?? call) && names.has((call.arguments[1] as ts.StringLiteral).text);

const SIZE_NAMES = new Set(["getBoundingClientRect", "clientWidth", "clientHeight", "offsetWidth", "offsetHeight", "scrollWidth", "scrollHeight"]);
const SIZE_WORD = /getBoundingClientRect|(client|offset|scroll)(Width|Height)/;

/** Does the file give an element a size of its own: assign a size property or a method that
 *  measures, define one (`Object.defineProperty`), or `mock.method` or `mock.property` one,
 *  on a prototype or on an element? A name held in a variable counts when the file names a size
 *  as a string or as a field, as in a loop over `["offsetHeight", "offsetWidth"]` or `Object.keys({ offsetHeight: h })`. Reading a size
 *  is not, and nor is an object literal that has one for a field. */
function sizesByHand(file: string, text: string): boolean {
  const named = scanSource(file, (n) => (ts.isStringLiteralLike(n) && SIZE_NAMES.has(n.text)) || ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n)) && ts.isIdentifier(n.name) && SIZE_NAMES.has(n.name.text)), text).length > 0;
  // `Object.defineProperty(window, name, …)` puts a stand-in on the page's window, not on an element.
  const isSize = (e: ts.Expression | undefined, on: ts.Expression | undefined): boolean =>
    e !== undefined && ((ts.isStringLiteralLike(e) && SIZE_NAMES.has(e.text)) || (named && !ts.isStringLiteralLike(e) && !(on !== undefined && ts.isIdentifier(on) && GLOBALS.includes(on.text))));
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isBinaryExpression(node)) return node.operatorToken.kind === ts.SyntaxKind.EqualsToken && SIZE_NAMES.has(nameOf(bare(node.left)) ?? "");
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "setProperty") return isSetPropertyOf(node, SIZE_NAMES);
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
        return ["defineProperty", "method", "property"].includes(node.expression.name.text) && isSize(node.arguments[1], node.arguments[0]);
      },
      text,
    ).length > 0
  );
}

/** Does the file replace the console, or a method of it? */
function recordsConsole(file: string, text: string): boolean {
  return replacesGlobal("console", file, text, true) || replacesGlobal("console", file, text);
}

const IDENTITY = ["serviceKey", "serviceTypeId", "planId", "planTitle", "serviceDate"];
const RECORD_BUILDERS = ["attendanceRecord", "splRecord", "timelineRecord"];

/** Does the file write out a history record: an object literal naming every field that
 *  says which service it is? One handed to a builder as its overrides is not one. It does
 *  not see one put together from two literals, one with a field left out, or a baptism
 *  session, which has no such set of fields to know it by. */
function writesRecord(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (!ts.isObjectLiteralExpression(node)) return false;
        const call = node.parent;
        if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && RECORD_BUILDERS.includes(call.expression.text)) return false;
        const names = node.properties.map((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : ""));
        return IDENTITY.every((field) => names.includes(field));
      },
      text,
    ).length > 0
  );
}

const PROVIDERS = new Set(["ConfirmHost", "HistoryShownProvider", "QueryClientProvider", "Toaster", "TooltipProvider"]);

/** The last part of a name: `X`, or the `X` of `a.b.X`. */
const lastName = (e: ts.Node): string => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "");

/** Does the file make a QueryClient, or use one of the app's providers: as a tag, or
 *  handed to createElement or a `wrapper`, or given another name? Importing one under its
 *  own name is not using it, and nor is a type. */
function wrapsByHand(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isNewExpression(node)) return lastName(node.expression) === "QueryClient";
        if (!ts.isIdentifier(node)) return false;
        const { parent } = node;
        if (ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) {
          const typeOnly = ts.isImportSpecifier(parent) && (parent.isTypeOnly || parent.parent.parent.isTypeOnly);
          return !typeOnly && parent.propertyName === node && (node.text === "QueryClient" || PROVIDERS.has(node.text));
        }
        return PROVIDERS.has(node.text) && !ts.isTypeQueryNode(parent);
      },
      text,
    ).length > 0
  );
}

const MKDTEMP = /^mkdtemp(Disposable)?(Sync)?$/;
const DATA_DIR = "STAGE_UTILITY_DATA";

/** Does the file make a temporary folder: use mkdtemp or mkdtempSync, off any module,
 *  under any name, or handed to something else? Importing one under its own name is not
 *  using it, and nor is a stand-in's own member of that name. */
function makesFolder(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isElementAccessExpression(node)) return MKDTEMP.test(nameOf(node) ?? "");
        if (!ts.isIdentifier(node) || !MKDTEMP.test(node.text)) return false;
        const { parent } = node;
        if (ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) return parent.propertyName === node;
        return !((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node);
      },
      text,
    ).length > 0
  );
}

/** Does the file set STAGE_UTILITY_DATA for its own process? In an environment handed to a
 *  child it is the child's, and taking it out is not setting it. */
function setsDataDir(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isBinaryExpression(node)) return node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && nameOf(bare(node.left)) === DATA_DIR;
        if (!ts.isCallExpression(node)) return false;
        const [target, given] = node.arguments;
        if (target === undefined || given === undefined || nameOf(bare(target)) !== "env") return false;
        return gives(given, DATA_DIR) || (ts.isStringLiteralLike(given) && given.text === DATA_DIR);
      },
      text,
    ).length > 0
  );
}

/** Does the file replace the clock: `Date`, `Date.now` or another member of it, for good or
 *  through `mock.method`, which moves Date.now and leaves `new Date()` at the real time? */
function replacesClock(file: string, text: string): boolean {
  return replacesGlobal("Date", file, text, true) || replacesGlobal("Date", file, text);
}

/** Does the file write a program: a writeFile whose `mode` lets it be run? It does not see
 *  one made runnable by a chmod of its own, which looks the same as one of a folder. */
function writesProgram(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (!ts.isCallExpression(node) || !/^writeFile(Sync)?$/.test(lastName(node.expression))) return false;
        const options = node.arguments[2];
        if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
        return options.properties.some((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "mode" && ts.isNumericLiteral(p.initializer) && (Number(p.initializer.text) & 0o111) !== 0);
      },
      text,
    ).length > 0
  );
}

const BASES: Base[] = [
  {
    name: "a history record",
    use: "the builders in main/services/fixtures/history-records.ts",
    word: "planTitle",
    byHandIn: writesRecord,
    byHand: [],
    exceptions: {
      "main/services/fixtures/history-records.ts": "the base itself",
      "main/services/fixtures/publish-source.ts": "every value in it that must not be published is a marker the ServiceCue tests look for, and one a builder filled in would carry none",
      "scripts/docs-screenshots/seed/history.ts": "the docs screenshots' demo history, not a test's",
    },
  },
  {
    name: "the network",
    use: "fakeNetwork in main/services/fixtures/fake-network.ts",
    word: "fetch",
    byHandIn: (file, text) => replacesGlobal("fetch", file, text),
    byHand: [],
    exceptions: {
      "main/services/fixtures/fake-network.ts": "the base itself",
      "main/services/servicecue-publisher.test.ts": "publishes to a real socket on a new port for each test, and counts the real requests on their way to it",
      "renderer/lib/api-channels.test.ts": "calls every channel there is and answers all of their URLs alike: hundreds of paths, none of them the point",
    },
  },
  {
    name: "the app's providers",
    use: "appProviders in renderer/test-fixtures/app-providers.tsx",
    word: /QueryClient|ConfirmHost|HistoryShownProvider|Toaster|TooltipProvider/,
    byHandIn: wrapsByHand,
    byHand: [],
    exceptions: {
      "renderer/components/ui/confirm-dialog.test.tsx": "the test of ConfirmHost itself",
      "renderer/components/ui/toast.test.tsx": "the test of the Toaster itself",
      "renderer/components/ui/tooltip.test.tsx": "about TooltipProvider itself, and what a Tooltip does without it",
      "renderer/lib/optimistic.test.ts": "about writes to a QueryClient, with no page and no DOM",
      "renderer/main/use-stage-state.test.tsx": "about handing the stage state from one client to another",
      "renderer/test-fixtures/app-providers.tsx": "the base itself",
    },
  },
  {
    name: "the console record",
    use: "recordConsole in main/services/fixtures/console-record.ts",
    word: "console",
    byHandIn: recordsConsole,
    byHand: [],
    exceptions: {
      "main/services/fixtures/console-record.test.ts": "the base's own test: it puts a console of its own under the recorder",
      "main/services/fixtures/console-record.ts": "the base itself",
      "main/services/fixtures/shutdown-child.ts": "a process of its own, with no test in it",
      "main/services/fixtures/xlsx-probe.ts": "a process of its own, with no test in it",
      "renderer/test-dom.test.ts": "the test of installDom's own watcher: its stand-in keeps an act warning from the file's own watcher, and the recorder passes every line on",
      "renderer/test-dom.ts": "watches for React's act warnings and passes every line on",
    },
  },
  {
    name: "the live stream",
    use: "FakeEventSource in renderer/test-fixtures/fake-event-source.ts",
    word: "EventSource",
    byHandIn: standsInForStream,
    byHand: [
      "renderer/lib/sse-shared-worker.test.ts",
      "renderer/main/use-stage-state.test.tsx",
      "renderer/test-dom.test.ts",
      "renderer/test-dom.ts",
    ],
    exceptions: {},
  },
  {
    name: "an element's size",
    use: "stubSizes (or boxOf, for one element) in renderer/test-fixtures/element-size.ts",
    word: SIZE_WORD,
    byHandIn: sizesByHand,
    byHand: [
      "renderer/main/video/video-object.test.tsx",
      "renderer/settings/sections/stageplots-edit.test.tsx",
    ],
    exceptions: {},
  },
  {
    name: "the page's ResizeObserver",
    use: "FakeResizeObserver in renderer/test-fixtures/fake-resize-observer.ts",
    word: "ResizeObserver",
    byHandIn: standsInForObserver,
    byHand: [
    ],
    exceptions: {},
  },
  {
    name: "a temporary folder",
    use: "scratchDir in main/services/fixtures/scratch-dir.ts, or tempDataDir beside it for STAGE_UTILITY_DATA",
    word: /mkdtemp|STAGE_UTILITY_DATA/,
    byHandIn: (file, text) => makesFolder(file, text) || setsDataDir(file, text),
    byHand: [
    ],
    exceptions: {
      "main/services/data-store.test.ts": "its data folder must not exist yet, so that a first save makes it; tempDataDir makes it",
      "main/services/fixtures/scratch-dir.ts": "the base itself",
      "main/services/fixtures/temp-data-dir.ts": "tempDataDir itself",
      "main/services/shutdown.test.ts": "starts again, in its own process, on the data folder of a server it stopped",
      "scripts/bundle-server.ts": "the release build, not a test's",
      "scripts/docs-screenshots/run.ts": "the docs screenshots' run, not a test's",
    },
  },
  {
    name: "the clock",
    use: "t.mock.timers.enable({ apis: [\"Date\"], now }), which moves `new Date()` too and is put back when the test ends",
    word: "Date",
    byHandIn: replacesClock,
    byHand: [],
    exceptions: {
      "main/services/archive/rebuild-baptism-roundtrip.test.ts": "its clock is later on every reading, and the mocked one stands still between ticks",
      "main/services/messages-service.test.ts": "it sets the wall clock back while the timers run on, and the mocked timers run on the mocked clock",
      "renderer/main/stage-view-presence.test.tsx": "it moves the wall clock without the timers, and the mocked timers run on the mocked clock",
    },
  },
  {
    name: "a program a script runs",
    use: "writeShim in main/services/fixtures/write-shim.ts",
    word: "mode",
    byHandIn: writesProgram,
    byHand: [
    ],
    exceptions: {
      "main/services/fixtures/launchctl-stub.ts": "refusingLaunchctl writes the launchctl every test process shares, into a folder that is never removed; writeShim removes a file before it writes one, and a process running launchctl in that gap would find the real one",
    },
  },
];

// ── An http server, and a port nothing answers on ────────────────────────────
//
// One block, here and not in the list above, so that it merges beside the bases others add.
// It follows what `createServer` is bound to: `http.createServer`, `createServer` imported
// from node:http, and either off `require("http")` or `await import("node:http")`. A net,
// tls or https server, and one written inside a string for a child process, are not seen.

/** Is `e` a `require("x")` or `import("x")`, awaited or not, of one of `modules`? */
function loadsModule(e: ts.Expression | undefined, modules: string[]): boolean {
  let b = e && bare(e);
  while (b && ts.isAwaitExpression(b)) b = bare(b.expression);
  if (b === undefined || !ts.isCallExpression(b) || b.arguments[0] === undefined || !ts.isStringLiteralLike(b.arguments[0])) return false;
  const loader = b.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(b.expression) && b.expression.text === "require");
  return loader && modules.includes(b.arguments[0].text.replace(/^node:/, ""));
}

const bindings = new Map<ts.SourceFile, Map<string, { owners: Set<string>; named: Set<string> }>>();

/** What a file calls the node modules `modules`, and what it calls their `createServer` if it took that by name. */
function boundTo(source: ts.SourceFile, modules: string[]): { owners: Set<string>; named: Set<string> } {
  const key = modules.join();
  const known = bindings.get(source)?.get(key);
  if (known) return known;
  const owners = new Set<string>();
  const named = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && modules.includes(node.moduleSpecifier.text.replace(/^node:/, "")) && node.importClause && !node.importClause.isTypeOnly) {
      const { name, namedBindings } = node.importClause;
      if (name) owners.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) owners.add(namedBindings.name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) for (const el of namedBindings.elements) if ((el.propertyName ?? el.name).text === "createServer") named.add(el.name.text);
    }
    if (ts.isVariableDeclaration(node) && loadsModule(node.initializer, modules)) {
      if (ts.isIdentifier(node.name)) owners.add(node.name.text);
      else if (ts.isObjectBindingPattern(node.name)) for (const el of node.name.elements) if (ts.isIdentifier(el.name) && (el.propertyName ?? el.name).getText() === "createServer") named.add(el.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const found = { owners, named };
  bindings.set(source, (bindings.get(source) ?? new Map()).set(key, found));
  return found;
}

/** Is `node` a call of the `createServer` of one of `modules`? */
function createsServer(node: ts.Node, modules: string[]): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const { owners, named } = boundTo(node.getSourceFile(), modules);
  const callee = bare(node.expression);
  if (ts.isIdentifier(callee)) return named.has(callee.text);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "createServer") return false;
  let from = bare(callee.expression);
  while (ts.isAwaitExpression(from)) from = bare(from.expression);
  return ts.isIdentifier(from) ? owners.has(from.text) : loadsModule(from, modules);
}

/** Does the file make an http server, the shell `serveOnSocket` is? */
function makesHttpServer(file: string, text: string): boolean {
  return scanSource(file, (node) => createsServer(node, ["http"]), text).length > 0;
}

/** Does the file make a server with no handler, listen on it and close it again, to hold a
 *  port nothing answers on? It does not see a server handed to a helper to listen, or one
 *  kept in a field. */
function closesAServerForItsPort(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.initializer === undefined) return false;
        const made = bare(node.initializer);
        if (!createsServer(made, ["http", "net"]) || made.arguments.length > 0) return false;
        let scope: ts.Node = node;
        while (scope.parent && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
        const called = new Set<string>();
        const visit = (n: ts.Node): void => {
          if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === (node.name as ts.Identifier).text) called.add(n.expression.name.text);
          ts.forEachChild(n, visit);
        };
        visit(scope);
        return called.has("listen") && called.has("close");
      },
      text,
    ).length > 0
  );
}

BASES.push(
  {
    name: "an http server",
    use: "serveOnSocket in main/services/fixtures/socket-server.ts, which listens on 127.0.0.1 and closes every connection",
    word: "createServer",
    byHandIn: makesHttpServer,
    byHand: [
    ],
    exceptions: {
      "main/services/fixtures/prodcom-stub.ts": "holds an answer by emitting `request` on its own server again once the delay is up",
      "main/services/fixtures/socket-server.ts": "the base itself",
      "main/services/obs-server-harness.ts": "has no request handler: it answers the WebSocket upgrade on the raw socket",
      "main/services/port-holder.test.ts": "about who holds a port: each case listens where its answer needs it, on a server that answers nothing, a bad status or a hung-up socket",
      "main/services/prodcom-upgrade-probe.test.ts": "answers the WebSocket upgrade event on the raw socket, which serveOnSocket gives no way to reach",
      "main/services/update/exit-for-update.test.ts": "listens on every interface, `::`, since what it decides is who is asking, by the address the request came from",
      "main/services/video/probe.test.ts": "fakeHls reads the sockets each request came in on, and one case listens on `::1`, which serveOnSocket never does",
      "scripts/docs-screenshots/run-guards.test.ts": "the version server listens late, on a port chosen earlier, when the run's own start-up code spawns it",
    },
  },
  {
    name: "a port nothing answers on",
    use: "tcpPort in main/services/fixtures/free-port.ts",
    word: "createServer",
    byHandIn: closesAServerForItsPort,
    byHand: [
      "scripts/update-scripts.test.ts",
    ],
    exceptions: {
      "main/services/fixtures/free-port.ts": "the base itself",
      "main/services/video/port-check.test.ts": "holds a port open for the test and closes it on cue: the opposite of a port nothing answers on",
    },
  },
);

describe("making an http server by hand", () => {
  const makes = (text: string) => makesHttpServer("x.test.ts", text);

  for (const text of [
    'import http from "node:http"; const s = http.createServer(handle);',
    'import * as http from "http"; const s = http.createServer();',
    'import { createServer } from "node:http"; const s = createServer(handle);',
    'import { createServer as serve } from "node:http"; const s = serve(handle);',
    'const http = require("http"); const s = http.createServer(handle);',
    'const { createServer } = await import("node:http"); const s = createServer(handle);',
    'const http = await import("node:http"); const s = http.createServer(handle);',
    'const s = (await import("node:http")).createServer(handle);',
  ]) {
    it(`is: ${text}`, () => assert.ok(makes(text)));
  }

  for (const text of [
    'import http from "node:http"; // http.createServer(handle);',
    'import http from "node:http"; const doc = "http.createServer(handle)";',
    'import net from "node:net"; const s = net.createServer(handle);',
    'import https from "node:https"; const s = https.createServer(pair, handle);',
    'import { createServer } from "node:net"; const s = createServer(handle);',
    'import http from "node:http"; const s = await serveOnSocket(handle); http.get(s.host);',
    "const holder = { createServer }; holder.createServer(handle);",
    'import type http from "node:http"; const s = http.createServer(handle);',
  ]) {
    it(`is not: ${text}`, () => assert.ok(!makes(text)));
  }
});

describe("holding a port by listening and closing", () => {
  const holds = (text: string) => closesAServerForItsPort("x.test.ts", `import net from "node:net"; import http from "node:http"; import tls from "node:tls"; ${text}`);

  for (const text of [
    "const probe = net.createServer(); probe.listen(0, '127.0.0.1', () => probe.close());",
    "async function port() { const s = net.createServer(); await new Promise((r) => s.listen(0, r)); await new Promise((r) => s.close(r)); }",
    "test('x', async () => { const free = http.createServer(); free.listen(0); free.close(); });",
  ]) {
    it(`is: ${text}`, () => assert.ok(holds(text)));
  }

  for (const text of [
    "const s = net.createServer(handle); s.listen(0); s.close();",
    "const thief = net.createServer(); thief.listen(port); held.push(thief);",
    "const s = net.createServer(); s.listen(0); const other = net.createServer(); other.close();",
    "// const s = net.createServer(); s.listen(0); s.close();",
    "const s = tls.createServer(); s.listen(0); s.close();",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!holds(text)));
  }
});

function testFiles(dir: string): string[] {
  return readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(rel);
    return isTestFile(e.name) ? [rel] : [];
  });
}

/** The files written for tests that are not tests: those in a fixtures folder, and those
 *  imported by tests alone, straight or through one another. A script that is run as well
 *  as tested looks the same from here, and is excepted by name. */
function helperFiles(importers: ReadonlyMap<string, ReadonlySet<string>>, all: Iterable<string>): string[] {
  const files = [...all].filter((f) => !isTestFile(f));
  const only = new Set(files.filter((f) => (importers.get(f)?.size ?? 0) > 0));
  for (let before = -1; before !== only.size; ) {
    before = only.size;
    for (const f of only) if ([...importers.get(f)!].some((by) => !isTestFile(by) && !only.has(by))) only.delete(f);
  }
  return files.filter((f) => only.has(f) || /(^|\/)(test-)?fixtures\//.test(f)).sort();
}

/** What is wrong with `base`'s list, given the files that do its job by hand. */
function problems(base: Base, found: string[]): string[] {
  const listed = new Set([...base.byHand, ...Object.keys(base.exceptions)]);
  return [
    ...found.filter((f) => !listed.has(f)).map((f) => `${f} stands in for ${base.name} by hand: use ${base.use}`),
    ...[...listed].filter((f) => !found.includes(f)).map((f) => `${f} no longer stands in for ${base.name} by hand: delete its line from this test`),
  ];
}

describe("a test starts from the shared bases", () => {
  const graph = buildImportGraph(REPO);
  const helpers = helperFiles(graph.importers, graph.imports.keys());
  const files = [...["main", "renderer", "scripts", "publish/servicecue/src"].flatMap(testFiles), ...helpers].map((file) => ({ file, text: readFileSync(path.join(REPO, file), "utf8") }));

  for (const base of BASES) {
    it(`${base.name}: no new copy by hand, and no line left for one that has gone`, () => {
      const found = files.filter(({ file, text }) => new RegExp(base.word).test(text) && base.byHandIn(file, text)).map((f) => f.file);
      assert.deepEqual(problems(base, found), []);
    });

    it(`${base.name}: the lists are sorted, one line per file, and every exception says why`, () => {
      assert.deepEqual(base.byHand, [...new Set(base.byHand)].sort());
      const excepted = Object.keys(base.exceptions);
      assert.deepEqual(excepted, [...excepted].sort());
      assert.deepEqual(excepted.filter((f) => base.byHand.includes(f) || base.exceptions[f] === ""), []);
    });
  }

  it("reads a helper only tests import, through another helper too, and every fixture, but not what the app imports", () => {
    const importers = new Map(
      Object.entries({
        "main/a-harness.ts": ["main/a.test.ts"],
        "main/b-harness.ts": ["main/a-harness.ts"],
        "main/app.ts": ["main/a.test.ts", "main/server.ts"],
        "main/part.ts": ["main/app.ts", "main/a-harness.ts"],
      }).map(([file, by]) => [file, new Set(by)] as const),
    );
    const all = [...importers.keys(), "main/a.test.ts", "main/server.ts", "main/fixtures/child.ts", "renderer/test-fixtures/x.tsx"];
    assert.deepEqual(helperFiles(importers, all), ["main/a-harness.ts", "main/b-harness.ts", "main/fixtures/child.ts", "renderer/test-fixtures/x.tsx"]);
  });

  it("names the file and the base for a new copy, and says to delete a line that is not needed", () => {
    const base: Base = { name: "the clock", use: "fakeClock", word: "now", byHandIn: () => true, byHand: ["a.test.ts", "gone.test.ts"], exceptions: { "b.test.ts": "why" } };
    assert.deepEqual(problems(base, ["a.test.ts", "b.test.ts", "new.test.ts"]), [
      "new.test.ts stands in for the clock by hand: use fakeClock",
      "gone.test.ts no longer stands in for the clock by hand: delete its line from this test",
    ]);
  });
});

describe("recording the console by hand", () => {
  const records = (text: string) => recordsConsole("x.test.ts", text);

  for (const text of [
    "console.warn = () => {};",
    "console.log = console.info = grab;",
    "console[level] = (...args) => seen.push(args);",
    "(console as unknown as Record<string, unknown>).error = stub;",
    "globalThis.console.log = stub;",
    'globalThis["console"].log = stub;',
    "globalThis.console = quiet;",
    "const c = console; c.warn = stub;",
    "const c = globalThis.console; Object.assign(c, quiet);",
    "Object.assign(console, { log, warn });",
    "Object.assign(console, saved);",
    'Object.defineProperty(console, "error", { value: stub });',
    'Object.defineProperty(globalThis, "console", { value: quiet });',
    'mock.method(console, "warn", () => {});',
    't.mock.method(console, level, stub);',
    't.mock.property(console, "warn", stub);',
  ]) {
    it(`is: ${text}`, () => assert.ok(records(text)));
  }

  for (const text of [
    "// console.warn = () => {};",
    "const child = 'console.log = stub; mock.method(console, \"log\", stub);';",
    'console.warn("x"); console[level](line);',
    "const { warn } = console; const real = console.log;",
    "if (console.log === real) {}",
    "consoleButtonDeps.log = stub; Object.assign(consoleButtonDeps, real);",
    'mock.method(logger, "warn", stub);',
    "holder.console.log = stub;",
    "const said = recordConsole(t); said.lines.length = 0;",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!records(text)));
  }
});

describe("replacing fetch by hand", () => {
  const replaces = (text: string) => replacesGlobal("fetch", "x.test.ts", text);

  for (const text of [
    "globalThis.fetch = stub;",
    "(globalThis as unknown as { fetch: unknown }).fetch = async () => {};",
    'window["fetch"] = stub;',
    "const g = globalThis as unknown as Record<string, unknown>; g.fetch = stub;",
    "const g = globalThis; const h = g!; test('x', () => { h.fetch = stub; });",
    'mock.method(globalThis, "fetch", stub);',
    't.mock.method(globalThis as never, "fetch", stub);',
    'Object.defineProperty(globalThis, "fetch", { value: stub });',
    "Object.assign(globalThis, { fetch: stub });",
    't.mock.property(globalThis, "fetch", stub);',
    "(<any>globalThis).fetch = stub;",
  ]) {
    it(`is: ${text}`, () => assert.ok(replaces(text)));
  }

  for (const text of [
    "// globalThis.fetch = stub;",
    "const doc = 'globalThis.fetch = stub; mock.method(globalThis, \"fetch\", stub)';",
    "const real = globalThis.fetch;",
    "companionDeps.fetch = stub;",
    'mock.method(client, "fetch", stub);',
    "globalThis.fetched = 1; if (globalThis.fetch === real) {}",
    'fakeNetwork({ "GET /api/state": {} });',
  ]) {
    it(`is not: ${text}`, () => assert.ok(!replaces(text)));
  }
});

describe("making a temporary folder by hand", () => {
  const makes = (text: string) => makesFolder("x.test.ts", text) || setsDataDir("x.test.ts", text);

  for (const text of [
    'const dir = mkdtempSync(join(tmpdir(), "su-"));',
    'const dir = await fs.promises.mkdtemp("su-");',
    'const dir = fs["mkdtempSync"]("su-");',
    'import { mkdtempSync as folder } from "node:fs";',
    'const { mkdtemp: folder } = await import("node:fs/promises");',
    "const folder = promisify(fs.mkdtemp);",
    'using dir = fs.mkdtempDisposableSync("su-");',
    "process.env.STAGE_UTILITY_DATA = dir;",
    'process.env["STAGE_UTILITY_DATA"] ??= dir;',
    "const env = process.env; env.STAGE_UTILITY_DATA = dir;",
    "Object.assign(process.env, { STAGE_UTILITY_DATA: dir });",
    't.mock.property(process.env, "STAGE_UTILITY_DATA", dir);',
  ]) {
    it(`is: ${text}`, () => assert.ok(makes(text)));
  }

  for (const text of [
    '// mkdtempSync("su-"); process.env.STAGE_UTILITY_DATA = dir;',
    `const child = 'fs.mkdtempSync("su-"); process.env.STAGE_UTILITY_DATA = dir;';`,
    'import { mkdtempSync } from "node:fs";',
    "const stub = { mkdtemp: async () => dir };",
    "spawn(node, [script], { env: { ...process.env, STAGE_UTILITY_DATA: dir } });",
    "const file = join(process.env.STAGE_UTILITY_DATA!, 'views.json');",
    "delete process.env.STAGE_UTILITY_DATA;",
    "if (process.env.STAGE_UTILITY_DATA === dir) {}",
    "const dir = scratchDir(t); tempDataDir('x-');",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!makes(text)));
  }
});

describe("replacing the clock by hand", () => {
  const replaces = (text: string) => replacesClock("x.test.ts", text);

  for (const text of [
    "Date.now = () => now;",
    "globalThis.Date.now = () => now;",
    "globalThis.Date = TickingDate as unknown as DateConstructor;",
    't.mock.method(Date, "now", () => now);',
    'mock.method(globalThis.Date, "now", () => now);',
    'Object.defineProperty(Date, "now", { value: () => now });',
  ]) {
    it(`is: ${text}`, () => assert.ok(replaces(text)));
  }

  for (const text of [
    "// Date.now = () => now;",
    'const child = "Date.now = () => 0;";',
    "const realNow = Date.now; const at = Date.now();",
    't.mock.timers.enable({ apis: ["Date"], now: AT }); t.mock.timers.setTime(AT + 1);',
    "class Fixed extends Date {} deps.now = () => 0;",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!replaces(text)));
  }
});

describe("writing a program by hand", () => {
  const writes = (text: string) => writesProgram("x.test.ts", text);

  for (const text of [
    'fs.writeFileSync(path.join(bin, "gh"), body, { mode: 0o755 });',
    'writeFileSync(file, body, { encoding: "utf8", mode: 0o700 });',
    "await fs.promises.writeFile(file, body, { mode: 0o777 });",
  ]) {
    it(`is: ${text}`, () => assert.ok(writes(text)));
  }

  for (const text of [
    "// writeFileSync(file, body, { mode: 0o755 });",
    "writeFileSync(file, secret, { mode: 0o600 });",
    'writeFileSync(file, body); writeFileSync(file, body, "utf8");',
    "mkdirSync(dir, { mode: 0o755 }); chmodSync(dir, 0o755);",
    'writeShim(bin, "gh", "exit 0");',
  ]) {
    it(`is not: ${text}`, () => assert.ok(!writes(text)));
  }
});

describe("wrapping a page by hand", () => {
  const wraps = (text: string) => wrapsByHand("x.test.tsx", text);

  for (const text of [
    "const client = new QueryClient();",
    "const client = new rq.QueryClient({ defaultOptions: {} });",
    "render(<QueryClientProvider client={c}><Page /></QueryClientProvider>);",
    "render(<ui.TooltipProvider><Page /></ui.TooltipProvider>);",
    "React.createElement(TooltipProvider, null, React.createElement(Page));",
    "renderHook(useX, { wrapper: TooltipProvider });",
    "render(<><Page /><Toaster /></>);",
    'import { QueryClient as QC } from "@tanstack/react-query";',
    'const { QueryClientProvider: QCP } = await import("@tanstack/react-query");',
  ]) {
    it(`is: ${text}`, () => assert.ok(wraps(text)));
  }

  for (const text of [
    "// new QueryClient(); <TooltipProvider />",
    "const doc = '<QueryClientProvider client={new QueryClient()} />';",
    'const { QueryClient, TooltipProvider } = await import("./x.js");',
    'import { QueryClientProvider } from "@tanstack/react-query";',
    "let client: QueryClient; let p: typeof TooltipProvider;",
    'import type { QueryClient as Client } from "@tanstack/react-query";',
    "const { client, render } = await appProviders(); client().clear(); render(<Page />);",
    "render(<RouterContextProvider router={router}><Page /></RouterContextProvider>);",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!wraps(text)));
  }
});

describe("writing out a history record by hand", () => {
  const whole = "serviceKey: k, serviceTypeId: null, planId: 'p', planTitle, serviceDate: d";

  for (const text of [
    `const r = { ${whole} };`,
    `const identity = (k: string) => ({ ${whole}, seriesTitle: null });`,
    `const r = { "serviceKey": k, "serviceTypeId": s, "planId": p, "planTitle": t, "serviceDate": d };`,
    `store.upsert({ ${whole}, items: [] } as never);`,
    `const r = splRecord({ ...{ ${whole} } });`,
  ]) {
    it(`is: ${text}`, () => assert.ok(writesRecord("x.test.ts", text)));
  }

  for (const text of [
    `// const r = { ${whole} };`,
    `const doc = "const r = { ${whole} };";`,
    `timelineRecord({ ${whole}, items: [] });`,
    "const r = { serviceKey: k, serviceTypeId: s, planId: p, serviceDate: d };",
    `const { serviceKey, serviceTypeId, planId, planTitle, serviceDate } = r;`,
    `interface R { serviceKey: string; serviceTypeId: string; planId: string; planTitle: string; serviceDate: string }`,
  ]) {
    it(`is not: ${text}`, () => assert.ok(!writesRecord("x.test.ts", text)));
  }
});

describe("giving the page a stream by hand", () => {
  const stands = (text: string) => standsInForStream("x.test.tsx", text);
  const BASE_IMPORT = 'import { FakeEventSource } from "../test-fixtures/fake-event-source.js";';

  for (const text of [
    "(globalThis as unknown as { EventSource: unknown }).EventSource = class {};",
    "class StubEventSource {} (globalThis as { EventSource?: unknown }).EventSource = StubEventSource;",
    "const g = globalThis as unknown as Record<string, unknown>; g.EventSource = class { close() {} };",
    'import { Quiet } from "../test-fixtures/quiet.js"; globalThis.EventSource = Quiet;',
    "class FakeEventSource {} globalThis.EventSource = FakeEventSource;",
    'import { FakeEventSource } from "./my-own-stream.js"; globalThis.EventSource = FakeEventSource;',
    'Object.defineProperty(globalThis, "EventSource", { value: Sentinel, configurable: true });',
    't.mock.property(globalThis, "EventSource", Quiet);',
    "const g = globalThis; const h = g!; test('x', () => { h.EventSource = Quiet; });",
  ]) {
    it(`is: ${text}`, () => assert.ok(stands(text)));
  }

  for (const text of [
    `${BASE_IMPORT} (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;`,
    'import { FakeEventSource as Stream } from "../../test-fixtures/fake-event-source.js"; globalThis.EventSource = Stream;',
    'const { FakeEventSource } = await import("../test-fixtures/fake-event-source.js"); globalThis.EventSource = FakeEventSource;',
    `${BASE_IMPORT} Object.defineProperty(globalThis, "EventSource", { value: FakeEventSource, configurable: true });`,
    "const g = globalThis as unknown as Record<string, unknown>; const real = g.EventSource; g.EventSource = real;",
    'const g = globalThis; const had = Object.getOwnPropertyDescriptor(g, "EventSource"); Object.defineProperty(g, "EventSource", had);',
    "// globalThis.EventSource = class {};",
    "const doc = 'globalThis.EventSource = class {};';",
    "const es = new EventSource(url); if (globalThis.EventSource === real) {}",
    "holder.EventSource = Quiet;",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!stands(text)));
  }
});

describe("giving the page a ResizeObserver by hand", () => {
  const stands = (text: string) => standsInForObserver("x.test.tsx", text);
  const BASE_IMPORT = 'import { FakeResizeObserver } from "../test-fixtures/fake-resize-observer.js";';

  for (const text of [
    "(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} };",
    "const g = globalThis as unknown as Record<string, unknown>; g.ResizeObserver = FakeResizeObserver;",
    'import { FakeResizeObserver } from "./my-own.js"; globalThis.ResizeObserver = FakeResizeObserver;',
    "window.ResizeObserver = class {};",
    "const g = globalThis as unknown as Record<string, unknown>; delete g.ResizeObserver;",
    'Object.defineProperty(globalThis, "ResizeObserver", { value: Spy, configurable: true });',
    't.mock.property(globalThis, "ResizeObserver", Spy);',
    'setProperty(globalThis, "ResizeObserver", { value: Spy });',
  ]) {
    it(`is: ${text}`, () => assert.ok(stands(text)));
  }

  for (const text of [
    `${BASE_IMPORT} globalThis.ResizeObserver = FakeResizeObserver;`,
    "const g = globalThis as unknown as Record<string, unknown>; const real = g.ResizeObserver; g.ResizeObserver = real;",
    'const had = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver"); Object.defineProperty(globalThis, "ResizeObserver", had);',
    "// globalThis.ResizeObserver = class {};",
    "const doc = 'globalThis.ResizeObserver = class {};';",
    "const ro = new ResizeObserver(cb); if (globalThis.ResizeObserver === real) {}",
    "holder.ResizeObserver = Spy;",
    "const RO = FakeResizeObserver.install(t); RO.fire({ width: 1 });",
    "setProperty(globalThis, key, { value: Spy });",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!stands(text)));
  }
});

describe("giving elements a size by hand", () => {
  const sizes = (text: string) => sizesByHand("x.test.tsx", text);

  for (const text of [
    'Object.defineProperty(Element.prototype, "getBoundingClientRect", { value: () => rect });',
    'Object.defineProperty(HTMLElement.prototype, "clientHeight", { get: () => 270, configurable: true });',
    "Element.prototype.getBoundingClientRect = function () { return rect; };",
    "svg.getBoundingClientRect = () => rect;",
    'Object.defineProperty(el, "offsetHeight", { get: () => px });',
    't.mock.method(Element.prototype, "getBoundingClientRect", () => rect);',
    't.mock.property(el, "scrollWidth", 5);',
    'for (const [prop, px] of [["offsetHeight", 240], ["offsetWidth", 520]] as const) { Object.defineProperty(proto, prop, { get: () => px }); }',
    "const props = { clientWidth: () => w }; for (const [n, get] of Object.entries(props)) Object.defineProperty(proto, n, { get });",
    'setProperty(Element.prototype, "clientWidth", { get: () => 4 });',
  ]) {
    it(`is: ${text}`, () => assert.ok(sizes(text)));
  }

  for (const text of [
    "const w = el.clientWidth; const r = el.getBoundingClientRect(); if (box.scrollHeight > 3) {}",
    'stubSizes({ clientWidth: 400, rect: { width: 1 } }, t); boxOf(svg, { clientHeight: 7 });',
    'Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });',
    "Object.defineProperty(el, name, { value: 1 }); const w = el.clientWidth;",
    'const frame = { getBoundingClientRect: () => ({ width: 320 }) }; Object.defineProperty(window, name, { value: frame });',
    "const frame = { getBoundingClientRect: () => ({ width: 320 }), offsetWidth: 1280 };",
    "// Element.prototype.getBoundingClientRect = function () {};",
    `const doc = 'el.clientWidth = 4; Object.defineProperty(el, "clientWidth", {})';`,
    'mock.method(client, "get", stub);',
    'setProperty(el, name, { value: 1 }); setProperty(el, "title", { value: 1 });',
  ]) {
    it(`is not: ${text}`, () => assert.ok(!sizes(text)));
  }
});
