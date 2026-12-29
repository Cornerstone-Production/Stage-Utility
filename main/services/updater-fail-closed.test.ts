// THE AUTO-APPLY INVARIANT, one row per state (Updater.autoApplyRefusal): the schedule
// applies a release only when it can positively read that the release has not already
// failed or been left unfinished here. Each row builds its state through the real
// updater (git, GitHub and the spawn are stubs; the data dir and the update record are
// real files), then reads five things:
//
//   applies   what the schedule's gate (auto-apply-gate.ts, the one the controller's
//             update tick calls) decides from the row's status, in its hour
//   blocked   status.autoApplyBlocked: the panel's sentence and the schedule's
//             "auto-update waits:" line are both autoApplyWaitSentence of it
//   panel     the failure notice: "failed", "unfinished" or none
//   log       the tagged line the row's cause is said on
//   works     the operator's Update now / Try again: it spawns, or why it cannot
//
// An installed run is never shown as failed ("panel: none" on those rows), and a
// failure is never hidden. Rows sorted by name, one per line: a new state is a new line.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { execFileSync, spawn as realSpawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole } from "./fixtures/console-record.js";
import { until } from "./fixtures/within.js";
import { killIfStillOurs, ownProcess, pidOrThrow } from "./fixtures/own-process.js";

const TMP = tempDataDir("stage-fail-closed-", { home: true });
const ROOT = path.join(TMP, "app");
fs.mkdirSync(path.join(ROOT, ".git"), { recursive: true });
fs.mkdirSync(path.join(ROOT, "scripts"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "package.json"), "{}");
for (const script of ["update.sh", "update.ps1"]) fs.writeFileSync(path.join(ROOT, "scripts", script), "");
process.env.STAGE_UTILITY_ROOT = ROOT;
process.env.STAGE_UTILITY_INSTALL_KIND = "git";

const { APP_ROOT } = await import("./app-root.js");
assert.equal(APP_ROOT, ROOT, "app-root.ts was loaded before the synthetic root was set");
const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");
const { updateNoticesStore } = await import("./update-notices-store.js");
const { autoApplyDecision } = await import("./auto-apply-gate.js");
const { autoApplyWaitSentence } = await import("./update/availability.js");
const { dismissJustUpdated } = await import("./update/running-notes.js");
const { platformAsset } = await import("./update/package-availability.js");
const { BREW_PATHS } = await import("./update/homebrew-strategy.js");
import type { AutoApplyBlocked, UpdateStatus } from "../types/state.js";

const OLD = "v1.10.0-beta.30";
const NEW = "v1.10.0-beta.31";
const RELEASES = parseReleases([
  { tag_name: NEW, name: NEW, draft: false, published_at: "2026-08-13T00:00:00Z", body: "## Fixed\n\n- **x** — the newest fix" },
  { tag_name: OLD, name: OLD, draft: false, published_at: "2026-08-12T00:00:00Z", body: "## Fixed\n\n- **y** — an older fix" },
]);
const HEAD_SHA = "f".repeat(40);
const BUILT_REV = path.join(ROOT, "build", ".built-rev");
const RESULT = path.join(TMP, "update-result.json");
const PREV = `${RESULT}.prev`;
const NOTICES = path.join(TMP, "update-notices.json");

/** The world a row's updaters see; each row starts from `fresh()`. */
interface World {
  head: string;
  /** What the next run's script does: fails after moving HEAD, fails before, installs, or dies writing nothing. */
  outcome: "fail" | "fail-before-move" | "ok" | "dies" | "fetch-fails";
  /** When the next run says it finished, once; the clock otherwise. */
  finishAt: string | null;
  tagsFail: boolean;
  revParseFails: boolean;
  /** git fails asking whether this is a checkout at all, with no answer either way. */
  toplevelFails: boolean;
  offline: boolean;
  releasesFail: boolean;
  spawns: number;
}
let w: World;
const fresh = (): World => ({ head: OLD, outcome: "fail", finishAt: null, tagsFail: false, revParseFails: false, toplevelFails: false, offline: false, releasesFail: false, spawns: 0 });

async function git(args: string[]): Promise<string> {
  const a = args.join(" ");
  if (w.tagsFail && a.startsWith("tag --list")) throw new Error("fatal: malformed object name origin/main");
  if (w.offline && a.startsWith("fetch")) throw new Error("fatal: unable to access the remote: Could not resolve host");
  if (w.revParseFails && a === "rev-parse HEAD") throw new Error("fatal: bad object HEAD");
  if (w.toplevelFails && a === "rev-parse --show-toplevel") throw new Error("fatal: detected dubious ownership in repository");
  if (a === "rev-parse --show-toplevel") return APP_ROOT;
  if (a === "rev-parse --abbrev-ref HEAD") return "beta";
  if (a.startsWith("fetch")) return "";
  if (a.startsWith("tag --list")) return [NEW, OLD].join("\n");
  if (a.startsWith("describe")) return w.head;
  if (a === "rev-parse --short HEAD") return "abc1234";
  if (a === "rev-parse HEAD") return HEAD_SHA;
  if (a.startsWith("rev-parse --short")) return "def5678";
  if (a.startsWith("show -s")) return "2026-08-12T00:00:00Z";
  if (a.startsWith("rev-list --count")) return "1";
  if (a.startsWith("log")) return "fix(x): the newest fix";
  if (a === "status --porcelain") return "";
  throw new Error(`unexpected git call: git ${a}`);
}

/** An updater as a process running `version` sees it: a restart is a new one. */
function boot(version = OLD) {
  return new Updater({
    git,
    fetchReleases: async () => {
      if (w.releasesFail) throw new Error("Release check failed: GitHub answered 503");
      return RELEASES;
    },
    fetchTagCommit: async () => "a".repeat(40),
    version: () => version.slice(1),
    pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
    stallMs: 60_000,
    spawn: ((_c: string, _a: string[], o: { env: Record<string, string> }) => {
      w.spawns++;
      const outcome = w.outcome;
      const finishedAt = w.finishAt ?? new Date().toISOString();
      w.finishAt = null;
      if (outcome !== "dies") {
        setTimeout(() => {
          if (outcome === "fail") w.head = o.env.STAGE_UPDATE_TAG || NEW; // the move comes before the build that fails
          if (outcome === "ok") fs.writeFileSync(BUILT_REV, `${HEAD_SHA}\n`);
          // A deferred restart: the script leaves the marker and this process running.
          if (outcome === "ok" && o.env.STAGE_UPDATE_DEFER_RESTART) fs.writeFileSync(o.env.STAGE_UPDATE_RESTART_PENDING, "");
          const ok = outcome === "ok";
          // A fetch that failed changed nothing, and update.sh says so (untried).
          if (outcome === "fetch-fails") fs.writeFileSync(o.env.STAGE_UPDATE_RESULT, JSON.stringify({ ok: false, finishedAt, log: "[update] git fetch failed (offline?)", untried: true }));
          else fs.writeFileSync(o.env.STAGE_UPDATE_RESULT, JSON.stringify({ ok, finishedAt, log: ok ? "" : "[update] npm run build failed" }));
        }, 20);
      }
      return { unref() {}, on() {}, once() {} };
    }) as never,
  });
}

