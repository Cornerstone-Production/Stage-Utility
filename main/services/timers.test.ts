import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import ts from "typescript";

import { REPO, scanSource } from "./fixtures/ast-scan.js";

import { recordConsole } from "./fixtures/console-record.js";
import { MAX_TIMER_MS, armInterval, armTimeout, cleared, clearedInterval, trailing } from "./timers.js";

describe("trailing", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("a burst is one flush, at the end of the wait", () => {
    let flushed = 0;
    const t = trailing(250, () => (flushed += 1));
    assert.equal(t.schedule(), true, "the first call starts the wait");
    assert.equal(t.schedule(), false);
    assert.equal(t.schedule(), false);
    mock.timers.tick(249);
    assert.equal(flushed, 0);
    mock.timers.tick(1);
    assert.equal(flushed, 1);
  });

  test("nothing flushes with nothing scheduled, and a later call starts a new wait", () => {
    let flushed = 0;
    const t = trailing(100, () => (flushed += 1));
    mock.timers.tick(1000);
    assert.equal(flushed, 0);
    t.schedule();
    mock.timers.tick(100);
    assert.equal(t.schedule(), true);
    mock.timers.tick(100);
    assert.equal(flushed, 2);
  });

  test("cancel drops the wait and the pending work", () => {
    let flushed = 0;
    const t = trailing(100, () => (flushed += 1));
    t.schedule();
    t.cancel();
    mock.timers.tick(500);
    assert.equal(flushed, 0, "a cancelled wait must not flush");
    assert.equal(t.schedule(), true, "and the next call starts a fresh one");
  });

  test("a schedule made inside the flush starts the next wait", () => {
    let flushed = 0;
    const t: ReturnType<typeof trailing> = trailing(100, () => {
      flushed += 1;
      if (flushed === 1) t.schedule();
    });
    t.schedule();
    mock.timers.tick(100);
    mock.timers.tick(100);
    assert.equal(flushed, 2);
  });
});

describe("cleared and clearedInterval", () => {
  // Each kind goes through its own clear function, so a test that mocks only one of them still stops the other.
  test("each handle is cleared by its own function, and null comes back with or without one", (t) => {
    const clearTimeoutSpy = t.mock.method(globalThis, "clearTimeout", () => {});
    const clearIntervalSpy = t.mock.method(globalThis, "clearInterval", () => {});
    const timeout = { kind: "timeout" } as unknown as NodeJS.Timeout;
    const interval = { kind: "interval" } as unknown as NodeJS.Timeout;
    assert.equal(cleared(timeout), null);
    assert.equal(clearedInterval(interval), null);
    assert.deepEqual(clearTimeoutSpy.mock.calls.map((c) => c.arguments[0]), [timeout]);
    assert.deepEqual(clearIntervalSpy.mock.calls.map((c) => c.arguments[0]), [interval]);
    assert.equal(cleared(null), null);
    assert.equal(clearedInterval(null), null);
    assert.equal(clearTimeoutSpy.mock.calls.length, 1, "cleared(null) cleared something");
    assert.equal(clearIntervalSpy.mock.calls.length, 1, "clearedInterval(null) cleared something");
  });
});

