// log-rows.ts — turn raw buffer lines into the rows the /log viewer draws.
//
// Inlined into /log via toString(): the body must be self-contained (no imports, no
// module helpers, no inner functions or object spread), so the browser runs the
// function the tests run. Types on the signature are stripped before toString().

export interface DecoratedLogRow {
  seq: number;
  level: string;
  msg: string;
  /** The `[tag]` a line opens with (without the brackets), or "" when untagged. */
  tag: string;
  /** YYYY-MM-DD in the app's zone, or "" when the timestamp did not parse. */
  day: string;
  /** HH:MM:SS in the app's zone. */
  time: string;
  /** First row of a new calendar day — the page draws a date separator above it. */
  newDay: boolean;
  /** Earlier than the row above: replayed blocks. Marked, never re-sorted. */
  backwards: boolean;
}

export interface RawLogLine {
  seq: number;
  t: string;
  level: string;
  msg: string;
}

/**
 * Annotate lines with tag, day/time in `timeZone`, day boundaries and backwards jumps.
 * `timeZone` is the APP zone, not the viewer's; an unusable one falls back to the
 * viewer's own, since a slightly wrong clock beats a blank page.
 */
export function decorateLogLines(lines: RawLogLine[], timeZone: string): DecoratedLogRow[] {
  // en-CA renders YYYY-MM-DD, which compares as a plain string.
  //
  // No inner functions or spread: the bundler emits __name() helpers the page lacks;
  // log-rows.test.ts evaluates the emitted source in an empty scope.
  var dayOpts: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: timeZone || undefined,
  };
  var timeOpts: Intl.DateTimeFormatOptions = {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: timeZone || undefined,
  };
  var dayFmt: Intl.DateTimeFormat | null;
  var timeFmt: Intl.DateTimeFormat | null;
  try {
    dayFmt = new Intl.DateTimeFormat("en-CA", dayOpts);
    timeFmt = new Intl.DateTimeFormat("en-GB", timeOpts);
  } catch {
    dayOpts.timeZone = undefined;
    timeOpts.timeZone = undefined;
    try {
      dayFmt = new Intl.DateTimeFormat("en-CA", dayOpts);
      timeFmt = new Intl.DateTimeFormat("en-GB", timeOpts);
    } catch {
      dayFmt = null;
      timeFmt = null;
    }
  }

  var rows: DecoratedLogRow[] = [];
  var prevDay: string | null = null;
  var prevMs: number | null = null;

  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    var ms = Date.parse(l.t);
    var ok = !isNaN(ms);
    var d = ok ? new Date(ms) : null;
    var day = ok && dayFmt ? dayFmt.format(d as Date) : "";
    var time = ok && timeFmt ? timeFmt.format(d as Date) : "--:--:--";
    var m = /^\[([^\]\s]+)\]/.exec(l.msg);
    rows.push({
      seq: l.seq,
      level: l.level,
      msg: l.msg,
      tag: m ? m[1] : "",
      day: day,
      time: time,
      // An unreadable timestamp never opens a day or counts as a jump.
      newDay: ok && day !== prevDay,
      backwards: ok && prevMs !== null && ms < prevMs,
    });
    if (ok) {
      prevDay = day;
      prevMs = ms;
    }
  }
  return rows;
}
