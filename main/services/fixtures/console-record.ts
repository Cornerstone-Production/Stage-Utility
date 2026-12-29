// console-record.ts — what a test's code wrote to the console.
//
//   const said = recordConsole(t);
//   …
//   assert.deepEqual(said.text("error"), []);
//   assert.equal(said.matching("[updater] waiting").length, 1);
//   assert.ok(!said.everything().includes(PASSWORD));
//
// EVERY LINE IS RECORDED, at every level and in order. There is no list of levels to
// hand it: a line at a level nobody thought of is the one a test most needs to see.
// Ask about the level at the assertion. "Nothing was logged" is
// `deepEqual(said.text(), [])`, whose message shows the line there was.
//
// A SECRET IS LOOKED FOR IN `everything()`. The console prints an Error with its stack, and
// `text()` leaves the stack out: its paths and line numbers would be in every comparison.
// A stack also keeps the message its Error had when the stack was first read, so a message
// cleaned after that is still there in full.
//
// A LINE NOBODY ASKED ABOUT IS NOT LOST. While all is well the console is quiet. When a
// test fails, what it wrote is printed to stderr as it ends. Under a recorder for
// the whole file nothing guesses whose line is whose: the whole record is printed, in
// order, with a mark where each test started.
//
// No DOM and no Testing Library here: main, renderer and scripts tests all import this.

import { writeSync } from "node:fs";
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
  /** Every line, in order. Emptied with `.length = 0`; the three below read from it. */
  readonly lines: ConsoleLine[];
  /** The text of every line, or of those at the levels named. */
  text(...levels: Level[]): string[];
  /** The text of every line holding `pattern` (a tag, say) or matching it, at any level. */
  matching(pattern: string | RegExp): string[];
  /** Every line, and the stack of every Error in one: its cause's and its nested errors'
   *  too, however deep. For "this secret was never written", and for nothing else. */
  everything(): string;
}

/** The errors the argument being written out has shown: one may hold itself, or many the same one. */
const seen = new Set<Error>();
let withStacks = false;

/** "Name: message", then what else it carries: its own fields, its cause, an
 *  AggregateError's errors. Its stack only for `everything()`. */
function errorText(err: Error): string {
  if (seen.has(err)) return "[shown above]";
  seen.add(err);
  const head = withStacks ? `${String(err)}\n${String(err.stack)}` : String(err);
  const { name: _, message: _m, stack: _s, ...own } = Object.getOwnPropertyDescriptors(err);
  if (Reflect.ownKeys(own).length === 0) return head;
  for (const key of Reflect.ownKeys(own)) (own as Record<PropertyKey, PropertyDescriptor>)[key]!.enumerable = true;
  return `${head} ${shown(Object.defineProperties({}, own))}`;
}

/** A value with nothing cut: every depth, every item, every character. */
const shown = (value: unknown): string => inspect(value, { depth: null, breakLength: Infinity, maxArrayLength: null, maxStringLength: null });

/** One console argument as text, losslessly: strings as they are, an Error as errorText
 *  has it, wherever it is, and anything else through util.inspect so an object's fields
 *  show. String() and Array#join print "[object Object]" for an object, which is how a
 *  credential-leak guard fails to see `console.warn("x", { password })`. */
export function formatConsoleArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  seen.clear();
  // inspect asks the value how to print it, and has no other way to be told about errors.
  Object.defineProperty(Error.prototype, inspect.custom, { value: function (this: Error) { return errorText(this); }, configurable: true });
  try {
    return shown(arg);
  } finally {
    delete (Error.prototype as { [inspect.custom]?: unknown })[inspect.custom];
  }
}

function withItsStacks(arg: unknown): string {
  withStacks = true;
  try {
    return formatConsoleArg(arg);
  } finally {
    withStacks = false;
  }
}

/** A console method put in to watch what is written, not to print it, says so by
 *  carrying `hears`: the recorder tells it every line, though nothing is printed.
 *  installDom's (renderer/test-dom.ts) fails a file for a React act warning. The
 *  recorder's own carry one too, for the method below: something put on top of one may
 *  put it back after its test has ended, for the next recorder to find. */
export type WatchingMethod = ((...args: unknown[]) => void) & { hears?: (...args: unknown[]) => void };

/** Node gives a test's context its verdict; its typings leave it out. */
type Judged = TestContext & { readonly passed: boolean };