// Node runs any delay over MAX_TIMER_MS as 1 ms. mock.timers does the same
// (3e9 fires after tick(1), measured on the Node this repo runs), so these
// fake-clock cases fail on a raw setTimeout or setInterval.
describe("armTimeout and armInterval", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval"] }));
  afterEach(() => mock.timers.reset());

  test("a one-shot longer than Node can hold fires once, at its deadline, and not before", () => {
    let fired = 0;
    armTimeout(() => (fired += 1), 3e9);
    mock.timers.tick(1);
    assert.equal(fired, 0, "fired at once: the delay overflowed to 1 ms");
    mock.timers.tick(3e9 - 2);
    assert.equal(fired, 0, "fired early");
    mock.timers.tick(1);
    assert.equal(fired, 1, "did not fire at its deadline");
    mock.timers.tick(10 * MAX_TIMER_MS);
    assert.equal(fired, 1, "fired again");
  });

  // 3e9 splits into two equal steps, so a step rounded down is still exact
  // there. These do not split evenly: a step rounded down would fire early.
  for (const ms of [3e9 + 1, 4_294_967_311, 5 * MAX_TIMER_MS + 3]) {
    test(`an uneven long wait (${ms} ms) never fires early, and is late by less than one ms a step`, () => {
      let fired = 0;
      armTimeout(() => (fired += 1), ms);
      mock.timers.tick(ms - 1);
      assert.equal(fired, 0, "fired early");
      mock.timers.tick(Math.ceil(ms / MAX_TIMER_MS));
      assert.equal(fired, 1, "fired too late");
    });
  }

  test("a long one-shot is stopped by cleared, like any timeout", () => {
    let fired = 0;
    const handle = armTimeout(() => (fired += 1), 5 * MAX_TIMER_MS);
    mock.timers.tick(2 * MAX_TIMER_MS);
    assert.equal(cleared(handle), null);
    mock.timers.tick(10 * MAX_TIMER_MS);
    assert.equal(fired, 0);
  });

  test("a negative delay runs on the next turn, and Infinity and NaN never, each with an error naming the caller", (t) => {
    const said = recordConsole(t);
    let past = 0;
    let never = 0;
    armTimeout(() => (past += 1), -5_000);
    const forever = armTimeout(() => (never += 1), Infinity);
    const broken = armTimeout(() => (never += 1), NaN);
    try {
      mock.timers.tick(0);
      assert.equal(past, 1, "a deadline already past did not run");
      mock.timers.tick(100 * MAX_TIMER_MS);
      assert.equal(never, 0, "an Infinity or NaN wait fired");
    } finally {
      // Cleared whatever the assertions found, so a failure here fails with its message instead of hanging the run.
      cleared(forever);
      cleared(broken);
    }
    // File and line only, so a long install path cannot push them past scrub()'s cap.
    const errors = said.text("error");
    assert.equal(errors.length, 2);
    assert.match(errors[0], /^\[timers\] a timeout was asked to wait Infinity ms; it will never fire \(timers\.test\.ts:\d+\)$/);
    assert.match(errors[1], /^\[timers\] a timeout was asked to wait NaN ms; it will never fire \(timers\.test\.ts:\d+\)$/);
  });

  test("the handle of an Infinity or NaN wait does not keep the process alive", (t) => {
    recordConsole(t);
    // Real timers: a mocked handle's unref() changes nothing a test can read.
    mock.timers.reset();
    const handles = [Infinity, NaN].map((ms) => armTimeout(() => {}, ms));
    try {
      handles.forEach((h, i) => assert.equal(h.hasRef(), false, `the ${i === 0 ? "Infinity" : "NaN"} handle keeps the process from ever exiting`));
    } finally {
      // Cleared whatever the assertion found, so a failure reads as a failure and not as a hung run.
      handles.forEach(clearedInterval);
    }
  });

  test("a delay Node can hold is a plain timeout", () => {
    let fired = 0;
    armTimeout(() => (fired += 1), 250);
    mock.timers.tick(249);
    assert.equal(fired, 0);
    mock.timers.tick(1);
    assert.equal(fired, 1);
  });

  test("an interval outside its range runs at the nearer end, and says so", (t) => {
    const said = recordConsole(t);
    let ticks = 0;
    const slow = armInterval(() => (ticks += 1), 3e9, { min: 100, max: 60_000, what: "test poll" });
    mock.timers.tick(1000);
    assert.equal(ticks, 0, "ran every millisecond: the cadence overflowed");
    mock.timers.tick(59_000);
    assert.equal(ticks, 1);
    clearedInterval(slow);
    const fast = armInterval(() => (ticks += 1), -1, { min: 100, max: 60_000, what: "test poll" });
    mock.timers.tick(1000);
    assert.equal(ticks, 11);
    clearedInterval(fast);
    assert.deepEqual(said.text("warn"), [
      "[timers] test poll: every 3000000000 ms is outside 100..60000 ms; running every 60000 ms",
      "[timers] test poll: every -1 ms is outside 100..60000 ms; running every 100 ms",
    ]);
    said.lines.length = 0;
    for (const odd of [Infinity, NaN]) {
      const slowest = armInterval(() => (ticks += 1), odd, { min: 100, max: 5_000, what: "odd poll" });
      mock.timers.tick(5_000);
      clearedInterval(slowest);
    }
    assert.equal(ticks, 13, "Infinity and NaN each ran once in 5 s, at the slowest allowed");
    assert.deepEqual(said.text("warn"), [
      "[timers] odd poll: every Infinity ms is outside 100..5000 ms; running every 5000 ms",
      "[timers] odd poll: every NaN ms is outside 100..5000 ms; running every 5000 ms",
    ]);
  });
});

