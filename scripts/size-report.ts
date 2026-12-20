// Code, comment and blank lines by review area, for production code and for tests.
//
//   npx tsx scripts/size-report.ts            production and tests by area, then the 20 largest production files
//   npx tsx scripts/size-report.ts --json     the same data as JSON
//   npx tsx scripts/size-report.ts --area 5   one area's files, largest first (0 lists "other")
//
// Reads what `git ls-files` lists, so build output and node_modules are never counted. A line is
// comment if it has comment text and nothing else, blank if it is whitespace, otherwise code.
// TypeScript and JavaScript are read by the TypeScript parser, so a `//` inside a string or a
// regex is not a comment; Swift, CSS and shell are judged by how the line starts.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isMain } from "./is-main.ts";

export type Kind = "code" | "comment" | "blank";
const SCRIPT_KIND: Record<string, ts.ScriptKind> = { ".ts": ts.ScriptKind.TS, ".tsx": ts.ScriptKind.TSX, ".js": ts.ScriptKind.JS, ".mjs": ts.ScriptKind.JS, ".cjs": ts.ScriptKind.JS };
// Languages read by line: what starts a comment line, and a block comment's delimiters. CSS selectors begin with `#`, so CSS has no line marker.
const LINE_COMMENT: Record<string, string> = { ".swift": "//", ".sh": "#", ".ps1": "#" };
const BLOCK_COMMENT: Record<string, [string, string]> = { ".swift": ["/*", "*/"], ".css": ["/*", "*/"], ".ps1": ["<#", "#>"] };
const supported = (file: string) => path.extname(file) in SCRIPT_KIND || path.extname(file) in LINE_COMMENT || path.extname(file) in BLOCK_COMMENT;

/** The source with every comment overwritten by spaces, line breaks kept. */
function withoutComments(source: string, file: string): string {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, SCRIPT_KIND[path.extname(file)]);
  const ranges: ts.CommentRange[] = [];
  const walk = (node: ts.Node) => {
    for (const child of node.getChildren(sf)) {
      if (child.kind === ts.SyntaxKind.JsxText || (child.kind >= ts.SyntaxKind.FirstJSDocNode && child.kind <= ts.SyntaxKind.LastJSDocNode)) continue;
      // Comments sit in the trivia before a token: those after a line break are "leading", those before it "trailing" the token ahead. The end-of-file token can carry a dangling JSDoc, so it is not walked into.
      if (child.kind === ts.SyntaxKind.EndOfFileToken || child.getChildCount(sf) === 0) ranges.push(...(ts.getLeadingCommentRanges(source, child.pos) ?? []), ...(ts.getTrailingCommentRanges(source, child.pos) ?? []));
      else walk(child);
    }
  };
  walk(sf);
  let out = source;
  for (const { pos, end } of ranges) out = out.slice(0, pos) + out.slice(pos, end).replace(/[^\n]/g, " ") + out.slice(end);
  return out;
}

/** One entry per line of `source`, by the rules of the language `file`'s extension names. */
export function classify(source: string, file: string): Kind[] {
  const ext = path.extname(file);
  const lines = source.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (!(ext in SCRIPT_KIND)) {
    let close = ""; // the delimiter that ends the block comment the previous line left open
    return lines.map((line) => {
      const text = line.trim();
      const [open, end] = BLOCK_COMMENT[ext] ?? ["", ""];
      if (text === "") return "blank";
      if (close === "" && open && text.startsWith(open)) close = end;
      const inBlock = close !== "";
      if (inBlock && text.includes(close, 1)) close = "";
      return inBlock || (LINE_COMMENT[ext] && text.startsWith(LINE_COMMENT[ext])) ? "comment" : "code";
    });
  }
  const masked = withoutComments(source, file).split("\n");
  return lines.map((line, i) => (line.trim() === "" ? "blank" : masked[i].trim() === "" ? "comment" : "code"));
}