/** Each recorder's say as the file ends, given its exit code. Not only in a hook: one that
 *  throws, or process.exit, keeps every later hook from running. Not only here: a file
 *  with a timer or a server left open is killed, and never exits. The one record still
 *  lost is a failure outside the test's own body, in a later hook say, in such a file. */
const atExit: ((code: number) => void)[] = [];
process.once("exit", (code) => atExit.forEach((say) => say(code)));
let installed = false;

/** Print `wrote` and empty it, so that no line is printed twice. */
function print(whose: string, wrote: string[]): void {
  if (!wrote.some((l) => l.startsWith(" "))) return;
  let rest = Buffer.from(`recordConsole: what ${whose} wrote to the console:\n${wrote.splice(0).join("")}`);
  // Not process.stderr.write: into a pipe it returns before all is out, and the exit cuts it.
  while (rest.length > 0) {
    try {
      rest = rest.subarray(writeSync(2, rest));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e; // the pipe is full: again
    }
  }
}

/**
 * Record everything written to the console, and print none of it unless something fails.
 *
 * With `t`, a test's context or a beforeEach hook's, it lasts until that test ends.
 * Without, it stands for the whole file, and for tests that run side by side: call it
 * once, at the top, above any import whose loading writes and above installDom, whose
 * teardown would take it out. One at a time: a second, in the same test or the same file,
 * throws. A test that needs only what one call wrote empties `lines` before the call.
 */
export function recordConsole(t?: TestContext | SuiteContext): ConsoleRecord {
  if (installed) throw new Error("recordConsole is already installed: one for a file, or one for a test, not both. Read the one there is, and empty its lines to start again");
  // The file's own context is a TestContext too, by the name <root>.
  if (t && (!("after" in t) || t.name === "<root>")) throw new Error(`recordConsole was handed the context of a file or a describe ("${t.name}"), which no one test ends: hand it a test's or a beforeEach hook's, or call it with none at the top of the file`);
  // Not in every Node 24, where this mistake shows as the next recorder's "already installed".
  if (!t && runner.getTestContext?.()) throw new Error("recordConsole was called with no context inside a test, a hook or a describe: hand it `t`, or call it at the top of the file");
  const before = Object.fromEntries(LEVELS.map((level) => [level, console[level]])) as Record<Level, WatchingMethod>;
  if (!t && before.error.hears) throw new Error("recordConsole for a whole file goes above installDom, whose teardown would take it out");

  const lines: ConsoleLine[] = [];
  /** The same lines as they print: a test empties its own. */
  const wrote: string[] = [];
  let over = false;
  for (const level of LEVELS) {
    const hears = (...args: unknown[]): void => before[level].hears?.(...args);
    const record = (...args: unknown[]): void => {
      // Kept by code that read the method while it was in: the test it was for has ended.
      if (over) return before[level].apply(console, args);
      const line = { level, text: args.map(formatConsoleArg).join(" "), args };
      lines.push(line);
      // A line's own line breaks are indented, so that none of it reads as another line.
      wrote.push(`  ${level} ${line.text.replaceAll("\n", "\n    ")}\n`);
      hears(...args);
    };
    console[level] = Object.assign(record, { hears });
  }
  installed = true;
  const restore = (): void => {
    Object.assign(console, before);
    over = true;
    installed = false;
  };

  if (t) {
    const test = t as Judged;
    const say = (): void => void (test.passed || print(`"${test.name}", which failed,`, wrote));
    atExit.push(say);
    test.after(() => {
      restore();
      say();
    });
  } else {
    let file: Judged | undefined;
    runner.before((c) => void (file = c as Judged));
    runner.beforeEach((c) => void wrote.push(`"${c.name}" starts\n`));
    const printAll = (): void => print("this file, where something failed,", wrote);
    // Each of these prints the record so far, and the exit prints the rest. A file that
    // throws while loading ends with no exit event.
    runner.afterEach((c) => void ((c as Judged).passed || printAll()));
    process.on("uncaughtExceptionMonitor", printAll);
    atExit.push((code) => {
      restore();
      // The code is still 0 when only a teardown failed; the file's context says so.
      if (code !== 0 || file?.passed === false) printAll();
    });
  }

  return {
    lines,
    text: (...levels) => lines.filter((l) => levels.length === 0 || levels.includes(l.level)).map((l) => l.text),
    everything: () => lines.map((l) => [l.text, ...l.args.map(withItsStacks)].join("\n")).join("\n"),
    matching: (pattern) => lines.map((l) => l.text).filter((text) => (typeof pattern === "string" ? text.includes(pattern) : text.search(pattern) !== -1)),
  };
}