type Box = InstanceType<typeof Updater>;
/** The run over, and the record writes it queued (a failed run takes back its notice) on disk. */
async function settle(u: Box): Promise<void> {
  await until(() => u.getStatus().phase === "idle" && !(u as unknown as { monitor: { running(): boolean } }).monitor.running(), "the run to finish", 5000);
  await updateNoticesStore.update((c) => c);
}

/** NEW tried here and failed, as the scheduled check left it. */
async function failedNew(): Promise<Box> {
  const u = boot();
  await u.checkForUpdate();
  await u.applyUpdate();
  await settle(u);
  return u;
}

/** A restart: the store read again from disk, as a new process reads it. */
async function restart(): Promise<void> {
  await updateNoticesStore.reload();
  // A new process has not seen the corrupt file this one set aside, nor a read that failed.
  Object.assign(updateNoticesStore as unknown as Record<string, unknown>, { corruptLoad: false, readFailure: null, servedDefaults: null });
}

/** A run that never reported, update-notices.json then found corrupt and set aside with
 *  its "lost" mark failing to write (a full disk), and a restart: no record on disk,
 *  only its corrupt copy. The updater returned has run its first check. */
async function setAsideOnly(t: TestContext): Promise<Box> {
  const u0 = boot();
  await u0.checkForUpdate();
  w.outcome = "dies";
  await u0.applyUpdate();
  w.outcome = "fail";
  await updateNoticesStore.update((c) => c);
  fs.writeFileSync(NOTICES, "{not json");
  await updateNoticesStore.reload();
  const full = t.mock.method(updateNoticesStore, "update", async () => { throw Object.assign(new Error("ENOSPC: no space left on device, open 'update-notices.json'"), { code: "ENOSPC" }); });
  await boot().checkForUpdate();
  full.mock.restore();
  assert.ok(!fs.existsSync(NOTICES), "the store was still on disk before the restart");
  await restart();
  const b = boot();
  await b.checkForUpdate();
  return b;
}

/** What someone with the app open makes the tick write: the announcement (announce.ts). */
const announce = () => updateNoticesStore.update((cur) => ({ ...cur, announcedTag: NEW }));

interface Row {
  name: string;
  /** Builds the row's state, ending on the status the schedule reads. */
  arrange: (t: TestContext) => Promise<{ u: Box; s: UpdateStatus }>;
  applies: boolean;
  blocked: AutoApplyBlocked | undefined;
  panel: "failed" | "unfinished" | "none";
  log: RegExp | null;
  /** true: Update now / Try again spawns a run. A RegExp: it is refused, saying this. */
  works: true | RegExp;
}