export const AREA_NAMES = [
  "stage controller and Planning Center",
  "recorders, history and attendance",
  "integrations",
  "video and outputs",
  "server, routes and stores",
  "automation and Companion",
  "ServiceCue and StagePlots publishing, the Worker",
  "renderer layout and objects",
  "layout editor",
  "settings sections",
  "app shell, lib and components",
  "Mac helper and kiosk scripts",
  "tooling scripts",
  "styles",
];

/**
 * Path rules sorted by area; the first that matches wins, so a narrow rule for an earlier area
 * claims its files from a broad rule for a later one. The last two are what no rule claims: the
 * rest of main/ is the server's, a loose renderer file is the shell's.
 */
export const AREA_RULES: [number, RegExp][] = [
  [1, /^main\/services\/(stage-controller|pco-|upcoming-plans|plan-export|plan-note-checklist|roster-|owned-press-plan|automation-pco-items|automation-plan-times|automation-roster-match)/],
  [1, /^main\/types\/(pco|stage|live)\.ts$/],
  [1, /^renderer\/(main\/(pco-|use-plan-)|settings\/sections\/(export-plan|pco-|plan-)|app\/mic-slots\/plan-check)/],
  [2, /^main\/services\/(service-recorder|service-timeline-|[a-z-]+-recorder|history-|attendance-|spl-|trends-prefs|calendar-)/],
  [2, /^main\/types\/(history|calendar|trends-prefs)\.ts$/],
  [3, /^main\/(providers|services\/(integration-|prodcom|sensource|propresenter|pvp-|reaper|obs-|osc-|rosstalk-|smaart|tsl-|resi-|youtube-|scores-|espn|safespace|wireless-|device-manager|console-scan))/],
  [3, /^main\/types\/(integrations|pvp|osc|rosstalk|scores|devices)\.ts$/],
  [4, /^main\/services\/(video\/|output-|display-presence|screen-|kiosk-)/],
  [4, /^main\/types\/(video|output-)/],
  [5, /^main\/services\/(remote-server|event-stream|static-files|routes\/|data-store|store|config-snapshot|update\/|archive\/)/],
  [6, /^main\/services\/(automation-|companion-|cue-|builtin-cues|action-)/],
  [6, /^main\/types\/(automation|object-capabilities)\.ts$/],
  [7, /^(main\/services\/(servicecue|stageplots|publish)|main\/types\/(servicecue|stageplots)|publish\/servicecue\/|renderer\/public\/)/],
  [8, /^renderer\/main\//],
  [9, /^renderer\/editor\//],
  [10, /^renderer\/settings\//],
  [11, /^renderer\/(app|lib|components)\//],
  [12, /^(helper|scripts\/kiosk)\//],
  [13, /^scripts\//],
  [14, /\.css$/],
  [5, /^main\//],
  [11, /^renderer\//],
];

/** The area (1-14) a repo-relative path belongs to, or 0 for "other". */
export const areaOf = (file: string): number => AREA_RULES.find(([, re]) => re.test(file))?.[0] ?? 0;

/** Tests, and what only tests use: fixtures, harnesses and helpers. Decided by path alone. */
const isTest = (file: string) =>
  /\.test\.(ts|tsx|mjs)$/.test(file) ||
  /(^|\/)(fixtures|test-fixtures|test|Tests)\//.test(file) ||
  /(^|\/)test-[^/]*\.(ts|tsx)$/.test(file) ||
  /-(test-helpers|harness)\.(ts|tsx)$/.test(file) ||
  /-fixture\.ts$/.test(file);

/** Whether the report counts the file, and as what. */
export function kindOf(file: string): "production" | "test" | undefined {
  const counted = /^(main|renderer|helper|scripts|publish\/servicecue)\//.test(file) && !/(^|\/)(node_modules|Vendor|dist|build)\//.test(file) && supported(file);
  return counted ? (isTest(file) ? "test" : "production") : undefined;
}

interface Totals { files: number; code: number; comment: number; blank: number }
interface FileCount extends Totals { file: string; area: number }
interface AreaRow extends Totals { area: number; name: string }

function collect(root: string): Record<"production" | "test", FileCount[]> {
  const out: Record<"production" | "test", FileCount[]> = { production: [], test: [] };
  for (const file of execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0")) {
    const kind = kindOf(file);
    if (!kind || !fs.existsSync(path.join(root, file))) continue; // a tracked file deleted in the working tree is not counted
    const row = { file, area: areaOf(file), files: 1, code: 0, comment: 0, blank: 0 };
    for (const k of classify(fs.readFileSync(path.join(root, file), "utf8"), file)) row[k]++;
    out[kind].push(row);
  }
  return out;
}

const sum = (rows: Totals[]): Totals => ({ files: rows.reduce((a, r) => a + r.files, 0), code: rows.reduce((a, r) => a + r.code, 0), comment: rows.reduce((a, r) => a + r.comment, 0), blank: rows.reduce((a, r) => a + r.blank, 0) });
const largestFirst = (rows: FileCount[]) => [...rows].sort((a, b) => b.code - a.code || a.file.localeCompare(b.file));
const byArea = (rows: FileCount[]): AreaRow[] =>
  [...AREA_NAMES.keys(), -1].map((i) => ({ area: i + 1, name: AREA_NAMES[i] ?? "other", ...sum(rows.filter((r) => r.area === i + 1)) })).filter((r) => r.area > 0 || r.files > 0);

const n = (v: number) => v.toLocaleString("en-US");
const cells = (t: Totals, bold = false) => [t.code, t.comment, t.blank].map((v) => (bold ? `**${n(v)}**` : n(v)));
const row = (...c: string[]) => `| ${c.join(" | ")} |`;

function areaTable(title: string, rows: FileCount[]): string {
  const lines = byArea(rows).map((r) => row(r.area === 0 ? "other" : `${r.area}. ${r.name}`, n(r.files), ...cells(r)));
  const total = sum(rows);
  return [`### ${title}`, "", row("Area", "Files", "Code", "Comment", "Blank"), "|---|---:|---:|---:|---:|", ...lines, row(`**${title} total**`, `**${n(total.files)}**`, ...cells(total, true))].join("\n");
}

const fileTable = (rows: FileCount[]) => ["| File | Code | Comment | Blank |", "|---|---:|---:|---:|", ...rows.map((r) => row(r.file, ...cells(r)))].join("\n");

function main(): void {
  const args = process.argv.slice(2);
  const { production, test } = collect(execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim());
  const json = args.includes("--json");
  const at = args.indexOf("--area");
  if (at >= 0) {
    const area = Number(args[at + 1]);
    if (!Number.isInteger(area) || area < 0 || area > AREA_NAMES.length) {
      console.error(`size-report: --area takes 1-${AREA_NAMES.length}, or 0 for other`);
      process.exitCode = 2;
      return;
    }
    const [p, t] = [production, test].map((rows) => largestFirst(rows.filter((r) => r.area === area)));
    const label = (rows: FileCount[]) => `${n(rows.length)} files, ${cells(sum(rows)).join(" / ")}`;
    console.log(json ? JSON.stringify(p, null, 2) : `### Area ${area}: ${AREA_NAMES[area - 1] ?? "other"}\n\nProduction: ${label(p)}\n\n${fileTable(p)}\n\nTests: ${label(t)}\n\n${fileTable(t)}`);
    return;
  }
  const top = largestFirst(production).slice(0, 20);
  console.log(
    json
      ? JSON.stringify({ production: { areas: byArea(production), total: sum(production) }, tests: { areas: byArea(test), total: sum(test) }, largestProduction: top, files: { production: largestFirst(production), tests: largestFirst(test) } }, null, 2)
      : [areaTable("Production", production), areaTable("Tests", test), `### 20 largest production files by code lines\n\n${fileTable(top)}`].join("\n\n"),
  );
}

if (isMain(import.meta.url, process.argv[1])) main();
