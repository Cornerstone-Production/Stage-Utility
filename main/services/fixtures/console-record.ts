// console-record.ts — what a test's code wrote to the console.
//
//   const said = recordConsole(t);
//   …
//   assert.deepEqual(said.text("error"), []);
//   assert.equal(said.matching("[updater] waiting").length, 1);
//   assert.ok(!said.text().join("\n").includes(PASSWORD));
//
// EVERY LINE IS RECORDED, at every level and in order. There is no list of levels to
// hand it: a line at a level nobody thought of is the one a test most needs to see.
// Ask about the level at the assertion. "Nothing was logged" is
// `deepEqual(said.text(), [])`, whose message shows the line there was.
//
// A LINE NOBODY ASKED ABOUT IS NOT LOST. While a test passes the console is quiet. When
// it fails, for any reason, what it wrote is printed to stderr with its name.
//
// No DOM and no Testing Library here: main, renderer and scripts tests all import this.

import * as runner from "node:test";
import type { SuiteContext, TestContext } from "node:test";
import { inspect } from "node:util";

const LEVELS = ["log", "info", "warn", "error", "debug"] as const;
type Level = (typeof LEVELS)[number];

export interface ConsoleLine {
  level: Level;
  /** Its arguments as text, joined as the console joins them. */
  text: string;
  /** What was handed to the console, for a test about an argument itself. */
  args: unknown[];
}

export interface ConsoleRecord {
  /** Every line, in order. Emptied with `.length = 0`; the two below read from it. */
  readonly lines: ConsoleLine[];
  /** The text of every line, or of those at the levels named. */
  text(...levels: Level[]): string[];
  /** The text of every line holding `pattern` (a tag, say) or matching it, at any level. */
  matching(pattern: string | RegExp): string[];
}

/** One console argument as text, losslessly: strings as they are, an Error as
 *  "Name: message", anything else through util.inspect so an object's fields
 *  show. String() and Array#join print "[object Object]" for an object, which
 *  is how a credential-leak guard fails to see `console.warn("x", { password })`. */
export function formatConsoleArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return String(arg);
  return inspect(arg, { depth: null, breakLength: Infinity });
}

/** A console method put in to watch what is written, not to print it, says so by
 *  carrying `hears`: the recorder tells it every line, though nothing is printed.
 *  installDom's (renderer/test-dom.ts) fails a file for a React act warning. */
export type WatchingMethod = ((...args: unknown[]) => void) & { hears?: (...args: unknown[]) => void };

/** Node gives a test's context its verdict; its typings leave it out. */
type Judged = TestContext & { readonly passed: boolean };

/** A test that has ended and what it wrote, until the file does: a hook that runs after
 *  the recorder's own can still fail it. */
const ended: { t: Judged; wrote: ConsoleLine[] }[] = [];
const printed = new Set<ConsoleLine>();
let installed = false;

function print(whose: string, wrote: ConsoleLine[]): void {
  const lines = wrote.filter((l) => !printed.has(l));
  if (lines.length === 0) return;
  for (const l of lines) printed.add(l);
  // A line's own line breaks are indented, so that none of it reads as another line.
  const shown = lines.map((l) => `  ${l.level} ${l.text.replaceAll("\n", "\n    ")}\n`);
  process.stderr.write(`recordConsole: what ${whose} wrote to the console:\n${shown.join("")}`);
}

function printIfFailed({ t, wrote }: (typeof ended)[number]): void {
  if (!t.passed) print(`"${t.name}", which failed,`, wrote);
}

function end(t: Judged, wrote: ConsoleLine[]): void {
  if (ended.length === 0) process.once("exit", () => ended.forEach(printIfFailed));
  ended.push({ t, wrote });
  printIfFailed({ t, wrote });
}

/**
 * Record everything written to the console, and print none of it unless a test fails.
 *
 * With `t`, a test's context or a beforeEach hook's, it lasts until that test ends.
 * Without, it stands for the whole file: call it once, at the top, above any import whose
 * loading writes. One at a time: a second, in the same test or the same file, throws. A
 * test that needs only what one call wrote empties `lines` before the call.
 */
export function recordConsole(t?: TestContext | SuiteContext): ConsoleRecord {
  if (installed) throw new Error("recordConsole is already installed: one for a file, or one for a test, not both. Read the one there is, and empty its lines to start again");
  // The file's own context is a TestContext too, by the name <root>.
  if (t && (!("after" in t) || t.name === "<root>")) throw new Error(`recordConsole was handed the context of a file or a describe ("${t.name}"), which no one test ends: hand it a test's or a beforeEach hook's, or call it with none at the top of the file`);
  // Not in every Node 24, where this mistake shows as the next recorder's "already installed".
  if (!t && runner.getTestContext?.()) throw new Error("recordConsole was called with no context inside a test, a hook or a describe: hand it `t`, or call it at the top of the file");

  const lines: ConsoleLine[] = [];
  /** The same lines, for the printout: a test empties its own. */
  const wrote: ConsoleLine[] = [];
  /** What the last test of a whole file wrote, still open for the hooks after ours. */
  let tail: ConsoleLine[] = [];
  let over = false;
  const before = Object.fromEntries(LEVELS.map((level) => [level, console[level]])) as Record<Level, WatchingMethod>;
  for (const level of LEVELS) {
    console[level] = (...args: unknown[]) => {
      // Kept by code that read the method while it was in: the test it was for has ended.
      if (over) return before[level].apply(console, args);
      const line = { level, text: args.map(formatConsoleArg).join(" "), args };
      lines.push(line);
      wrote.push(line);
      tail.push(line);
      before[level].hears?.(...args);
    };
  }
  installed = true;
  const restore = (): void => {
    Object.assign(console, before);
    over = true;
    installed = false;
  };

  if (t) {
    const test = t as Judged;
    test.after(() => {
      restore();
      end(test, wrote);
    });
  } else {
    // A test's own lines run from the end of the test before it, so what a hook wrote for
    // it is with them, and an outer test's hold its subtests'.
    const from = new WeakMap<object, number>();
    let last = 0;
    let file: Judged | undefined;
    runner.before((c) => void (file = c as Judged));
    runner.beforeEach((c) => {
      from.set(c, last);
      tail = [];
    });
    runner.afterEach((c) => {
      tail = wrote.slice(from.get(c));
      end(c as Judged, tail);
      last = wrote.length;
    });
    const printFile = (): void => print("the file, which failed,", wrote.slice(last));
    // A file that throws while loading ends with no exit event.
    process.once("uncaughtExceptionMonitor", printFile);
    // On exit, not in after(): the file's own teardown still stops services, which write.
    process.once("exit", () => {
      restore();
      // The exit code is still 0 here when a teardown failed; the file's context says so.
      if (file && !file.passed) printFile();
    });
  }

  return {
    lines,
    text: (...levels) => lines.filter((l) => levels.length === 0 || levels.includes(l.level)).map((l) => l.text),
    matching: (pattern) => lines.map((l) => l.text).filter((text) => (typeof pattern === "string" ? text.includes(pattern) : text.search(pattern) !== -1)),
  };
}