// prettier-ignore
const ROWS: Row[] = [
  { name: "a later attempt of another release failed, the older failure on offer", arrange: async () => { const at = new Date(Date.now() - 60_000).toISOString(); fs.writeFileSync(RESULT, JSON.stringify({ ok: false, finishedAt: new Date().toISOString(), log: "[update] release-commit.txt.sig does not verify" })); await updateNoticesStore.update((c) => ({ ...c, lastAttempt: { tag: "v1.9.0", at, from: OLD, dismissed: false }, attempted: [NEW, "v1.9.0"], lastRunAt: at })); const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
  { name: "attempt with no result (the power went mid-run)", arrange: async () => { const u = boot(); await u.checkForUpdate(); w.outcome = "dies"; await u.applyUpdate(); w.outcome = "fail"; await restart(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "unfinished", log: null, works: true },
  { name: "build record missing, nothing tried here", arrange: async () => { fs.rmSync(BUILT_REV, { force: true }); const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "build record unreadable", arrange: async () => { fs.rmSync(BUILT_REV, { force: true }); fs.mkdirSync(BUILT_REV, { recursive: true }); const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "build" }, panel: "none", log: /^\[updater\] could not read the record of the last finished build \(build\/\.built-rev\): /, works: true },
  { name: "check throws after the local read (GitHub down)", arrange: async () => { const u = boot(); await u.checkForUpdate(); w.releasesFail = true; return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "check" }, panel: "none", log: /^\[updater\] cannot check for updates: /, works: true },
  { name: "check throws in the local read", arrange: async (t) => { const u = boot(); await u.checkForUpdate(); t.mock.method(updateNoticesStore, "load", async () => { throw new Error("EIO: i/o error"); }); const s = await u.checkForUpdate(); t.mock.restoreAll(); return { u, s }; }, applies: false, blocked: { why: "check" }, panel: "none", log: /^\[updater\] cannot check for updates: .*EIO/, works: true },
  { name: "clock stepped back during the failed run", arrange: async () => { w.finishAt = new Date(Date.now() - 3_600_000).toISOString(); const u = await failedNew(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
  { name: "installed, its result lost, started offline", arrange: async () => { await failedNew(); fs.rmSync(RESULT, { force: true }); await restart(); w.offline = true; const b = boot(NEW); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "check" }, panel: "none", log: /^\[updater\] cannot check for updates: /, works: true },
  { name: "installed, waiting for its restart", arrange: async () => { w.outcome = "ok"; const u = boot(); await u.checkForUpdate(); await u.applyUpdate({ deferRestart: true }); await settle(u); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "restart", tag: NEW }, panel: "none", log: null, works: true },
  { name: "no attempt record, nothing tried here", arrange: async () => { const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "notices store and result both missing (reads as a fresh install)", arrange: async () => { await failedNew(); fs.rmSync(NOTICES, { force: true }); fs.rmSync(RESULT, { force: true }); fs.rmSync(PREV, { force: true }); await restart(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "notices store corrupt and set aside", arrange: async () => { await failedNew(); fs.writeFileSync(NOTICES, "{not json"); await updateNoticesStore.reload(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "record" }, panel: "none", log: /^\[data-store\] update-notices\.json could not be parsed/, works: true },
  { name: "notices store corrupt and set aside, then a restart", arrange: async () => { await failedNew(); fs.writeFileSync(NOTICES, "{not json"); await updateNoticesStore.reload(); await boot().checkForUpdate(); fs.rmSync(RESULT, { force: true }); await restart(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "record" }, panel: "none", log: /^\[data-store\] update-notices\.json could not be parsed/, works: true },
  { name: "notices store corrupt, its lost mark not written (disk full), then a restart", arrange: async (t) => { const u0 = boot(); await u0.checkForUpdate(); w.outcome = "dies"; await u0.applyUpdate(); w.outcome = "fail"; await updateNoticesStore.update((c) => c); fs.writeFileSync(NOTICES, "{not json"); await updateNoticesStore.reload(); const full = t.mock.method(updateNoticesStore, "update", async () => { throw Object.assign(new Error("ENOSPC: no space left on device, open 'update-notices.json'"), { code: "ENOSPC" }); }); await boot().checkForUpdate(); full.mock.restore(); assert.ok(!fs.existsSync(NOTICES), "the store was still on disk before the restart"); await restart(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "setaside" }, panel: "none", log: /^\[updater\] Automatic updates wait: update-notices\.json is missing and only a copy set aside as corrupt is left beside it/, works: true },
  { name: "notices store corrupt, its lost mark not written (disk full): the check completes and offers the release, held until a write lands", arrange: async (t) => { await failedNew(); fs.writeFileSync(NOTICES, "{not json"); await updateNoticesStore.reload(); const full = t.mock.method(updateNoticesStore, "update", async () => { throw Object.assign(new Error("ENOSPC: no space left on device, open 'update-notices.json'"), { code: "ENOSPC" }); }); const b = boot(); const s = await b.checkForUpdate(); full.mock.restore(); assert.equal(s.checkIncomplete, undefined, `the check was not completed: ${JSON.stringify(s.checkIncomplete)}`); assert.equal(s.targetTag, NEW, "nothing offered"); return { u: b, s }; }, applies: false, blocked: { why: "unwritable", file: "update-notices.json", error: "ENOSPC: no space left on device" }, panel: "none", log: /^\[updater\] Updates cannot start: update-notices\.json in the data folder cannot be written \(ENOSPC: no space left on device\)\. They start again once it can be\.$/, works: true },
  { name: "notices store lost with only its corrupt copy, the announcement written, then a restart: still held", arrange: async (t) => { await setAsideOnly(t); await announce(); await restart(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "record" }, panel: "none", log: null, works: true },
  { name: "notices store lost with only its corrupt copy, then What's new dismisses its notice, then a restart: still held", arrange: async (t) => { const b = await setAsideOnly(t); await b.checkForUpdate(); await dismissJustUpdated("1.10.0-beta.30"); await restart(); const c = boot(); return { u: c, s: await c.checkForUpdate() }; }, applies: false, blocked: { why: "record" }, panel: "none", log: null, works: true },
  { name: "notices store lost with only its corrupt copy, then an operator's update records a release: that hold clears", arrange: async (t) => { const b = await setAsideOnly(t); await announce(); await b.applyUpdate(); await settle(b); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
  { name: "notices store lost with only its corrupt copy, then the announcement is written: still held", arrange: async (t) => { const b = await setAsideOnly(t); await announce(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "setaside" }, panel: "none", log: /^\[updater\] Automatic updates wait: update-notices\.json is missing and only a copy set aside as corrupt is left beside it/, works: true },
  { name: "notices store missing, a failed result kept", arrange: async () => { await failedNew(); fs.rmSync(NOTICES, { force: true }); await restart(); const b = boot(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "orphan" }, panel: "none", log: null, works: true },
  { name: "notices store present beside an old corrupt copy: not held", arrange: async () => { fs.writeFileSync(path.join(TMP, "update-notices.json.corrupt-1000"), "{old"); await updateNoticesStore.update((c) => ({ ...c, announcedTag: OLD })); assert.ok(fs.existsSync(NOTICES)); const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "notices store unreadable", arrange: async (t) => { const u = boot(); await u.checkForUpdate(); t.mock.method(updateNoticesStore, "refusingSaves", () => Object.assign(new Error("update-notices.json could not be read (EACCES)"), { cause: Object.assign(new Error("EACCES: permission denied, open 'update-notices.json'"), { code: "EACCES" }) })); return { u, s: u.getStatus() }; }, applies: false, blocked: { why: "unreadable", file: "update-notices.json", error: "EACCES: permission denied" }, panel: "none", log: null, works: /Updates cannot start: update-notices\.json in the data folder cannot be read \(EACCES: permission denied\)\. Fix that, then restart the server, and updates start again\.$/ },
  { name: "other track's tags unreadable during a switch", arrange: async () => { const u = await failedNew(); w.tagsFail = true; await u.switchTrack("main").catch(() => {}); await settle(u); w.tagsFail = false; return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
  { name: "restart onto the half-built release", arrange: async () => { await failedNew(); fs.rmSync(BUILT_REV, { force: true }); await restart(); const b = boot(NEW); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
  { name: "restart onto the half-built release, its result lost, started offline", arrange: async () => { await failedNew(); fs.rmSync(BUILT_REV, { force: true }); fs.rmSync(RESULT, { force: true }); await restart(); w.offline = true; const b = boot(NEW); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "check" }, panel: "unfinished", log: /^\[updater\] cannot check for updates: /, works: true },
  { name: "result with no attempt", arrange: async () => { fs.writeFileSync(RESULT, JSON.stringify({ ok: false, finishedAt: new Date().toISOString(), log: "[update] git fetch failed" })); const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "orphan" }, panel: "none", log: null, works: true },
  { name: "rev-parse fails", arrange: async () => { w.revParseFails = true; const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "build" }, panel: "none", log: /^\[updater\] could not read which commit the checkout is on \(git rev-parse HEAD\): .*; whether its build finished is not known$/, works: true },
  { name: "show-toplevel fails after a failed release", arrange: async () => { const u = await failedNew(); w.toplevelFails = true; return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "check" }, panel: "failed", log: /^\[updater\] cannot check for updates: the update check failed; nothing new is offered until one completes — Could not tell whether this install is a git checkout/, works: /Could not tell whether this install is a git checkout \(git rev-parse --show-toplevel\): fatal: detected dubious ownership/ },
  { name: "stale .prev present, a tagless run since", arrange: async () => { const at = new Date(Date.now() - 60_000).toISOString(); fs.writeFileSync(PREV, JSON.stringify({ ok: true, finishedAt: new Date(Date.now() - 3_600_000).toISOString(), log: "" })); fs.writeFileSync(RESULT, JSON.stringify({ ok: false, finishedAt: new Date().toISOString(), log: "[update] no tags" })); await updateNoticesStore.update((c) => ({ ...c, lastAttempt: { tag: NEW, at, from: OLD, dismissed: false }, attempted: [NEW], lastRunAt: new Date(Date.now() - 30_000).toISOString() })); const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "unfinished", log: null, works: true },
  { name: "tag listing fails", arrange: async () => { w.tagsFail = true; const u = boot(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "check" }, panel: "none", log: /^\[updater\] cannot check for updates: /, works: true },
  { name: "tagged run fails at the fetch (offline, untried): not held, the schedule tries it again", arrange: async () => { w.outcome = "fetch-fails"; const u = await failedNew(); w.outcome = "fail"; return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: /^\[updater\] the last update to v1\.10\.0-beta\.31 failed before it tried anything \(\[update\] git fetch failed \(offline\?\)\); not held: the schedule tries it again$/, works: true },
  { name: "tagged run fails before the move", arrange: async () => { w.outcome = "fail-before-move"; const u = await failedNew(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
];

describe("the schedule applies only what it can read has not failed here", () => {
  beforeEach(async () => {
    // The last row's writes still queued (a failed run takes back its notice) land first,
    // or one lands after the file is removed below and carries that row's record over.
    await updateNoticesStore.update((c) => c);
    w = fresh();
    for (const f of [RESULT, PREV, "update-progress.json", "update-live.log", "update-restart-pending", "update-script.json", "update-track"]) fs.rmSync(path.resolve(TMP, f), { force: true });
    fs.rmSync(path.join(ROOT, "build"), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(BUILT_REV), { recursive: true });
    fs.writeFileSync(BUILT_REV, `${HEAD_SHA}\n`);
    fs.rmSync(NOTICES, { force: true });
    // A copy a corrupt row set aside would make the next row's missing store a lost one.
    for (const f of fs.readdirSync(TMP)) if (f.startsWith("update-notices.json.corrupt-")) fs.rmSync(path.join(TMP, f), { force: true });
    await restart();
  });

  it("rows are sorted by name, one each", () => {
    const names = ROWS.map((r) => r.name);
    assert.deepEqual(names, [...names].sort(), "rows out of order");
    assert.equal(new Set(names).size, names.length, "a row named twice");
  });

  for (const row of ROWS) {
    it(row.name, async (t: TestContext) => {
      const said = recordConsole(t);
      const { u, s } = await row.arrange(t);
      const decision = autoApplyDecision({ cfg: { mode: "auto-full", dayOfWeek: null, hour: 3 }, behind: s.behind, updating: false, serviceLive: false, windowUntil: null, owed: true, blocked: s.autoApplyBlocked ?? null, now: { weekday: 0, hour: 3 } });
      const seen = `blocked=${JSON.stringify(s.autoApplyBlocked)} behind=${s.behind} target=${s.targetTag} failedUpdate=${JSON.stringify(s.failedUpdate)}`;
      assert.equal(decision.apply, row.applies, `the schedule ${decision.apply ? "applies" : "does not apply"}: ${seen}`);
      assert.deepEqual(s.autoApplyBlocked, row.blocked, `blocked: ${seen}`);
      const panel = !s.failedUpdate ? "none" : s.failedUpdate.unfinished ? "unfinished" : "failed";
      assert.equal(panel, row.panel, `panel: ${seen}`);
      if (row.log) assert.ok(said.text("log", "warn", "error").some((l) => row.log!.test(l)), `no line ${row.log}: ${JSON.stringify(said.text("log", "warn", "error"))}`);
      const before = w.spawns;
      if (row.works === true) {
        await u.applyUpdate();
        assert.equal(w.spawns, before + 1, "Update now / Try again did not start a run");
        await settle(u);
      } else {
        await assert.rejects(() => u.applyUpdate(), row.works);
        assert.equal(w.spawns, before);
      }
    });
  }
});

// The update record that cannot be read or written refuses Update now and Try again: a
// run started then would go unrecorded, the one state the hold cannot see once the file
// reads again. The refusal names the file and the OS error, is the card's sentence, and
// is said once per change however often it is pressed. File modes refuse nothing on
// Windows or to root, so these are skipped there.
const MODES_REFUSE = process.platform !== "win32" && process.getuid?.() !== 0;
const NO_MODES = !MODES_REFUSE && "file modes refuse nothing on Windows or to root";

describe("an update record that cannot be read or written", () => {
  beforeEach(async () => {
    await updateNoticesStore.update((c) => c).catch(() => {});
    w = fresh();
    fs.rmSync(RESULT, { force: true });
    fs.rmSync(PREV, { force: true });
    fs.rmSync(NOTICES, { force: true });
    await restart();
  });

  it("unreadable: every press refused with the card's sentence, said once; after a restart that reads it, the press runs", { skip: NO_MODES }, async (t: TestContext) => {
    const said = recordConsole(t);
    fs.writeFileSync(NOTICES, "{}");
    fs.chmodSync(NOTICES, 0o000);
    t.after(() => fs.existsSync(NOTICES) && fs.chmodSync(NOTICES, 0o644));
    await updateNoticesStore.reload();
    const u = boot();
    const s = await u.checkForUpdate();
    const SAID = "Updates cannot start: update-notices.json in the data folder cannot be read (EACCES: permission denied). Fix that, then restart the server, and updates start again.";
    assert.deepEqual(s.autoApplyBlocked, { why: "unreadable", file: "update-notices.json", error: "EACCES: permission denied" });
    assert.equal(autoApplyWaitSentence(s.autoApplyBlocked!), SAID);
    for (let i = 0; i < 5; i++) await assert.rejects(() => u.applyUpdate(), { message: SAID });
    assert.equal(w.spawns, 0, "a run started with its record unreadable");
    assert.deepEqual(said.text("log", "warn", "error").filter((l) => l.startsWith("[updater] Updates cannot start")), [`[updater] ${SAID}`], "said once per change, not per press");
    fs.chmodSync(NOTICES, 0o644);
    await restart();
    const b = boot();
    assert.equal((await b.checkForUpdate()).autoApplyBlocked, undefined);
    await b.applyUpdate();
    assert.equal(w.spawns, 1, "the press did not start a run once the record read");
    await settle(b);
  });

  it("unwritable: every press refused with the card's sentence, said once; once it can be written, the press runs", { skip: NO_MODES }, async (t: TestContext) => {
    const said = recordConsole(t);
    const u = boot();
    await u.checkForUpdate();
    fs.chmodSync(TMP, 0o555);
    t.after(() => fs.chmodSync(TMP, 0o755));
    const s = await u.checkForUpdate();
    const SAID = "Updates cannot start: update-notices.json in the data folder cannot be written (EACCES: permission denied). They start again once it can be.";
    assert.deepEqual(s.autoApplyBlocked, { why: "unwritable", file: "update-notices.json", error: "EACCES: permission denied" });
    assert.equal(autoApplyWaitSentence(s.autoApplyBlocked!), SAID);
    for (let i = 0; i < 5; i++) await assert.rejects(() => u.applyUpdate(), { message: SAID });
    assert.equal(w.spawns, 0, "a run started with its record unwritable");
    assert.deepEqual(said.text("log", "warn", "error").filter((l) => l.startsWith("[updater] Updates cannot start")), [`[updater] ${SAID}`], "said once per change, not per press");
    fs.chmodSync(TMP, 0o755);
    await u.applyUpdate();
    assert.equal(w.spawns, 1, "the press did not start a run once the record could be written");
    assert.ok(said.text("log", "warn", "error").includes("[updater] update-notices.json can be read and written again; updates start as usual"), JSON.stringify(said.text("log", "warn", "error")));
    await settle(u);
  });
});

describe("a scheduled apply asks the hold again", () => {
  beforeEach(async () => {
    await updateNoticesStore.update((c) => c);
    w = fresh();
    for (const f of [RESULT, PREV, NOTICES]) fs.rmSync(f, { force: true });
    fs.mkdirSync(path.dirname(BUILT_REV), { recursive: true });
    fs.writeFileSync(BUILT_REV, `${HEAD_SHA}\n`);
    await restart();
  });

  // Updater.autoApplyRefusal's "nothing read yet" clause is never reached from the tick
  // (its check reads first); a status read before any check is where it holds.
  it("before any check, a status holds the schedule (nothing read yet)", () => {
    assert.deepEqual(boot().getStatus().autoApplyBlocked, { why: "check" });
  });

  // The tick decides, then awaits (the announcement; inside applyUpdate the dirty-tree
  // check and the tag lookup). A hold that appears in between stops the scheduled run.
  it("a hold that appears after the schedule decided stops the scheduled run, and only it", async (t: TestContext) => {
    recordConsole(t);
    const u = boot();
    const s = await u.checkForUpdate();
    assert.equal(s.autoApplyBlocked, undefined, "held before the hold appeared");
    const deps = (u as unknown as { deps: { fetchTagCommit: () => Promise<string> } }).deps;
    // During the tag lookup, a run elsewhere records the release as tried here.
    deps.fetchTagCommit = async () => {
      await updateNoticesStore.update((c) => ({ ...c, lastAttempt: { tag: NEW, at: new Date().toISOString(), from: OLD, dismissed: false }, attempted: [NEW], lastRunAt: new Date().toISOString() }));
      return "a".repeat(40);
    };
    await assert.rejects(() => u.applyUpdate({ scheduled: { tag: NEW } }), /^Refused: The scheduled update to v1\.10\.0-beta\.31 was not applied: Automatic updates will not apply v1\.10\.0-beta\.31 again/);
    assert.equal(w.spawns, 0, "the scheduled run went ahead on a release that is now held");
    await u.applyUpdate();
    assert.equal(w.spawns, 1, "the operator's own Try again was stopped too");
    await settle(u);
  });

  // The control for the rows around it: nothing arrives, and the scheduled run applies.
  it("an undisturbed scheduled run applies", async (t: TestContext) => {
    recordConsole(t);
    const u = boot();
    await u.checkForUpdate();
    await u.applyUpdate({ scheduled: { tag: NEW } });
    assert.equal(w.spawns, 1, "the scheduled run did not start");
    await settle(u);
  });

  // The last await before the record and the launch is the probe of the record's folder
  // (recordAttempt). A hold that arrives during it stops the scheduled run too.
  it("a hold that arrives while the record's folder is probed stops the scheduled run", async (t: TestContext) => {
    recordConsole(t);
    const u = boot();
    assert.equal((await u.checkForUpdate()).autoApplyBlocked, undefined, "held before the hold appeared");
    const access = fs.promises.access.bind(fs.promises);
    let arrived = false;
    t.mock.method(fs.promises, "access", async (...args: Parameters<typeof fs.promises.access>) => {
      if (!arrived) {
        arrived = true;
        await updateNoticesStore.update((c) => ({ ...c, lastAttempt: { tag: NEW, at: new Date().toISOString(), from: OLD, dismissed: false }, attempted: [NEW], lastRunAt: new Date().toISOString() }));
      }
      return access(...args);
    });
    await assert.rejects(() => u.applyUpdate({ scheduled: { tag: NEW } }), /^Refused: The scheduled update to v1\.10\.0-beta\.31 was not applied: Automatic updates will not apply v1\.10\.0-beta\.31 again/);
    assert.ok(arrived, "the probe was not reached");
    assert.equal(w.spawns, 0, "the scheduled run went ahead on a release held during the probe");
    t.mock.restoreAll();
    await u.applyUpdate();
    assert.equal(w.spawns, 1, "the operator's own Try again was stopped too");
    await settle(u);
  });

  // The hold is worked out for the release on offer when it is asked. A check that moves
  // the offer on to a newer release during the awaits must not let the scheduled run
  // apply the older one, held by then, on the strength of the newer one's answer.
  it("a scheduled run is not applied when the offer moved on while the release it applies became held", async (t: TestContext) => {
    recordConsole(t);
    const u = boot();
    const s = await u.checkForUpdate();
    assert.equal(s.targetTag, NEW);
    assert.equal(s.autoApplyBlocked, undefined, "held before the hold appeared");
    const deps = (u as unknown as { deps: { fetchTagCommit: () => Promise<string> } }).deps;
    deps.fetchTagCommit = async () => {
      await updateNoticesStore.update((c) => ({ ...c, lastAttempt: { tag: NEW, at: new Date().toISOString(), from: OLD, dismissed: false }, attempted: [NEW], lastRunAt: new Date().toISOString() }));
      // A check finishing now offers a newer release, which nothing holds.
      (u as unknown as { status: { targetTag: string } }).status.targetTag = "v1.10.0-beta.32";
      return "a".repeat(40);
    };
    await assert.rejects(() => u.applyUpdate({ scheduled: { tag: NEW } }), /^Refused: The scheduled update to v1\.10\.0-beta\.31 was not applied/);
    assert.equal(w.spawns, 0, "the scheduled run applied a release held at the moment it was applied");
  });
});

// THE SAME INVARIANT ON A PACKAGED INSTALL (Homebrew, and the one-line installer's
// tarball). The release a run sets out to install is recorded before it starts, and the
// script's result is this run's (moved aside first), exactly as on a checkout, so the
// one decision (Updater.autoApplyRefusal) holds a release that failed or was left
// unfinished here whatever the install kind. What "installed" means differs: a packaged
// install is installed when the release it runs is the one its install folder names
// (VERSION, or package.json's version), read before the network as a checkout's build
// record is.
//
// Each row runs on a packaged layout (no `.git`, a VERSION file, the track recorded in
// the data folder) through the real updater and its real strategy's plan, which is
// recorded and never run: a stub script stands in for it by explicit path, honouring the
// same contract (STAGE_UPDATE_RESULT, STAGE_UPDATE_RESTART_PENDING) and succeeding,
// failing, or hanging until the row kills it. Its PATH names refusing fakes first, so
// nothing it calls can reach a real brew, curl, launchctl or systemctl. POSIX only.

const NEWER = "v1.10.0-beta.32";
const VERSION_FILE = path.join(ROOT, "VERSION");
const STUBS = path.join(TMP, "packaged-stubs");
const STUB = path.join(STUBS, "update-stub.sh");
const REFUSING = path.join(STUBS, "refusing");
fs.mkdirSync(REFUSING, { recursive: true });
for (const tool of ["brew", "curl", "git", "launchctl", "systemctl", "bash"]) {
  fs.writeFileSync(path.join(REFUSING, tool), `#!/bin/sh\necho "refusing fake ${tool}: a test stub reached it" >&2\nexit 97\n`, { mode: 0o755 });
}
// What install.sh and the Homebrew plan write: {ok, finishedAt, log}, and a deferred
// restart's marker. The failure's log carries a URL with a (fake) credential: the panel
// shows the reason through the credential scrub.
fs.writeFileSync(
  STUB,
  [
    "#!/bin/sh",
    'now=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    'case "$STUB_OUTCOME" in',
    '  ok) [ -n "$STAGE_UPDATE_DEFER_RESTART" ] && : > "$STAGE_UPDATE_RESTART_PENDING"; printf \'{"ok":true,"finishedAt":"%s","log":""}\' "$now" > "$STAGE_UPDATE_RESULT"; exit 0 ;;',
    '  fail) printf \'{"ok":false,"finishedAt":"%s","log":"%s"}\' "$now" "$STUB_REASON" > "$STAGE_UPDATE_RESULT"; exit "$STUB_EXIT" ;;',
    // What install.sh writes when its archive download fails (die_untried).
    '  download-fails) printf \'{"ok":false,"finishedAt":"%s","log":"%s","untried":true}\' "$now" "No build for this platform in v1.10.0-beta.31" > "$STAGE_UPDATE_RESULT"; exit 1 ;;',
    '  mismatch) printf \'{"ok":false,"finishedAt":"%s","log":"%s"}\' "$now" "Checksum mismatch - the download does not match the published release. Nothing installed." > "$STAGE_UPDATE_RESULT"; exit 1 ;;',
    "  hang) exec sleep 30 ;;",
    "esac",
    "exit 98",
    "",
  ].join("\n"),
  { mode: 0o755 },
);

// The strategy's own plan, run where it fails before trying anything: the Homebrew plan
// with brew named by this stub's path (the plan's /opt/homebrew/bin/brew replaced, and
// refused if any brew path is left), the tarball plan with this curl first on PATH. A
// stub brew answers `update` and `list --versions`; anything else it is asked fails.
const PLAN_BIN = path.join(STUBS, "plan-bin");
const STUB_BREW = path.join(PLAN_BIN, "brew");
fs.mkdirSync(PLAN_BIN, { recursive: true });
fs.writeFileSync(
  STUB_BREW,
  [
    "#!/bin/sh",
    'case "$1" in',
    '  update) [ "$STUB_BREW" = "update-fails" ] && { echo "fatal: unable to access the tap: Could not resolve host" >&2; exit 1; }; exit 0 ;;',
    '  list) echo "$3 1.10.0-beta.30"; exit 0 ;;',
    '  upgrade) exit 0 ;;',
    "esac",
    'echo "stub brew: not answering $*" >&2',
    "exit 96",
    "",
  ].join("\n"),
  { mode: 0o755 },
);
fs.writeFileSync(path.join(PLAN_BIN, "curl"), '#!/bin/sh\necho "curl: (6) Could not resolve host: example.com" >&2\nexit 6\n', { mode: 0o755 });

type PackagedKind = "homebrew" | "tarball";
const REASON: Record<PackagedKind, { log: string; exit: string }> = {
  // The Homebrew plan exits 0 whatever happened: its result is the only verdict.
  homebrew: { log: "brew upgrade failed - see update.log. The service was not interrupted. fetching https://user:FAKE-TOKEN-1@example.com/formula", exit: "0" },
  tarball: { log: "[install] No build for this platform in v1.10.0-beta.31 from https://user:FAKE-TOKEN-1@example.com/x.tar.gz", exit: "1" },
};

interface PackagedWorld {
  kind: PackagedKind;
  outcome: "ok" | "fail" | "hang" | "plan" | "download-fails" | "mismatch";
  /** For `plan`: what the stub brew does with `update`. */
  brew: "update-fails" | "nothing-newer";
  tags: string[];
  /** The plans the strategy made, as the updater handed them to spawn. */
  plans: { command: string; args: string[] }[];
  children: { child: ChildProcess; exited: Promise<void> }[];
}
let pw: PackagedWorld;

const pkgReleases = (tags: string[]) =>
  parseReleases(tags.map((tag, i) => {
    const a = platformAsset(tag.slice(1), process.platform, process.arch);
    return { tag_name: tag, name: tag, draft: false, published_at: `2026-08-${String(20 - i).padStart(2, "0")}T00:00:00Z`, body: "## Fixed\n\n- **x** — a fix", assets: a ? [{ name: a }] : [] };
  }));

/** End a hanging stub this row started, once it has exec'd `sleep`: its identity is
 *  taken after the exec, since one read before it would never match after. */
async function endStub(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = pidOrThrow(child.pid as number);
  const command = () => { try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }); } catch { return ""; } };
  await until(() => child.exitCode !== null || child.signalCode !== null || /\bsleep 30\b/.test(command()), "the stub to exec sleep", 5000);
  killIfStillOurs(ownProcess(pid));
}

/** A packaged server running `version`: a restart is a new one. */
function bootPackaged(version = OLD) {
  return new Updater({
    fetchReleases: async () => pkgReleases(pw.tags),
    fetchTap: async () => new Response(`class StageUtilityBeta < Formula\n  version "${pw.tags[0].slice(1)}"\nend\n`),
    version: () => version.slice(1),
    // brew is "found" where the strategy looks first; the plan naming it is never run.
    exists: (p: string) => p === BREW_PATHS[0],
    stallMs: 600_000,
    spawn: ((command: string, args: string[], o: { env: Record<string, string>; cwd: string; detached: boolean }) => {
      pw.plans.push({ command, args });
      if (pw.outcome === "plan") {
        assert.equal(command, "bash");
        const script = args[1].split(BREW_PATHS[0]).join(STUB_BREW);
        for (const real of BREW_PATHS) assert.ok(!script.includes(real), `the plan still names ${real}`);
        const child = realSpawn("/bin/bash", ["-c", script], {
          cwd: o.cwd,
          detached: o.detached,
          stdio: "ignore",
          env: { ...o.env, PATH: [PLAN_BIN, REFUSING, "/usr/bin", "/bin"].join(path.delimiter), STUB_BREW: pw.brew },
        });
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        pw.children.push({ child, exited });
        return child;
      }
      const child = realSpawn(STUB, [], {
        cwd: o.cwd,
        detached: o.detached,
        stdio: "ignore",
        env: { ...o.env, PATH: `${REFUSING}${path.delimiter}/usr/bin${path.delimiter}/bin`, STUB_OUTCOME: pw.outcome, STUB_REASON: REASON[pw.kind].log, STUB_EXIT: REASON[pw.kind].exit },
      });
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      pw.children.push({ child, exited });
      return child;
    }) as never,
  });
}

/** The run over, and the record writes it queued on disk. */
async function settlePackaged(u: Box): Promise<void> {
  await Promise.all(pw.children.map((c) => c.exited));
  await settle(u);
}

/** The release on offer tried here, its script failing. */
async function failedPackaged(): Promise<Box> {
  const u = bootPackaged();
  await u.checkForUpdate();
  pw.outcome = "fail";
  await u.applyUpdate();
  await settlePackaged(u);
  return u;
}

/** The script killed mid-run and the server restarted: a power cut. */
async function powerCut(): Promise<Box> {
  const u = bootPackaged();
  await u.checkForUpdate();
  pw.outcome = "hang";
  await u.applyUpdate();
  const { child, exited } = pw.children[pw.children.length - 1];
  assert.equal(u.getStatus().failedUpdate, undefined, "a run still under way was shown as failed");
  await endStub(child);
  await exited;
  pw.outcome = "fail";
  await restart();
  return bootPackaged();
}

/** A run from `u` that installs, asked to hold its restart, and the server restarted
 *  onto NEW. A tarball holds it: the run ends idle with the restart pending. Homebrew
 *  cannot (brew restarts the service itself): the request is not passed on and the run
 *  ends restarting, where the process is stopped as brew would stop it. */
async function installedPackaged(u: Box): Promise<void> {
  pw.outcome = "ok";
  await u.applyUpdate({ deferRestart: true });
  await Promise.all(pw.children.map((c) => c.exited));
  const seen = () => `phase=${u.getStatus().phase} step=${u.getStatus().step} restartPending=${u.getStatus().restartPending}`;
  if (pw.kind === "homebrew") {
    await until(() => u.getStatus().step === "restarting", () => `the run to restart the server: ${seen()}`, 5000);
    assert.equal(u.getStatus().restartPending, false, `a Homebrew install held its restart: ${seen()}`);
    // The process brew restarts is gone: its poller must not read the next run's result as its own.
    (u as unknown as { monitor: { stopProgressPolling(): void } }).monitor.stopProgressPolling();
    await updateNoticesStore.update((c) => c);
  } else {
    await settle(u);
    assert.equal(u.getStatus().restartPending, true, `the restart was not held: ${seen()}`);
  }
  fs.writeFileSync(VERSION_FILE, `${NEW.slice(1)}\n`);
  fs.rmSync(path.join(TMP, "update-restart-pending"), { force: true });
  pw.outcome = "fail";
  await restart();
}

interface PackagedRow extends Omit<Row, "arrange"> {
  arrange: (t: TestContext) => Promise<{ u: Box; s: UpdateStatus }>;
  /** The kinds the row is about; every packaged kind when absent. */
  kinds?: PackagedKind[];
  /** What else the row's status must show. */
  check?: (s: UpdateStatus) => void;
}

const shownReason = (s: UpdateStatus) => {
  assert.match(s.lastResult?.log ?? "", new RegExp(REASON[pw.kind].log.split(" ")[0].replace(/[[\]]/g, "\\$&")), "the panel does not name why it failed");
  assert.doesNotMatch(JSON.stringify(s), /FAKE-TOKEN-1/, "a credential in the script's output reached the status");
};

// prettier-ignore
const PACKAGED_ROWS: PackagedRow[] = [
  { name: "a checksum mismatch: held", kinds: ["tarball"], arrange: async () => { const u = bootPackaged(); await u.checkForUpdate(); pw.outcome = "mismatch"; await u.applyUpdate(); await settlePackaged(u); pw.outcome = "fail"; return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: null, works: true },
  { name: "a failed result from before this install, no attempt record (moved forward outside the app): not held", arrange: async () => { fs.writeFileSync(RESULT, JSON.stringify({ ok: false, finishedAt: "2026-08-01T00:00:00Z", log: "[install] could not reach GitHub" })); const u = bootPackaged(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "a failed result newer than this install, no attempt record: held", arrange: async () => { await new Promise((r) => setTimeout(r, 50)); fs.writeFileSync(RESULT, JSON.stringify({ ok: false, finishedAt: new Date().toISOString(), log: "[install] could not reach GitHub" })); const u = bootPackaged(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "orphan" }, panel: "none", log: null, works: true },
  { name: "a healthy install with no attempt record: the schedule applies, Update now works", arrange: async () => { const u = bootPackaged(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "brew has no newer build yet (nothing tried): not held, the panel says why", kinds: ["homebrew"], arrange: async () => { const u = bootPackaged(); await u.checkForUpdate(); pw.outcome = "plan"; pw.brew = "nothing-newer"; await u.applyUpdate(); await settlePackaged(u); pw.outcome = "fail"; return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true, check: (s) => { assert.equal(s.lastResult?.ok, false); assert.match(s.lastResult?.log ?? "", /^brew has no newer build yet/); } },
  { name: "brew update fails (nothing tried): not held, the panel says why", kinds: ["homebrew"], arrange: async () => { const u = bootPackaged(); await u.checkForUpdate(); pw.outcome = "plan"; pw.brew = "update-fails"; await u.applyUpdate(); await settlePackaged(u); pw.outcome = "fail"; return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true, check: (s) => { assert.equal(s.lastResult?.ok, false); assert.match(s.lastResult?.log ?? "", /^brew update failed/); } },
  { name: "install version (VERSION) unreadable: updates go ahead, and it is said", arrange: async () => { fs.rmSync(VERSION_FILE, { force: true }); fs.mkdirSync(VERSION_FILE); const u = bootPackaged(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: /^\[updater\] could not read which release this install folder holds \(VERSION\): .*; updates go ahead as if it holds the release running$/, works: true },
  { name: "install.sh's archive download fails (untried): not held, and it is said", kinds: ["tarball"], arrange: async () => { const u = bootPackaged(); await u.checkForUpdate(); pw.outcome = "download-fails"; await u.applyUpdate(); await settlePackaged(u); pw.outcome = "fail"; await u.checkForUpdate(); return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: /^\[updater\] the last update to v1\.10\.0-beta\.31 failed before it tried anything \(No build for this platform in v1\.10\.0-beta\.31\); not held: the schedule tries it again$/, works: true },
  { name: "installer download fails (nothing tried): not held, the panel says why", kinds: ["tarball"], arrange: async () => { const u = bootPackaged(); await u.checkForUpdate(); pw.outcome = "plan"; await u.applyUpdate(); await settlePackaged(u); pw.outcome = "fail"; return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true, check: (s) => { assert.equal(s.lastResult?.ok, false); assert.match(s.lastResult?.log ?? "", /could not download the installer from .*Could not resolve host/); } },
  { name: "newer release appears after a failure", arrange: async () => { const u = await failedPackaged(); pw.tags = [NEWER, NEW, OLD]; return { u, s: await u.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "failed", log: null, works: true, check: (s) => assert.equal(s.targetTag, NEWER) },
  { name: "operator presses Try again and it fails again: still held", arrange: async () => { const u = await failedPackaged(); await u.applyUpdate(); await settlePackaged(u); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: /^\[updater\] trying v1\.10\.0-beta\.31 again by hand; it failed at /, works: true },
  { name: "operator presses Try again and it installs: the hold clears", arrange: async () => { const u = await failedPackaged(); await installedPackaged(u); pw.tags = [NEWER, NEW, OLD]; const b = bootPackaged(NEW); return { u: b, s: await b.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true },
  { name: "record set aside as corrupt, its lost mark not written (disk full): the check completes, held until a write lands", arrange: async (t) => { fs.writeFileSync(NOTICES, "{not json"); await updateNoticesStore.reload(); const full = t.mock.method(updateNoticesStore, "update", async () => { throw Object.assign(new Error("ENOSPC: no space left on device, open 'update-notices.json'"), { code: "ENOSPC" }); }); const u = bootPackaged(); const s = await u.checkForUpdate(); full.mock.restore(); return { u, s }; }, applies: false, blocked: { why: "unwritable", file: "update-notices.json", error: "ENOSPC: no space left on device" }, panel: "none", log: /^\[updater\] Updates cannot start: update-notices\.json in the data folder cannot be written \(ENOSPC: no space left on device\)\. They start again once it can be\.$/, works: true, check: (s) => assert.equal(s.targetTag, NEW, "nothing offered") },
  { name: "result missing, the release installed and running", arrange: async () => { const u = bootPackaged(); await u.checkForUpdate(); await installedPackaged(u); fs.rmSync(RESULT, { force: true }); const b = bootPackaged(NEW); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: undefined, panel: "none", log: null, works: true },
  { name: "run reported installed, but an older release than the one asked installed (Homebrew's tap behind)", arrange: async () => { pw.tags = [NEWER, NEW, OLD]; const u = bootPackaged(); assert.equal((await u.checkForUpdate()).targetTag, NEWER); await installedPackaged(u); const b = bootPackaged(NEW); return { u: b, s: await b.checkForUpdate() }; }, applies: true, blocked: undefined, panel: "none", log: null, works: true, check: (s) => assert.equal(s.targetTag, NEWER) },
  { name: "update failed", arrange: async () => { const u = await failedPackaged(); return { u, s: await u.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "failed", log: /^\[updater\] update to v1\.10\.0-beta\.31 FAILED — server left running on the current version/, works: true, check: shownReason },
  { name: "update left unfinished (power cut), then a restart", arrange: async () => { const b = await powerCut(); return { u: b, s: await b.checkForUpdate() }; }, applies: false, blocked: { why: "failed", tag: NEW }, panel: "unfinished", log: null, works: true },
];

const POSIX = process.platform !== "win32";
for (const kind of ["homebrew", "tarball"] as const) {
  describe(`a ${kind} install holds a release that failed here, as a checkout does`, { skip: !POSIX && "the stub scripts are POSIX shell" }, () => {
    beforeEach(async () => {
      await updateNoticesStore.update((c) => c);
      pw = { kind, outcome: "fail", brew: "nothing-newer", tags: [NEW, OLD], plans: [], children: [] };
      process.env.STAGE_UTILITY_INSTALL_KIND = kind;
      fs.rmSync(path.join(ROOT, ".git"), { recursive: true, force: true });
      fs.rmSync(VERSION_FILE, { recursive: true, force: true });
      fs.writeFileSync(VERSION_FILE, `${OLD.slice(1)}\n`);
      for (const f of [RESULT, PREV, NOTICES, "update-progress.json", "update-live.log", "update-restart-pending", "update-script.json"]) fs.rmSync(path.resolve(TMP, f), { force: true });
      for (const f of fs.readdirSync(TMP)) if (f.startsWith("update-notices.json.corrupt-")) fs.rmSync(path.join(TMP, f), { force: true });
      fs.writeFileSync(path.join(TMP, "update-track"), "beta");
      await restart();
    });
    afterEach(async () => {
      // Every stub this row started ends before anything else is touched.
      for (const { child } of pw.children) await endStub(child);
      await Promise.all(pw.children.map((c) => c.exited));
      await updateNoticesStore.update((c) => c);
      process.env.STAGE_UTILITY_INSTALL_KIND = "git";
      fs.rmSync(VERSION_FILE, { recursive: true, force: true });
      fs.mkdirSync(path.join(ROOT, ".git"), { recursive: true });
    });

    it("rows are sorted by name, one each", () => {
      const names = PACKAGED_ROWS.map((r) => r.name);
      assert.deepEqual(names, [...names].sort(), "rows out of order");
      assert.equal(new Set(names).size, names.length, "a row named twice");
    });

    for (const row of PACKAGED_ROWS) {
      it(row.name, { timeout: 20_000, skip: row.kinds && !row.kinds.includes(kind) && `a ${row.kinds.join(" or ")} row` }, async (t: TestContext) => {
        const said = recordConsole(t);
        const { u, s } = await row.arrange(t);
        const decision = autoApplyDecision({ cfg: { mode: "auto-full", dayOfWeek: null, hour: 3 }, behind: s.behind, updating: false, serviceLive: false, windowUntil: null, owed: true, blocked: s.autoApplyBlocked ?? null, now: { weekday: 0, hour: 3 } });
        const seen = `blocked=${JSON.stringify(s.autoApplyBlocked)} behind=${s.behind} target=${s.targetTag} failedUpdate=${JSON.stringify(s.failedUpdate)} error=${s.error}`;
        assert.equal(s.checkIncomplete, undefined, `the check was not completed: ${seen}`);
        assert.equal(decision.apply, row.applies, `the schedule ${decision.apply ? "applies" : "does not apply"}: ${seen}`);
        assert.deepEqual(s.autoApplyBlocked, row.blocked, `blocked: ${seen}`);
        const panel = !s.failedUpdate ? "none" : s.failedUpdate.unfinished ? "unfinished" : "failed";
        assert.equal(panel, row.panel, `panel: ${seen}`);
        row.check?.(s);
        if (row.log) assert.ok(said.text("log", "warn", "error").some((l) => row.log!.test(l)), `no line ${row.log}: ${JSON.stringify(said.text("log", "warn", "error"))}`);
        const before = pw.plans.length;
        await u.applyUpdate();
        assert.equal(pw.plans.length, before + 1, "Update now / Try again did not start a run");
        // The plan is the kind's own: brew for Homebrew, the installer for a tarball.
        assert.match(pw.plans[pw.plans.length - 1].args.join(" "), kind === "homebrew" ? /upgrade stage-utility-beta/ : /install\.sh/);
        await settlePackaged(u);
      });
    }
  });
}