// ── Every raw timer in main/ has a delay the source proves is a constant ──────
//
// Parsed, not grepped: a comment or a string naming setTimeout is not a call.
// A raw setTimeout or setInterval is fine when its delay is a number literal,
// arithmetic on them, or a module-level `const` in the same file bound to one,
// and comes to 0..MAX_TIMER_MS. Anything else
// goes through armTimeout or armInterval, or is listed below with the reason it
// is bounded anyway. So is setTimeout or setInterval handed on as a value
// (`{ setTimeout }`, `const later = setTimeout`), which is how a raw timer would
// slip past a scan of calls.

/** Product source: no tests, no test fakes (`fixtures/`, `*-harness.ts`), no declarations. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "fixtures") out.push(...sourceFiles(rel));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|\.d\.ts$|-harness\.ts$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

const TIMER = /^set(Timeout|Interval)$/;
const ARITHMETIC = new Set([ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.SlashToken]);

/** `setTimeout`, `globalThis.setTimeout` or `global.setTimeout` (and the same for setInterval). */
const GLOBALS = ["global", "globalThis"];
/** Node's timers module by every name it answers to: its exports are the same
 *  timers (or promise forms of them), out of reach of a scan for the globals. */
const TIMERS_MODULES = new Set(["node:timers", "timers", "node:timers/promises", "timers/promises"]);

/** `setTimeout`, `globalThis.setTimeout`, `global["setTimeout"]` (and the same for setInterval). */
function isTimerName(e: ts.Expression): boolean {
  if (ts.isIdentifier(e)) return TIMER.test(e.text);
  if (ts.isPropertyAccessExpression(e)) return TIMER.test(e.name.text) && ts.isIdentifier(e.expression) && GLOBALS.includes(e.expression.text);
  return (
    ts.isElementAccessExpression(e) &&
    ts.isStringLiteralLike(e.argumentExpression) &&
    TIMER.test(e.argumentExpression.text) &&
    ts.isIdentifier(e.expression) &&
    GLOBALS.includes(e.expression.text)
  );
}

/** A module name that is Node's timers: an import, a require() or an import(). */
function namesTimersModule(n: ts.Node): boolean {
  if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
    return !!n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && TIMERS_MODULES.has(n.moduleSpecifier.text);
  }
  if (!ts.isCallExpression(n) || !n.arguments[0] || !ts.isStringLiteralLike(n.arguments[0])) return false;
  const loads = n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require");
  return loads && TIMERS_MODULES.has(n.arguments[0].text);
}

/** The number `e` fixes, or null: a literal, arithmetic on literals, or a
 *  module-level const bound to one whose name nothing else in the file declares
 *  (a parameter or a local of the same name would be what the call reads). */
function constantValue(e: ts.Expression, consts: ReadonlyMap<string, ts.Expression | null>, seen = new Set<string>()): number | null {
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isParenthesizedExpression(e)) return constantValue(e.expression, consts, seen);
  if (ts.isBinaryExpression(e) && ARITHMETIC.has(e.operatorToken.kind)) {
    const [a, b] = [constantValue(e.left, consts, seen), constantValue(e.right, consts, seen)];
    if (a === null || b === null) return null;
    const op = e.operatorToken.kind;
    return op === ts.SyntaxKind.AsteriskToken ? a * b : op === ts.SyntaxKind.PlusToken ? a + b : op === ts.SyntaxKind.MinusToken ? a - b : a / b;
  }
  if (!ts.isIdentifier(e) || seen.has(e.text)) return null;
  const bound = consts.get(e.text);
  return bound ? constantValue(bound, consts, new Set([...seen, e.text])) : null;
}

/** A delay Node holds as given: a constant from 0 to MAX_TIMER_MS. A constant
 *  past it is the bug itself, written out. */
function safeConstantDelay(e: ts.Expression, consts: ReadonlyMap<string, ts.Expression | null>): boolean {
  const v = constantValue(e, consts);
  return v !== null && v >= 0 && v <= MAX_TIMER_MS;
}

