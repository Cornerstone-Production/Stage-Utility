// Nothing in the renderer reads a date or time of an instant in the BROWSER's zone
// without saying so.
//
// A time of day written by `getHours()`, `toLocaleTimeString()` or a bare
// `new Intl.DateTimeFormat(undefined, { hour })` is drawn in the machine the page
// is open on. On a kiosk in UTC under a venue set to Chicago that is the wrong
// evening, and next to a clock that reads the app's zone it is two answers on one
// screen. Dates and times go through clock-format (`formatClock`, `formatDate`,
// `formatDateTime`), or through the zoned helpers in app-timezone with a zone in
// hand.
//
// The scan walks the parsed tree, so a comment naming `getHours` satisfies and
// breaks nothing. It matches a CALL by its method name, and a zone-less
// Intl.DateTimeFormat by its options literal; it cannot see a Date method behind a
// helper, so a new site that builds its own wrapper is not caught. The list below
// is the EXACT set of calls that remain and why each is right, sorted, one per
// line: a new entry is a decision, and so is a removal.
//
// Blind spots, so nobody reads the list as more than it is: a `toLocaleString` on a
// VARIABLE (only a literal `new Date(...)` receiver is recognised, because numbers
// share the method), a conditional zone spread (`...(tz ? { timeZone: tz } : {})`
// is trusted), and a Date method behind a helper. The second half of this file
// pins the five readings that keep the viewer's zone on purpose.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import ts from "typescript";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RENDERER = path.resolve(HERE, "..");

/** Date methods that answer in the machine's zone. */
const HOST_ZONE_METHODS = new Set([
  "getDate", "getDay", "getFullYear", "getHours", "getMinutes", "getMonth", "getSeconds",
  "getTimezoneOffset", "setDate", "setHours", "setMinutes", "setMonth", "toDateString", "toLocaleDateString",
  "toLocaleTimeString", "toTimeString",
]);

/**
 * Every remaining call, `file  expression`, sorted. Each is a calendar date or an
 * hour BUILT from local parts and read back in the same zone (so no zone is
 * involved), never an instant from the server.
 */
const LOCAL_BY_CONSTRUCTION = [
  "components/history-calendar.tsx  new Date(view.y, view.m + 1, 0).getDate()",
  "components/history-calendar.tsx  new Date(view.y, view.m, 1).getDay()",
  "components/history-calendar.tsx  p.getFullYear()",
  "components/history-calendar.tsx  p.getFullYear()",
  "components/history-calendar.tsx  p.getMonth()",
  "components/history-calendar.tsx  p.getMonth()",
  "settings/sections/history-trends/trends-card.tsx  d.toLocaleDateString(undefined, { month: \"short\", day: \"numeric\" })",
  "settings/sections/overview-data.ts  d.toLocaleDateString(undefined, { month: \"short\", day: \"numeric\" })",
  "settings/sections/service-history-section.tsx  d.toLocaleDateString(undefined, { month: \"long\", year: \"numeric\" })",
  "settings/sections/service-history-section.tsx  d.toLocaleDateString(undefined, { weekday: \"short\", month: \"short\", day: \"numeric\", year: \"numeric\" })",
];

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "test-fixtures") out.push(...walkFiles(full));
    } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

/** The host-zone reads in one file's source, as `expression` text. */
export function hostZoneReads(source: string): string[] {
  const sf = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const squash = (n: ts.Node) => n.getText(sf).replace(/\s+/g, " ");
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const receiver = n.expression.expression;
      const isDateCtor = ts.isNewExpression(receiver) && ts.isIdentifier(receiver.expression) && receiver.expression.text === "Date";
      if (HOST_ZONE_METHODS.has(method) || (method === "toLocaleString" && isDateCtor)) found.push(squash(n));
    }
    // `new Intl.DateTimeFormat(locale, { ...literal })` with no zone in it. A spread
    // may carry one (clockOptions), so it is trusted; a literal that names neither is not.
    if (ts.isNewExpression(n) && /^Intl\.DateTimeFormat$/.test(n.expression.getText(sf))) {
      const opts = n.arguments?.[1];
      if (opts && ts.isObjectLiteralExpression(opts)) {
        const names = opts.properties.map((p) => (ts.isSpreadAssignment(p) ? "..." : p.name?.getText(sf)));
        if (!names.includes("timeZone") && !names.includes("...")) found.push(squash(n));
      } else if (!opts) {
        found.push(squash(n));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("a date or time of an instant is not read in the browser's zone", () => {
  it("the scan finds what it is for", () => {
    // The guard's own proof: each shape, and a comment that names one.
    const bad = `
      // d.getHours() in a comment is nothing
      const a = new Date(x).getHours();
      const b = d.toLocaleTimeString();
      const c = new Date(x).toLocaleString(undefined, { hour: "numeric" });
      const e = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).format(x);
      const f = new Intl.DateTimeFormat().format(x);
    `;
    assert.equal(hostZoneReads(bad).length, 5);
    const fine = `
      const a = new Intl.DateTimeFormat(undefined, { hour: "numeric", timeZone: tz }).format(x);
      const b = new Intl.DateTimeFormat(undefined, { ...clockOptions(o) }).format(x);
      const c = n.toLocaleString();
      const d = new Intl.DateTimeFormat(undefined, clockOptions(o)).format(x);
    `;
    assert.deepEqual(hostZoneReads(fine), []);
  });

  it("only the listed calls remain, exactly", () => {
    const found: string[] = [];
    for (const file of walkFiles(RENDERER)) {
      const rel = path.relative(RENDERER, file).split(path.sep).join("/");
      for (const read of hostZoneReads(fs.readFileSync(file, "utf8"))) found.push(`${rel}  ${read}`);
    }
    found.sort();
    assert.deepEqual(LOCAL_BY_CONSTRUCTION, [...LOCAL_BY_CONSTRUCTION].sort(), "the list is not sorted");
    assert.deepEqual(found, LOCAL_BY_CONSTRUCTION);
  });

  it("the readings that keep the viewer's zone on purpose are exactly these", () => {
    // They describe THIS session, not the venue (clock-format's viewerZone). Dropping
    // the call from one moves it to the app's zone with every test green, so the
    // set is pinned: each is a deliberate choice, and so is a change to the list.
    const callers: string[] = [];
    for (const file of walkFiles(RENDERER)) {
      const rel = path.relative(RENDERER, file).split(path.sep).join("/");
      const sf = ts.createSourceFile("x.tsx", fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "viewerZone") callers.push(rel);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    callers.sort();
    assert.deepEqual(callers, [
      "app/score-activity.tsx",
      "app/video-feeds/feed-list.tsx",
      "app/video-feeds/relay-status.tsx",
      "components/integrations-panel.tsx",
      "settings/sections/advanced-section.tsx",
      "settings/sections/advanced-section.tsx",
      "settings/sections/advanced-section.tsx",
      "settings/sections/automation-section.tsx",
      "settings/sections/automation-section.tsx",
    ]);
  });
});