/** Every name declared in `file`: module-level consts with their initialiser,
 *  and null for a name declared any other way or more than once. */
function declaredNames(file: string, text?: string): Map<string, ts.Expression | null> {
  const names = new Map<string, ts.Expression | null>();
  const declares = (n: ts.Node): n is ts.NamedDeclaration =>
    ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isImportSpecifier(n) || ts.isImportClause(n) || ts.isNamespaceImport(n);
  for (const { node } of scanSource(file, declares, text)) {
    const d = node as ts.NamedDeclaration;
    if (!d.name || !ts.isIdentifier(d.name)) continue;
    const moduleConst =
      ts.isVariableDeclaration(d) && d.initializer && ts.isVariableDeclarationList(d.parent) && (d.parent.flags & ts.NodeFlags.Const) !== 0 && ts.isSourceFile(d.parent.parent.parent);
    names.set(d.name.text, !names.has(d.name.text) && moduleConst ? d.initializer! : null);
  }
  return names;
}

/** Every raw timer in `file` whose delay is not a constant Node can hold, and every timer handed on as a value. */
function rawTimersIn(file: string, text?: string): string[] {
  const consts = declaredNames(file, text);
  // A spread anywhere in the arguments hides which one is the delay.
  const spread = (c: ts.CallExpression) => c.arguments.some(ts.isSpreadElement);
  const calls = scanSource(
    file,
    (n) =>
      ts.isCallExpression(n) &&
      isTimerName(n.expression) &&
      (spread(n) || (n.arguments.length > 1 && !safeConstantDelay(n.arguments[1], consts))),
    text,
  ).map(({ node, at }) => {
    const call = node as ts.CallExpression;
    const args = spread(call) ? call.arguments.map((a) => a.getText()).join(", ") : `…, ${call.arguments[1].getText()}`;
    return `${at}: ${call.expression.getText()}(${args.replace(/\s+/g, " ")})`;
  });
  const modules = scanSource(file, namesTimersModule, text).map(({ node, at }) => `${at}: ${node.getText().replace(/\s+/g, " ").slice(0, 60)} (Node's timers module)`);
  const values = scanSource(
    file,
    (n) => {
      if (!ts.isIdentifier(n) || !TIMER.test(n.text)) return false;
      const p = n.parent;
      if (ts.isCallExpression(p) && p.expression === n) return false; // a call, above
      if (ts.isPropertyAccessExpression(p) && p.name === n) return ts.isIdentifier(p.expression) && GLOBALS.includes(p.expression.text) && !(ts.isCallExpression(p.parent) && p.parent.expression === p);
      if ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n) return false; // a key named setTimeout
      if (ts.isTypeQueryNode(p) || ts.isQualifiedName(p)) return false; // ReturnType<typeof setTimeout>
      if (ts.isImportSpecifier(p)) return false; // the import itself is listed, below
      return true;
    },
    text,
  ).map(({ node, at }) => `${at}: ${node.parent.getText().replace(/\s+/g, " ").slice(0, 60)} (as a value)`);
  // `global["setTimeout"]` not called: the same value under a string key.
  const keyed = scanSource(
    file,
    (n) => isTimerName(n as ts.Expression) && ts.isElementAccessExpression(n) && !(ts.isCallExpression(n.parent) && n.parent.expression === n),
    text,
  ).map(({ node, at }) => `${at}: ${node.getText()} (as a value)`);
  return [...calls, ...values, ...keyed, ...modules];
}

// Each entry: the timer, then why its delay is bounded. Sorted, one per line:
// two branches adding different entries merge without a conflict, and an add
// plus a remove is not the same as no change. A multiset: two equal timers in
// one function are two entries.
const SEAM = "a test's seam for the timer; its one caller passes a constant";
const ALLOWED: readonly (readonly [site: string, reason: string])[] = [
  ["main/services/calendar-broadcaster.ts:start: setInterval(…, CALENDAR_REFRESH_MS)", "a constant in types/calendar.ts"],
  ["main/services/cue-live.ts:setInterval: setInterval(…, ms)", SEAM + " (CUES_POLL_MS)"],
  ["main/services/event-stream.ts:startEventStream: setInterval(…, SSE_HEARTBEAT_MS)", "a constant in types/sse.ts"],
  ["main/services/obs-service.ts:startKeepalive: setInterval(…, this.anchorKeepaliveMs)", "ANCHOR_KEEPALIVE_MS, shortened only by a test's subclass"],
  ["main/services/servicecue-publisher.ts:begin: setInterval(…, this.timings.heartbeatMs)", "DEFAULT_TIMINGS (30 s), shortened only by a test"],
  ["main/services/timers.ts:armInterval: setInterval(…, every)", "the helper: clamped to 1 ms..MAX_TIMER_MS above"],
  ["main/services/timers.ts:armTimeout: setInterval(…, Math.ceil(wait / steps))", "the helper: each step is at most MAX_TIMER_MS"],
  ["main/services/timers.ts:armTimeout: setTimeout(…, wait)", "the helper: only when wait is 0..MAX_TIMER_MS"],
  ["main/services/video/video-service.ts:setInterval: setInterval(…, ms)", SEAM + " (STATUS_POLL_MS)"],
  ["main/services/video/video-service.ts:setInterval: setInterval(…, ms)", SEAM + " (PROBE_INTERVAL_MS, through probe-scheduler.ts)"],
];

describe("every raw timer in main/ has a constant delay", () => {
  test("every other one is listed, with its reason", () => {
    const found = [...sourceFiles("main"), "server.ts"].flatMap((f) => rawTimersIn(f)).sort();
    const sites = ALLOWED.map(([site]) => site);
    assert.deepEqual(found, sites, "route a stored, configured or computed delay through armTimeout or armInterval (timers.ts)");
    assert.deepEqual(sites, [...sites].sort(), "ALLOWED is not sorted");
  });

  test("the scan sees each shape it claims to, and nothing in a comment or a string", () => {
    const sample = `
      // setTimeout(fn, ms)
      const note = "setInterval(fn, ms)";
      const STEP = 5_000;
      const LONG = STEP * 12;
      const MONTH = 30 * 24 * 60 * 60 * 1000;
      const WAIT = 500;
      let soft = 100;
      const twice = 1;
      function f(ms: number, timers: { setTimeout: typeof setTimeout }) {
        const twice = ms;
        setTimeout(fn, 250);
        setTimeout(fn, 60 * 1000);
        setInterval(fn, LONG);
        setTimeout(fn);
        timers.setTimeout(fn, ms);
        setTimeout(fn, ms);
        setInterval(fn, soft);
        globalThis.setTimeout(fn, twice);
        setInterval(fn, MONTH);
        setTimeout(fn, -1);
        const later = setTimeout;
        return { setInterval };
      }
      const g = (WAIT: number) => setTimeout(fn, WAIT);
      import * as nodeTimers from "node:timers";
      import { setTimeout as sleep } from "node:timers/promises";
      const legacy = require("timers");
      function h(ms: number) {
        globalThis["setInterval"](fn, ms);
        globalThis["setTimeout"](fn, 250);
        const keyed = global["setTimeout"];
        const args = [fn, 5] as const;
        setInterval(...args);
        setTimeout(fn, ...[5]);
      }`;
    assert.deepEqual(rawTimersIn("sample.ts", sample), [
      "sample.ts:f: setTimeout(…, ms)",
      "sample.ts:f: setInterval(…, soft)",
      "sample.ts:f: globalThis.setTimeout(…, twice)",
      "sample.ts:f: setInterval(…, MONTH)",
      "sample.ts:f: setTimeout(…, -1)",
      "sample.ts:g: setTimeout(…, WAIT)",
      'sample.ts:h: globalThis["setInterval"](…, ms)',
      "sample.ts:h: setInterval(...args)",
      "sample.ts:h: setTimeout(fn, ...[5])",
      "sample.ts:f: later = setTimeout (as a value)",
      "sample.ts:f: setInterval (as a value)",
      'sample.ts:h: global["setTimeout"] (as a value)',
      'sample.ts:<module>: import * as nodeTimers from "node:timers"; (Node\'s timers module)',
      'sample.ts:<module>: import { setTimeout as sleep } from "node:timers/promises"; (Node\'s timers module)',
      'sample.ts:<module>: require("timers") (Node\'s timers module)',
    ]);
  });
});
