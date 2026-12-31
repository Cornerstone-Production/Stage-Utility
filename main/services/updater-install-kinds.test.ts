// What the updater decides on each install kind, pinned before it was split up.
//
// The check runs the git path or the packaged path on whether THIS directory is
// a checkout (`git rev-parse --show-toplevel`), and the apply goes through the
// strategy the install kind selects. The two questions are asked separately and
// can disagree: a declared tarball inside a checkout checks as a checkout and
// applies as a tarball. Every kind is driven both ways here, so a refactor that
// asks one question for both changes a cell below.
//
// Per cell: the whole status a client reads after a check, the apply's refusal
// or what it spawns (command, cwd, the env keys each script reads, and the
// [updater] lines it logs), and what the poller decides once a script reports.
// Nothing real runs: git, the releases API, the tap, the tag lookup, the pinned
// line-end restore and the spawn are all stubs, and the data dir is a temp dir.
// "docker" stands in for any install that is none of the three (it is not a
// kind; it detects as unknown), and "dev" declares nothing, so the kind comes
// from the .git of the app root.
//
// The app root is a synthetic one, never the real checkout. A Homebrew install
// reads its track from a path segment of the app root (detect-track.ts reads
// "stage-utility-beta" as beta, "stage-utility" as main), so the checkout's own
// path would decide the "homebrew packaged" cells: a clone in a folder named
// stage-utility reads as main, and beta/behind-1 turns into main/behind-0. The
// synthetic root names no formula, so the track comes from the version, as it
// does in any clone CI makes, and has the .git and the update script the git
// cells look for.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole, type ConsoleRecord } from "./fixtures/console-record.js";
import { until } from "./fixtures/within.js";
import type http from "node:http";

import { FORMULA } from "./update/homebrew-strategy.js";
import { COMEBACK_WAIT_SEC, EXIT_BOUND_MS, EXIT_WAIT_SEC } from "./exit-bound.js";

const TMP = tempDataDir("stage-install-kinds-", { home: true });

// app-root.ts honours STAGE_UTILITY_ROOT when the directory holds a marker file,
// and reads it once, on first import: set it before anything imports app-root.
const ROOT = path.join(TMP, "app");
assert.ok(
  !ROOT.split(/[\\/]+/).some((seg) => Object.values(FORMULA).includes(seg as never)),
  `the app root ${ROOT} has a segment named for a formula, which decides the homebrew track`,
);
fs.mkdirSync(path.join(ROOT, ".git"), { recursive: true });
fs.mkdirSync(path.join(ROOT, "scripts"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "package.json"), "{}");
// What a packaged install's folder says it holds (the release tarball and the keg ship
// it): read by the packaged cells as their install record, as a checkout reads
// build/.built-rev. The release every cell runs.
fs.writeFileSync(path.join(ROOT, "VERSION"), "1.10.0-beta.30\n");
for (const script of ["update.sh", "update.ps1"]) fs.writeFileSync(path.join(ROOT, "scripts", script), "");
process.env.STAGE_UTILITY_ROOT = ROOT;

const { APP_ROOT } = await import("./app-root.js");
assert.equal(APP_ROOT, ROOT, "app-root.ts was loaded before the synthetic root was set");

const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");
const { platformAsset } = await import("./update/package-availability.js");
const { BREW_PATHS } = await import("./update/homebrew-strategy.js");
const { TarballStrategy } = await import("./update/tarball-strategy.js");
const { updateNoticesStore } = await import("./update-notices-store.js");
const { retryHeld } = await import("./update/availability.js");
const { setAppTimeZone } = await import("./app-timezone.js");
const { autoApplyDecision } = await import("./auto-apply-gate.js");
const { setWayOut } = await import("./update/relaunch.js");

const asset = (tag: string) => {
  const a = platformAsset(tag.replace(/^v/, ""), process.platform, process.arch);
  return a ? [{ name: a }] : [];
};

const RELEASES = parseReleases([
  { tag_name: "v1.10.0-beta.31", name: "v1.10.0-beta.31", draft: false, published_at: "2026-08-13T00:00:00Z", body: "## Fixed\n\n- **x** — the newest fix", assets: asset("v1.10.0-beta.31") },
  { tag_name: "v1.10.0-beta.30", name: "v1.10.0-beta.30", draft: false, published_at: "2026-08-12T00:00:00Z", body: "## Fixed\n\n- **y** — an older fix", assets: asset("v1.10.0-beta.30") },
]);

/** git as a clean checkout on beta, one release behind; `dirty` makes status
 *  answer, `noTags` makes the tag listing fail, `offline` the fetch. */
function checkoutGit(dirty: boolean, noTags = false, offline = false, head = () => "v1.10.0-beta.30", tags = () => ["v1.10.0-beta.31", "v1.10.0-beta.30"]) {
  return async (args: string[]): Promise<string> => {
    const a = args.join(" ");
    if (noTags && a.startsWith("tag --list")) throw new Error("fatal: malformed object name origin/beta");
    if (offline && a.startsWith("fetch")) throw new Error("fatal: unable to access the remote: Could not resolve host");
    if (a === "rev-parse --show-toplevel") return APP_ROOT;
    if (a === "rev-parse --abbrev-ref HEAD") return "beta";
    if (a.startsWith("fetch")) return "";
    if (a.startsWith("tag --list")) return tags().join("\n");
    if (a.startsWith("describe")) return head();
    if (a === "rev-parse --short HEAD") return "abc1234";
    if (a === "rev-parse HEAD") return "f".repeat(40);
    if (a.startsWith("rev-parse --short")) return "def5678";
    if (a === "show -s --format=%cI HEAD") return "2026-08-12T00:00:00Z";
    if (a.startsWith("show -s")) return "2026-08-13T00:00:00Z";
    if (a.startsWith("rev-list --count")) return "1";
    if (a.startsWith("log")) return "fix(x): the newest fix";
    if (a === "status --porcelain") return dirty ? " M main/services/updater.ts" : "";
    throw new Error(`unexpected git call: git ${a}`);
  };
}

/** git as a packaged install sees it: not a checkout, and nothing else works. */
async function noRepoGit(args: string[]): Promise<string> {
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") throw new Error("fatal: not a git repository");
  throw new Error(`unexpected git call on a packaged install: git ${args.join(" ")}`);
}

type Kind = "git" | "tarball" | "homebrew" | "docker" | "dev";
const KINDS: Kind[] = ["git", "tarball", "homebrew", "docker", "dev"];

interface Spawned {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** The env keys each script reads (scripts/update.sh and .ps1 for git,
 *  install.sh and .ps1 for a tarball; the brew script reads none of them). An
 *  unset key and an empty one read the same to every script (`${X:-}`,
 *  `if ($env:X)`), so both are shown as "". */
const READS: Record<string, string[]> = {
  bash: [],
  git: ["STAGE_UPDATE_ALLOW_UNSIGNED", "STAGE_UPDATE_BRANCH", "STAGE_UPDATE_CHECKOUT", "STAGE_UPDATE_DEFER_RESTART", "STAGE_UPDATE_STEP_DOWN", "STAGE_UPDATE_TAG", "STAGE_UPDATE_TAG_COMMIT"],
  tarball: ["STAGE_TRACK", "STAGE_UPDATE_DEFER_RESTART", "STAGE_UPDATE_MODE", "STAGE_VERSION"],
  homebrew: [],
};
/** What every script is handed, whichever it is. */
const PROTOCOL_KEYS = [
  "STAGE_UPDATE_LIVE_LOG",
  "STAGE_UPDATE_LOG",
  "STAGE_UPDATE_NODE_DIR",
  "STAGE_UPDATE_PROGRESS",
  "STAGE_UPDATE_REPO",
  "STAGE_UPDATE_RESTART_PENDING",
  "STAGE_UPDATE_RESULT",
  "STAGE_UPDATE_SERVER_PID",
  "STAGE_UPDATE_SERVER_URL",
];

const norm = (s: string) => s.split(APP_ROOT).join("<root>").split(TMP).join("<data>").replace(process.platform, "<platform>");

function updaterFor(
  checkout: boolean,
  opts: { dirty?: boolean; noTags?: boolean; offline?: boolean; spawned?: Spawned[]; head?: () => string; tags?: () => string[]; version?: string; onSpawn?: (env: Record<string, string>) => void; releases?: () => Promise<typeof RELEASES>; pid?: number } = {},
) {
  const spawned = opts.spawned ?? [];
  return new Updater({
    git: checkout ? checkoutGit(opts.dirty === true, opts.noTags === true, opts.offline === true, opts.head, opts.tags) : noRepoGit,
    fetchReleases: opts.releases ?? (async () => RELEASES),
    fetchTagCommit: async () => "a".repeat(40),
    fetchTap: async () => new Response('class StageUtilityBeta < Formula\n  version "1.10.0-beta.31"\nend\n'),
    version: () => opts.version ?? "1.10.0-beta.30",
    pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
    stallMs: 60_000,
    spawn: ((command: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      spawned.push({ command, args, cwd: o.cwd, env: o.env });
      opts.onSpawn?.(o.env);
      return { pid: opts.pid, unref() {}, on() {}, once() {} };
    }) as never,
  });
}

/** The status every client reads, without what depends on the clock or the machine. */
function statusOf(u: InstanceType<typeof Updater>): Record<string, unknown> {
  const { lastCheckedAt: _at, selfRecovers, ...rest } = u.getStatus() as unknown as Record<string, unknown>;
  assert.equal(typeof selfRecovers, "boolean");
  // When the check that could not be completed began is the clock's, not the cell's.
  const incomplete = rest.checkIncomplete as Record<string, unknown> | undefined;
  return incomplete ? { ...rest, checkIncomplete: { ...incomplete, since: "<since>" } } : rest;
}

/** What an apply did: its refusal, or what it spawned and said. */
async function applyOutcome(heard: ConsoleRecord, act: () => Promise<unknown>, spawned: Spawned[]) {
  heard.lines.length = 0;
  try {
    await act();
  } catch (err) {
    return { refused: (err as Error).message, said: heard.text("log", "warn").map(norm) };
  }
  assert.equal(spawned.length, 1, "one apply spawns once");
  const [s] = spawned;
  const strategy = /strategy=(\w+)/.exec(heard.text("log", "warn").join("\n"))?.[1] ?? "bash";
  const env = Object.fromEntries(READS[strategy].map((k) => [k, s.env[k] ?? ""]));
  for (const k of PROTOCOL_KEYS) assert.ok(s.env[k], `${k} reaches every script`);
  return { command: norm(s.command), args: s.args.map(norm), cwd: norm(s.cwd), env, said: heard.text("log", "warn").map(norm) };
}

const brewPresent = BREW_PATHS.some((p) => fs.existsSync(p));
let savedKind: string | undefined;

function declare(kind: Kind): void {
  if (kind === "dev") delete process.env.STAGE_UTILITY_INSTALL_KIND;
  else process.env.STAGE_UTILITY_INSTALL_KIND = kind;
}

function clearRunFiles(): void {
  for (const f of ["update-track", "update-result.json", "update-result.json.prev", "update-progress.json", "update-live.log", "update-restart-pending", "update-script.json"]) {
    fs.rmSync(path.join(TMP, f), { force: true });
  }
}

beforeEach(async () => {
  savedKind = process.env.STAGE_UTILITY_INSTALL_KIND;
  clearRunFiles();
  // An earlier cell's attempt with its run files cleared is an unfinished update of
  // its release (Updater.failedUpdate); each cell starts with none on file.
  await updateNoticesStore.update((cur) => ({ ...cur, lastAttempt: null, attempted: [], lastRunAt: null, recordLost: false }));
});
afterEach(() => {
  if (savedKind === undefined) delete process.env.STAGE_UTILITY_INSTALL_KIND;
  else process.env.STAGE_UTILITY_INSTALL_KIND = savedKind;
});

// ---- the check -----------------------------------------------------------

const CHECKOUT_STATUS = {
  isGitRepo: true,
  branch: "beta",
  tracks: ["main", "beta"],
  version: "1.10.0-beta.30",
  currentSha: "abc1234",
  currentDate: "2026-08-12T00:00:00Z",
  behind: 1,
  behindUserFacing: 1,
  latestSha: "def5678",
  latestDate: "2026-08-13T00:00:00Z",
  changelog: ["x — the newest fix"],
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
  trackSource: "git",
  currentTag: "v1.10.0-beta.30",
  targetTag: "v1.10.0-beta.31",
  releasesBehind: 1,
  unreleasedCommits: 1,
  tagBased: true,
  aheadOfRelease: false,
  changelogSections: [{ section: "Fixed", lines: ["x — the newest fix"], omitted: 0 }],
  changelogIntro: null,
};

const PACKAGED_UNKNOWN_TRACK = {
  isGitRepo: false,
  branch: null,
  tracks: ["main", "beta"],
  version: "1.10.0-beta.30",
  currentSha: null,
  currentDate: null,
  behind: 0,
  behindUserFacing: 0,
  latestSha: null,
  latestDate: null,
  changelog: [],
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: "Could not tell which update track this install follows, so there is nothing to compare against. Reinstall with the documented installer.",
  // With no track there is nothing to check against: a check that cannot be completed.
  checkIncomplete: { cause: "check", lastCompleteAt: null, since: "<since>" },
  autoApplyBlocked: { why: "check" },
  trackSource: "unknown",
};

const updatable = { canUpdate: true, updateBlockedReason: null };
const unrecognised = {
  canUpdate: false,
  updateBlockedReason:
    'Could not tell how this copy was installed (detected "unknown"), so there is no safe way to update it in place. Update from the command line on the server.',
};
const brewState = brewPresent
  ? { ...updatable, canDeferRestart: false }
  : { canUpdate: false, updateBlockedReason: `Could not find brew. Looked in: ${BREW_PATHS.join(", ")}.`, canDeferRestart: false };

const PACKAGED_STATUS = {
  isGitRepo: false,
  branch: "beta",
  tracks: ["main", "beta"],
  version: "1.10.0-beta.30",
  currentSha: null,
  currentDate: null,
  behind: 1,
  behindUserFacing: 1,
  latestSha: null,
  latestDate: "2026-08-13T00:00:00Z",
  changelog: ["x — the newest fix"],
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
  trackSource: "version",
  tagBased: true,
  changelogSections: [{ section: "Fixed", lines: ["x — the newest fix"], omitted: 0 }],
  changelogIntro: null,
  currentTag: "v1.10.0-beta.30",
  targetTag: "v1.10.0-beta.31",
  releasesBehind: 1,
  unreleasedCommits: 0,
  awaitingPackage: null,
};

const CHECK: Record<`${Kind} ${"checkout" | "packaged"}`, Record<string, unknown>> = {
  "git checkout": { ...CHECKOUT_STATUS, ...updatable },
  "git packaged": { ...PACKAGED_UNKNOWN_TRACK, ...updatable },
  "tarball checkout": { ...CHECKOUT_STATUS, ...updatable },
  "tarball packaged": { ...PACKAGED_STATUS, ...updatable },
  "homebrew checkout": { ...CHECKOUT_STATUS, ...brewState },
  "homebrew packaged": { ...PACKAGED_STATUS, ...brewState },
  "docker checkout": { ...CHECKOUT_STATUS, ...unrecognised },
  "docker packaged": { ...PACKAGED_UNKNOWN_TRACK, ...unrecognised },
  "dev checkout": { ...CHECKOUT_STATUS, ...updatable },
  "dev packaged": { ...PACKAGED_UNKNOWN_TRACK, ...updatable },
};

describe("the check, per install kind and per checkout answer", () => {
  for (const kind of KINDS) {
    for (const checkout of [true, false]) {
      const cell = `${kind} ${checkout ? "checkout" : "packaged"}` as const;
      it(cell, async (t: TestContext) => {
        recordConsole(t);
        declare(kind);
        const u = updaterFor(checkout);
        await u.checkForUpdate();
        assert.deepEqual(statusOf(u), CHECK[cell]);
      });
    }
  }
});

describe("the check where the cells above do not reach", () => {
  // A tag listing that fails is a check that cannot be completed, like a failed fetch
  // of the tags: it does not read as "no tags", which followed the branch tip and
  // counted as complete. Nothing new is offered, and the schedule applies nothing.
  it("a checkout whose tag listing fails cannot be checked: nothing new offered, no tip followed", async (t: TestContext) => {
    recordConsole(t);
    declare("git");
    const cold = await updaterFor(true, { noTags: true }).checkForUpdate();
    assert.equal(cold.checkIncomplete?.cause, "tags", "a failed tag listing counted as a complete check");
    assert.deepEqual([cold.tagBased, cold.targetTag, cold.releasesBehind, cold.behind], [undefined, undefined, undefined, 0], "a failed tag listing offered the branch tip");
    let listing = true;
    const u = updaterFor(true, { tags: () => {
      if (!listing) throw new Error("fatal: malformed object name origin/beta");
      return ["v1.10.0-beta.31", "v1.10.0-beta.30"];
    } });
    assert.equal((await u.checkForUpdate()).targetTag, "v1.10.0-beta.31");
    listing = false;
    const s = await u.checkForUpdate();
    assert.equal(s.checkIncomplete?.cause, "tags");
    assert.equal(s.targetTag, "v1.10.0-beta.31", "what was confirmed before is still offered");
    assert.equal(s.tagBased, true);
  });

  // What the status tells the UI before an action that exits: whether a service
  // manager brings the server back. With no supervisor in the environment, it is
  // the install kind alone.
  it("reports whether the server comes back by itself, per install kind", async (t: TestContext) => {
    recordConsole(t);
    const keys = ["INVOCATION_ID", "JOURNAL_STREAM", "XPC_SERVICE_NAME"];
    const saved = keys.map((k) => process.env[k]);
    t.after(() => keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]))));
    for (const k of keys) delete process.env[k];
    const got = KINDS.map((kind) => {
      declare(kind);
      return `${kind} ${updaterFor(false).getStatus().selfRecovers}`;
    });
    assert.deepEqual(got, ["git false", "tarball true", "homebrew true", "docker false", "dev false"]);
  });
});

// ---- the apply -----------------------------------------------------------

const GIT_SPAWN = { command: "bash", args: ["<root>/scripts/update.sh"], cwd: "<root>" };
/** The download-then-run script tarball-strategy.test.ts runs; here only that the updater spawns it. */
const TARBALL_SCRIPT = new TarballStrategy("linux").plan({ track: "beta", checkout: false, deferRestart: false, version: null, stepDown: null, env: {} }).args[1];
const TARBALL_SPAWN = { command: "bash", args: ["-c", TARBALL_SCRIPT], cwd: "/" };
const gitEnv = (over: Record<string, string> = {}) => ({
  STAGE_UPDATE_ALLOW_UNSIGNED: "",
  STAGE_UPDATE_BRANCH: "beta",
  STAGE_UPDATE_CHECKOUT: "",
  STAGE_UPDATE_DEFER_RESTART: "",
  STAGE_UPDATE_STEP_DOWN: "",
  STAGE_UPDATE_TAG: "v1.10.0-beta.31",
  STAGE_UPDATE_TAG_COMMIT: "a".repeat(40),
  ...over,
});
const TARBALL_ENV = {
  STAGE_TRACK: "beta",
  STAGE_UPDATE_DEFER_RESTART: "",
  STAGE_UPDATE_MODE: "swap",
  STAGE_VERSION: "v1.10.0-beta.31",
};
const said = (kind: string, spawn: string, what = "applying update on beta", to = "v1.10.0-beta.31") => [
  `[updater] ${what} — v1.10.0-beta.30 -> ${to} (1 commit)`,
  `[updater] install kind=${kind} strategy=${kind} platform=<platform> root=<root>`,
  `[updater] spawning ${spawn}`,
];
const GIT_SAID = said("git", "(cwd=<root>): bash <root>/scripts/update.sh");
const TARBALL_SAID = said("tarball", `(cwd=/): bash -c ${TARBALL_SCRIPT}`);
const NO_TRACK =
  "Cannot tell which release track this install follows, so there is nothing safe to update to. Pick a track in Settings → Advanced, or re-run the installer with STAGE_TRACK set.";
const NO_BREW = { refused: `Could not find brew. Looked in: ${BREW_PATHS.join(", ")}.`, said: [] };

const APPLY: Record<`${Kind} ${"checkout" | "packaged"}`, unknown> = {
  "git checkout": { ...GIT_SPAWN, env: gitEnv(), said: GIT_SAID },
  "git packaged": { refused: NO_TRACK, said: [] },
  "tarball checkout": { ...TARBALL_SPAWN, env: TARBALL_ENV, said: TARBALL_SAID },
  "tarball packaged": { ...TARBALL_SPAWN, env: TARBALL_ENV, said: TARBALL_SAID },
  // Asserted by shape below when brew is on this machine.
  "homebrew checkout": brewPresent ? null : NO_BREW,
  "homebrew packaged": brewPresent ? null : NO_BREW,
  "docker checkout": { refused: unrecognised.updateBlockedReason, said: [] },
  "docker packaged": { refused: unrecognised.updateBlockedReason, said: [] },
  "dev checkout": { ...GIT_SPAWN, env: gitEnv(), said: GIT_SAID },
  "dev packaged": { refused: NO_TRACK, said: [] },
};

describe("the apply after a check, per install kind and per checkout answer", () => {
  for (const kind of KINDS) {
    for (const checkout of [true, false]) {
      const cell = `${kind} ${checkout ? "checkout" : "packaged"}` as const;
      it(cell, async (t: TestContext) => {
        const heard = recordConsole(t);
        declare(kind);
        const spawned: Spawned[] = [];
        const u = updaterFor(checkout, { spawned });
        await u.checkForUpdate();
        const got = await applyOutcome(heard, () => u.applyUpdate(), spawned);
        const want = APPLY[cell];
        if (want === null) {
          // Homebrew with brew on this machine: the brew script, from /.
          const g = got as { command: string; args: string[]; cwd: string; env: object; said: string[] };
          assert.equal(g.command, "bash");
          assert.equal(g.cwd, "/");
          assert.match(g.args[1], / upgrade stage-utility-beta;/);
          assert.deepEqual(g.env, {});
          assert.deepEqual(g.said.slice(0, 2), said("homebrew", "").slice(0, 2));
        } else {
          assert.deepEqual(got, want);
        }
      });
    }
  }

  // The update script asks the server to stop for its restart with a token made
  // for its run (exit-for-update.ts), and waits EXIT_WAIT_SEC for the exit before
  // forcing it. Both reach the script, and only the script: the token is not in
  // this server's own environment, on any line it logs, in update.log or in the
  // status the page reads. It is taken by the first accepted ask, which leaves
  // through the way out.
  // A script that never asks (Homebrew's: brew restarts the service) is handed no
  // token, so neither it nor brew and its children hold one.
  it("hands a token only to a script that asks the server to stop", { skip: brewPresent ? false : "brew is not installed, so a Homebrew apply refuses" }, async (t: TestContext) => {
    recordConsole(t);
    const tokens: Record<string, string | undefined> = {};
    for (const kind of ["tarball", "homebrew"] as const) {
      declare(kind);
      const spawned: Spawned[] = [];
      const u = updaterFor(false, { spawned });
      await u.checkForUpdate();
      await u.applyUpdate();
      assert.equal(spawned.length, 1, `${kind}: one apply spawns once`);
      tokens[kind] = spawned[0].env.STAGE_UPDATE_EXIT_TOKEN;
      clearRunFiles();
    }
    assert.match(tokens.tarball ?? "", /^[0-9a-f]{64}$/);
    assert.equal(tokens.homebrew, undefined, "the Homebrew script, brew and its children were handed the token");
  });

  it("hands the script a token of its own and the wait, and takes the token once", async (t: TestContext) => {
    const heard = recordConsole(t);
    declare("tarball");
    const spawned: Spawned[] = [];
    const u = updaterFor(false, { spawned });
    await u.checkForUpdate();
    await u.applyUpdate();
    const token = spawned[0].env.STAGE_UPDATE_EXIT_TOKEN;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(spawned[0].env.STAGE_UPDATE_EXIT_WAIT_SEC, String(EXIT_WAIT_SEC));
    assert.equal(spawned[0].env.STAGE_UPDATE_COMEBACK_WAIT_SEC, String(COMEBACK_WAIT_SEC));
    assert.equal(process.env.STAGE_UPDATE_EXIT_TOKEN, undefined, "the token is in the script's environment, not this server's");
    // Not the launchd kick a tarball install on a Mac would spawn: a git checkout plans none.
    declare("git");
    const left: number[] = [];
    setWayOut((code) => void left.push(code));
    const req = (presented: string) =>
      ({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-stage-update-token": presented } }) as unknown as http.IncomingMessage;
    const open = { active: false, reasons: [] };
    assert.deepEqual(u.exitForUpdate(req(token), open), { status: 200, body: { exiting: true } });
    assert.equal(u.exitForUpdate(req(token), open).status, 403, "a token is good for one ask");
    await until(() => left.length === 1, "the way out");
    assert.deepEqual(left, [0], "an accepted ask leaves through exitForRestart's way out, once");
    const logFile = fs.existsSync(path.join(TMP, "update.log")) ? fs.readFileSync(path.join(TMP, "update.log"), "utf8") : "";
    const status = JSON.stringify(u.getStatus());
    const said = [...heard.text("log", "warn", "error"), logFile, status].join("\n");
    assert.match(said, /the update script asked the server to stop for its restart/);
    assert.match(said, /refused a request to stop the server for an update: its token is missing, not this update's, or already used/);
    // The token is absent at every level, so the console is read at every level.
    const everything = [heard.everything(), logFile, status].join("\n");
    assert.ok(!everything.includes(token), "the token appeared in a log line, update.log or the status");
  });

  it("a deferred restart reaches the git script and the installer alike", async (t: TestContext) => {
    recordConsole(t);
    for (const kind of ["git", "tarball"] as const) {
      declare(kind);
      const spawned: Spawned[] = [];
      const u = updaterFor(kind === "git", { spawned });
      await u.checkForUpdate();
      await u.applyUpdate({ deferRestart: true });
      assert.equal(spawned[0].env.STAGE_UPDATE_DEFER_RESTART, "1", kind);
      clearRunFiles();
    }
  });

  it("a dirty checkout refuses the update and the track switch, each in its own words", async (t: TestContext) => {
    recordConsole(t);
    declare("git");
    const spawned: Spawned[] = [];
    const u = updaterFor(true, { dirty: true, spawned });
    await u.checkForUpdate();
    await assert.rejects(u.applyUpdate(), { message: "Working tree has uncommitted changes; resolve them before updating." });
    await assert.rejects(u.switchTrack("main"), { message: "Working tree has uncommitted changes; resolve them before switching tracks." });
    await assert.rejects(u.switchTrack("nope"), { message: "Unknown update track: nope" });
    assert.equal(spawned.length, 0);
  });

  // The refusal was gated on a check having succeeded: an update right after boot,
  // one after a check that failed (offline), and every track switch went ahead
  // over the changes, and the script then failed its merge or carried them across.
  it("a dirty checkout refuses with no check run, and after a check that failed", async (t: TestContext) => {
    recordConsole(t);
    declare("git");
    const spawned: Spawned[] = [];
    const fresh = updaterFor(true, { dirty: true, spawned });
    await assert.rejects(fresh.applyUpdate(), { message: "Working tree has uncommitted changes; resolve them before updating." });
    await assert.rejects(fresh.switchTrack("main"), { message: "Working tree has uncommitted changes; resolve them before switching tracks." });
    const offline = updaterFor(true, { dirty: true, offline: true, spawned });
    await offline.checkForUpdate();
    assert.equal(offline.getStatus().isGitRepo, false, "the failed check left the status saying nothing about git");
    await assert.rejects(offline.applyUpdate(), { message: "Working tree has uncommitted changes; resolve them before updating." });
    await assert.rejects(offline.switchTrack("main"), { message: "Working tree has uncommitted changes; resolve them before switching tracks." });
    assert.equal(spawned.length, 0, "nothing is spawned over the changes");
  });

  it("an unrecognised install refuses a track switch before anything else", async (t: TestContext) => {
    recordConsole(t);
    declare("docker");
    const u = updaterFor(false);
    await assert.rejects(u.switchTrack("main"), { message: unrecognised.updateBlockedReason });
  });

  it("a track switch on a checkout checks out the other track's newest tag", async (t: TestContext) => {
    const heard = recordConsole(t);
    declare("git");
    const spawned: Spawned[] = [];
    const u = updaterFor(true, { spawned });
    await u.checkForUpdate();
    const got = await applyOutcome(heard, () => u.switchTrack("main"), spawned);
    assert.deepEqual(got, {
      ...GIT_SPAWN,
      env: gitEnv({ STAGE_UPDATE_BRANCH: "main", STAGE_UPDATE_CHECKOUT: "1", STAGE_UPDATE_TAG: "", STAGE_UPDATE_TAG_COMMIT: "" }),
      said: said("git", "(cwd=<root>): bash <root>/scripts/update.sh", "switching to main", "def5678"),
    });
  });

  // An update that holds its restart for the operator. Homebrew cannot: brew stops the service itself.
  for (const [kind, checkout, held] of [["git", true, "1"], ["tarball", false, "1"], ["homebrew", false, ""]] as const) {
    it(`${kind}: an apply that asks to defer its restart ${held ? "hands the script the request" : "is not handed it"}`, async (t: TestContext) => {
      if (kind === "homebrew" && !brewPresent) return t.skip("needs brew on this machine, like the cells above");
      recordConsole(t);
      declare(kind);
      const spawned: Spawned[] = [];
      const u = updaterFor(checkout, { spawned });
      await u.checkForUpdate();
      await u.applyUpdate({ deferRestart: true });
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].env.STAGE_UPDATE_DEFER_RESTART, held);
    });
  }

  it("a track switch whose tags cannot be listed goes unpinned, says so, and passes on no inherited tag", async (t: TestContext) => {
    const saved = process.env.STAGE_UPDATE_TAG;
    process.env.STAGE_UPDATE_TAG = "v9.9.9";
    t.after(() => (saved === undefined ? delete process.env.STAGE_UPDATE_TAG : (process.env.STAGE_UPDATE_TAG = saved)));
    const heard = recordConsole(t);
    declare("git");
    const spawned: Spawned[] = [];
    const u = updaterFor(true, { noTags: true, spawned });
    const got = (await applyOutcome(heard, () => u.switchTrack("main"), spawned)) as { env: Record<string, string>; said: string[] };
    assert.equal(got.env.STAGE_UPDATE_TAG, "", "a tagless apply must not hand the script a tag the server inherited");
    assert.equal(got.env.STAGE_UPDATE_BRANCH, "main");
    assert.equal(got.env.STAGE_UPDATE_CHECKOUT, "1");
    assert.match(got.said[0], /^\[updater\] could not resolve the newest release on main, so none is pinned — .*malformed object name/);
  });

  it("a track switch on a tarball install pins the newest published release on that track", async (t: TestContext) => {
    const heard = recordConsole(t);
    declare("tarball");
    const spawned: Spawned[] = [];
    const u = updaterFor(false, { spawned });
    const got = (await applyOutcome(heard, () => u.switchTrack("main"), spawned)) as { env: Record<string, string>; cwd: string };
    assert.equal(got.cwd, "/");
    assert.equal(got.env.STAGE_TRACK, "main");
    assert.equal(got.env.STAGE_VERSION, "");
  });
});

// ---- what the poller decides once the script reports -------------------------

describe("the restart decision, once the script reports", () => {
  async function started(t: TestContext, pid?: number) {
    const heard = recordConsole(t);
    declare("tarball");
    const spawned: Spawned[] = [];
    const u = updaterFor(false, { spawned, pid });
    await u.checkForUpdate();
    await u.applyUpdate();
    assert.equal(u.getStatus().phase, "updating");
    const report = (ok: boolean, extra: Record<string, unknown> = {}) =>
      fs.writeFileSync(
        path.join(TMP, "update-result.json"),
        JSON.stringify({ ok, finishedAt: new Date(Date.now() + 1000).toISOString(), log: ok ? "" : "npm ci failed", ...extra }),
      );
    return { u, heard, report, token: spawned[0].env.STAGE_UPDATE_EXIT_TOKEN };
  }

  /** Real poller ticks, one a second, on a clock the test moves. */
  const seconds = (t: TestContext, n: number) => {
    for (let i = 0; i < n; i++) t.mock.timers.tick(1000);
  };

  it("a script that succeeded with no restart pending restarts into the new version", async (t: TestContext) => {
    const { u, heard, report } = await started(t);
    report(true);
    await until(() => u.getStatus().step === "restarting", "the poller to read the result", 5000);
    assert.equal(u.getStatus().phase, "updating");
    assert.ok(heard.text("log", "warn").includes("[updater] build succeeded — restarting into the new version"), JSON.stringify(heard.text("log", "warn")));
  });

  it("a deferred restart leaves the new build waiting for the operator", async (t: TestContext) => {
    const { u, heard, report } = await started(t);
    fs.writeFileSync(path.join(TMP, "update-restart-pending"), "now");
    report(true);
    await until(() => u.getStatus().phase === "idle", "the poller to read the result", 5000);
    const s = u.getStatus();
    assert.equal(s.step, null);
    assert.equal(s.restartPending, true);
    assert.ok(heard.text("log", "warn").includes("[updater] build applied — restart deferred until the operator takes it"), JSON.stringify(heard.text("log", "warn")));
  });

  // The script ended without stopping the server (it was killed, or held the restart and
  // could not write its marker): the page said "Restarting server" for ever, and Restart
  // was refused with "An update is already running."
  it("a restart that never comes is left waiting for the operator, past any honest one", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    const { u, heard, report } = await started(t);
    report(true);
    seconds(t, 2);
    assert.equal(u.getStatus().step, "restarting");
    fs.appendFileSync(path.join(TMP, "update-live.log"), "[update] the last thing it said\n");
    // The slowest restart that is still coming, Homebrew's: its bootout wait, the minute
    // `brew services` gives a stop, and a server's whole way out.
    seconds(t, EXIT_WAIT_SEC + 60 + Math.ceil(EXIT_BOUND_MS / 1000));
    assert.equal(u.getStatus().phase, "updating", "a restart that was still coming was given up on");
    assert.throws(() => u.restart(), /An update is already running/);

    seconds(t, 120);
    const s = u.getStatus();
    assert.deepEqual([s.phase, s.step, s.restartPending], ["idle", null, true], "the page still says the server is restarting");
    assert.deepEqual(s.autoApplyBlocked, { why: "restart", tag: "v1.10.0-beta.31" }, "the schedule would install it again and restart");
    const missed = "[updater] the restart into the new version did not happen within 3 minutes; this server keeps running the old one, and the new build waits for a restart from Settings (the update script has exited; it last said: the last thing it said)";
    assert.deepEqual(heard.text("log", "warn").filter((l) => /did not happen/.test(l)), [missed]);

    // Nothing restarts it but the operator, and the server that comes back waits for nothing.
    const left: number[] = [];
    setWayOut((code) => void left.push(code));
    seconds(t, 60);
    assert.deepEqual(left, []);
    declare("git"); // a tarball install on a Mac would spawn launchd's kick
    assert.equal(u.restart().restartPending, false);
    await until(() => left.length === 1, "the way out");
    const back = updaterFor(false, { version: "1.10.0-beta.31" }).getStatus();
    assert.deepEqual([back.version, back.phase, back.restartPending], ["1.10.0-beta.31", "idle", false]);
  });

  it("the wait for a restart is counted from the success, not from the last thing the script said", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    const { u, report } = await started(t, process.pid);
    seconds(t, 240); // a quiet build
    report(true);
    seconds(t, 3);
    assert.deepEqual([u.getStatus().phase, u.getStatus().step], ["updating", "restarting"], "a restart 3 s away was given up on");
  });

  // Auto-install left a restart waiting, and the operator pressed Update now for a newer
  // release: the old marker read as this run's, so the page went idle with the restart on
  // its way, and the new server came back still asking for one.
  it("an update started over a waiting restart is not taken for a deferred one, and its server waits for nothing", async (t: TestContext) => {
    const marker = path.join(TMP, "update-restart-pending");
    fs.writeFileSync(marker, "now");
    const { u, report } = await started(t);
    report(true);
    await until(() => u.getStatus().step === "restarting" || u.getStatus().phase === "idle", "the poller to read the result", 5000);
    assert.equal(u.getStatus().step, "restarting", "the last update's marker was read as this one's");
    assert.equal(updaterFor(false, { version: "1.10.0-beta.31" }).getStatus().restartPending, false, "the new server asks for the restart that started it");
  });

  // A crash, a reboot or an installer run by hand makes the restart the marker waits for.
  it("a restart that waited when the server started is over once it serves, and that is said once", (t: TestContext) => {
    const marker = path.join(TMP, "update-restart-pending");
    fs.writeFileSync(marker, "now");
    const heard = recordConsole(t);
    const u = updaterFor(false, { version: "1.10.0-beta.31" });
    u.recoverApplyRecord();
    assert.equal(u.getStatus().restartPending, true, "a start that has no port yet took the restart from the server that has it");
    u.nowServing();
    assert.equal(u.getStatus().restartPending, false, "the new server still offers the restart that started it");
    const next = updaterFor(false, { version: "1.10.0-beta.31" });
    next.recoverApplyRecord();
    next.nowServing();
    assert.deepEqual(heard.text("log", "warn").filter((l) => /waiting for a restart/.test(l)), ["[updater] an update was waiting for a restart, and this start ends the wait: running v1.10.0-beta.31"]);
  });

  it("a restart an update leaves waiting while the server starts stays waiting", () => {
    const marker = path.join(TMP, "update-restart-pending");
    const none = updaterFor(false);
    none.recoverApplyRecord();
    fs.writeFileSync(marker, "now");
    none.nowServing();
    assert.equal(none.getStatus().restartPending, true);
    const older = updaterFor(false);
    older.recoverApplyRecord();
    fs.utimesSync(marker, new Date(), new Date(Date.now() + 5000));
    older.nowServing();
    assert.equal(older.getStatus().restartPending, true);
  });

  it("an update that fails over a waiting restart leaves that restart waiting", async (t: TestContext) => {
    fs.writeFileSync(path.join(TMP, "update-restart-pending"), "now");
    const { u, report } = await started(t);
    report(false);
    await until(() => u.getStatus().phase === "idle", "the poller to read the result", 5000);
    assert.equal(u.getStatus().restartPending, true, "the build installed before it lost its restart");
  });

  // The script asks may-restart before it reports, so one that was frozen (a laptop asleep)
  // and carries on after the restart was given up on has only this question left to be held by.
  it("a script still running once its restart was given up on is still held by a live service", async (t: TestContext) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    const { u, report, token } = await started(t, process.pid);
    report(true);
    seconds(t, 200);
    assert.equal(u.getStatus().phase, "idle");
    const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-stage-update-token": token } } as unknown as http.IncomingMessage;
    const { status, body } = u.exitForUpdate(req, { active: true, reasons: ["A PCO service is live"] });
    // "no-update" would have the script signal the server instead.
    assert.deepEqual([status, (body as { reason: string }).reason], [409, "restart-held"]);
  });

  it("a script that finished with nothing to install restarts nothing, and is not a failure", async (t: TestContext) => {
    const { u, heard, report } = await started(t);
    assert.notEqual((await updateNoticesStore.load()).justUpdated, null, "the apply wrote its notice before the run");
    report(true, { unchanged: true });
    await until(() => u.getStatus().phase === "idle", "the poller to read the result", 5000);
    const s = u.getStatus();
    assert.equal(s.step, null, "not left waiting on a restart nothing will make");
    assert.equal(s.restartPending, false);
    assert.equal(s.lastResult?.ok, true);
    assert.equal(s.lastResult?.unchanged, true);
    await until(async () => (await updateNoticesStore.load()).justUpdated === null, "the notice written before the run to be taken back", 5000);
    assert.ok(heard.text("log", "warn").includes("[updater] the update finished with nothing to install; the server keeps running"), JSON.stringify(heard.text("log", "warn")));
    // Said at no level, so every level is read.
    assert.ok(!heard.text().some((l) => /restarting|FAILED/.test(l)), JSON.stringify(heard.text()));
  });

  it("a failed script leaves the server running and says so", async (t: TestContext) => {
    const { u, heard, report } = await started(t);
    report(false);
    await until(() => u.getStatus().phase === "idle", "the poller to read the result", 5000);
    const s = u.getStatus();
    assert.equal(s.step, null);
    assert.equal(s.lastResult?.ok, false);
    assert.equal(s.lastResult?.log, "npm ci failed");
    assert.ok(heard.text("log", "warn").includes("[updater] update to v1.10.0-beta.31 FAILED — server left running on the current version (see update.log)"), JSON.stringify(heard.text("log", "warn")));
  });
});

// ---- a packaged install while GitHub's releases cannot be read --------------

// A packaged install reads its releases from the same list, through the same read:
// the same rule applies. Its check already keeps the last numbers on a failure, so
// the release it had confirmed stays offered; nothing new can appear without a read.
describe("a packaged install while GitHub's releases cannot be read", () => {
  it("keeps the release it confirmed on offer, says the list cannot be read, and clears that once it can", async (t: TestContext) => {
    recordConsole(t);
    declare("tarball");
    let up = true;
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => {
        if (!up) throw new Error("Release check failed: GitHub answered 503");
        return RELEASES;
      },
      version: () => "1.10.0-beta.30",
    });
    assert.equal((await u.checkForUpdate()).targetTag, "v1.10.0-beta.31");
    up = false;
    const during = await u.checkForUpdate();
    assert.equal(during.targetTag, "v1.10.0-beta.31");
    assert.equal(during.releasesBehind, 1, "the release confirmed before the outage was taken back");
    assert.ok(during.checkIncomplete);
    up = true;
    assert.equal((await u.checkForUpdate()).checkIncomplete, undefined);
  });

  it("says a failed release check once per stretch, not once per check", async (t: TestContext) => {
    const heard = recordConsole(t);
    declare("tarball");
    const u = new Updater({
      git: noRepoGit,
      fetchReleases: async () => {
        throw new Error("Release check failed: GitHub answered 503");
      },
      version: () => "1.10.0-beta.30",
    });
    for (let i = 0; i < 3; i++) await u.checkForUpdate();
    // Said at no level, so every level is read.
    assert.deepEqual(heard.text().filter((l) => /the release check failed/.test(l)), [], "each failed check said so again");
    assert.equal(heard.text("log", "warn").filter((l) => /^\[updater\] cannot check for updates/.test(l)).length, 1);
  });
});

// ---- a checkout after an update that failed ---------------------------------

// update.sh moves the checkout to the release before it installs and builds, so a
// build that fails leaves HEAD on the new release under a server still running the
// old one. The panel must say what runs, that the update failed and why, and offer
// it again; only the operator retries it (the schedule's side is in
// stage-controller.service-times-known.test.ts).
describe("a checkout after an update that failed", () => {
  const OLD = "v1.10.0-beta.30";
  const NEW = "v1.10.0-beta.31";
  let head = OLD;
  /** "dies": the script stops before it writes anything (killed, a power cut). */
  let outcome: "fail" | "ok" | "dies" = "fail";
  // The script's verdict lands a moment after it starts, never inside spawn() itself:
  // a real one fetches and checks the release first.
  /** When the next run says it finished, once; a run's own clock otherwise. */
  let finishAt: string | null = null;
  const script = (env: Record<string, string>) => {
    if (outcome === "dies") return;
    const ok = outcome === "ok";
    const finishedAt = finishAt ?? new Date().toISOString();
    finishAt = null;
    setTimeout(() => {
      if (!ok) head = env.STAGE_UPDATE_TAG || NEW; // the move happens before the build that fails
      fs.writeFileSync(
        env.STAGE_UPDATE_RESULT,
        JSON.stringify({ ok, finishedAt, log: ok ? "" : "[update] npm run build\n[update] npm run build failed" }),
      );
    }, 20);
  };
  const make = (spawned: Spawned[] = [], version?: string) => updaterFor(true, { head: () => head, spawned, version, onSpawn: script });

  beforeEach(async () => {
    head = OLD;
    outcome = "fail";
    finishAt = null;
    declare("git");
    await updateNoticesStore.save({ ...(await updateNoticesStore.load()), justUpdated: null, lastAttempt: null, attempted: [], lastRunAt: null, recordLost: false });
  });

  /** An updater whose apply of NEW has just failed. */
  async function failedOnce(t: TestContext, spawned: Spawned[] = []) {
    const heard = recordConsole(t);
    const u = make(spawned);
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "the poller to read the failed result", 5000);
    return { u, heard };
  }

  it("shows the version still running, the failure and its reason, and still offers the release", async (t: TestContext) => {
    const { u, heard } = await failedOnce(t);
    const s = await u.checkForUpdate();
    assert.equal(s.currentTag, OLD, "the moved HEAD was reported as running");
    assert.equal(s.targetTag, NEW);
    assert.equal(s.releasesBehind, 1, "the release that failed read as installed, so nothing was offered");
    assert.deepEqual(s.failedUpdate, { tag: NEW, failedAt: s.lastResult?.finishedAt, dismissed: false });
    assert.match(s.lastResult?.log ?? "", /npm run build failed$/);
    assert.equal(retryHeld(s), true);
    assert.ok(heard.text("log", "warn").includes(`[updater] update to ${NEW} FAILED — server left running on the current version (see update.log)`), JSON.stringify(heard.text("log", "warn")));
  });

  it("Try again runs the same release, says so, and a second failure keeps it offered", async (t: TestContext) => {
    const spawned: Spawned[] = [];
    // The app's zone, not the host's (this machine's is not Auckland's), and a failure
    // at a time whose clock in that zone is known: 03:04 UTC is 16:04 in Auckland.
    setAppTimeZone("Pacific/Auckland");
    t.after(() => setAppTimeZone(null));
    finishAt = "2099-01-02T03:04:05.000Z";
    const { u, heard } = await failedOnce(t, spawned);
    const first = u.getStatus().failedUpdate?.failedAt;
    await new Promise((r) => setTimeout(r, 5));
    await u.applyUpdate();
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].env.STAGE_UPDATE_TAG, NEW, "Try again ran another release");
    assert.equal(first, "2099-01-02T03:04:05.000Z");
    // In the app's zone, as the schedule's hold line says it, never a UTC instant.
    assert.ok(heard.text("log", "warn").includes(`[updater] trying ${NEW} again by hand; it failed at 16:04 Friday 2 Jan`), JSON.stringify(heard.text("log", "warn")));
    await until(() => u.getStatus().phase === "idle", "the poller to read the second failure", 5000);
    const s = await u.checkForUpdate();
    assert.equal(s.failedUpdate?.tag, NEW);
    assert.notEqual(s.failedUpdate?.failedAt, first, "the notice still names the first failure");
    assert.equal(s.releasesBehind, 1);
    assert.equal(retryHeld(s), true);
  });

  it("names the failed release after a restart, whether the restart came up on the old version or the moved tree", async (t: TestContext) => {
    await failedOnce(t);
    await updateNoticesStore.reload(); // what a new process reads
    for (const version of [OLD, NEW].map((v) => v.slice(1))) {
      const s = await make([], version).checkForUpdate();
      assert.equal(s.failedUpdate?.tag, NEW, `a restart on ${version} forgot which release failed`);
      assert.equal(s.currentTag, `v${version}`);
      assert.equal(retryHeld(s), true, `a restart on ${version} let the schedule retry the release that failed`);
      // What the schedule reads: held on the release that failed, the moved tree included.
      assert.deepEqual(s.autoApplyBlocked, { why: "failed", tag: NEW }, `a restart on ${version} left the schedule free to retry it`);
    }
  });

  // The failed run moved HEAD onto the release, which it reached only through that
  // release's verified signed manifest, so the release stays offered even with
  // nothing confirmed in memory (a restart during the outage).
  it("keeps Try again on offer while GitHub's releases cannot be read, a restart included", async (t: TestContext) => {
    recordConsole(t);
    let readable = true;
    const u = updaterFor(true, { head: () => head, onSpawn: script, releases: async () => {
      if (!readable) throw new Error("Release check failed: GitHub answered 503");
      return RELEASES;
    } });
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "the poller to read the failed result", 5000);
    readable = false;
    const outage = async () => {
      throw new Error("Release check failed: GitHub answered 503");
    };
    for (const box of [u, updaterFor(true, { head: () => head, releases: outage })]) {
      const s = await box.checkForUpdate();
      assert.ok(s.checkIncomplete);
      assert.equal(s.targetTag, NEW);
      assert.equal(retryHeld(s), true, "the failed release lost its Try again in the outage");
      assert.deepEqual(s.autoApplyBlocked, { why: "check" }, "the schedule was free while the check could not be completed");
    }
  });

  // A run that went ahead without its record would leave the previous release
  // recorded: its failure named as that release, the hold on the wrong one.
  it("an update whose release cannot be recorded does not start, says why, and the last failure keeps its name", async (t: TestContext) => {
    const spawned: Spawned[] = [];
    const { u, heard } = await failedOnce(t, spawned);
    const real = updateNoticesStore.update.bind(updateNoticesStore);
    let refusals = 0;
    t.mock.method(updateNoticesStore, "update", (async (...args: Parameters<typeof real>) => {
      if (refusals++ === 0) throw new Error("ENOSPC: no space left on device");
      return real(...args);
    }) as typeof real);
    await assert.rejects(() => u.applyUpdate(), { message: "Updates cannot start: update-notices.json in the data folder cannot be written (ENOSPC: no space left on device). They start again once it can be." });
    assert.equal(spawned.length, 1, "an update started with the previous release still recorded");
    assert.equal(u.getStatus().failedUpdate?.tag, NEW);
    assert.ok(heard.text("log", "warn").includes("[updater] Updates cannot start: update-notices.json in the data folder cannot be written (ENOSPC: no space left on device). They start again once it can be."), JSON.stringify(heard.text("log", "warn")));
  });

  it("an update recorded and then refused at launch puts the last failure's record back", async (t: TestContext) => {
    const { u } = await failedOnce(t);
    const before = (await updateNoticesStore.load()).lastAttempt;
    (u as unknown as { launch: () => never }).launch = () => {
      throw new Error("An earlier update is still running; wait for it to finish, then try again.");
    };
    await assert.rejects(() => u.applyUpdate(), /still running/);
    assert.deepEqual((await updateNoticesStore.load()).lastAttempt, before, "a run that never started replaced the record of the last failure");
    assert.equal(u.getStatus().failedUpdate?.tag, NEW);
  });

  // HEAD is on the release the failed run moved it to, and GitHub answers without
  // naming it (pulled, or never published): Try again is the operator's, and the
  // schedule must not aim at it.
  it("HEAD on an unconfirmed release after a failed update: Try again offered, the schedule does nothing", async (t: TestContext) => {
    recordConsole(t);
    let listed = RELEASES;
    const u = updaterFor(true, { head: () => head, onSpawn: script, releases: async () => listed });
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "the poller to read the failed result", 5000);
    listed = RELEASES.filter((r) => r.tag !== NEW);
    const s = await u.checkForUpdate();
    assert.equal(s.checkIncomplete, undefined);
    assert.equal(s.targetTag, NEW, "Try again lost its release");
    assert.equal(retryHeld(s), true);
    const decision = autoApplyDecision({ cfg: { mode: "auto-full", dayOfWeek: null, hour: 3 }, behind: s.behind, updating: false, serviceLive: false, windowUntil: null, owed: true, blocked: s.autoApplyBlocked ?? null, now: { weekday: 0, hour: 3 } });
    assert.deepEqual(decision, { apply: false, why: "held", blocked: { why: "failed", tag: NEW } }, "the schedule would apply a release the list does not name");
  });

  // A restart onto the moved tree runs the failed release's code from source, while
  // the pages are whatever the last finished build left: build/.built-rev names the
  // commit that build finished on, and the failed run removed it.
  it("after a restart onto the half-built release, says the pages are still the old release's", async (t: TestContext) => {
    await failedOnce(t);
    await updateNoticesStore.reload();
    const builtRev = path.join(ROOT, "build", ".built-rev");
    fs.rmSync(builtRev, { force: true });
    const s = await make([], NEW.slice(1)).checkForUpdate();
    assert.deepEqual(s.failedUpdate?.halfInstalled, { pagesFrom: OLD }, "a restart onto an unfinished build read as installed");
    // Built in full for what runs: nothing half about it.
    fs.mkdirSync(path.dirname(builtRev), { recursive: true });
    fs.writeFileSync(builtRev, `${"f".repeat(40)}\n`);
    t.after(() => fs.rmSync(path.join(ROOT, "build"), { recursive: true, force: true }));
    assert.equal((await make([], NEW.slice(1)).checkForUpdate()).failedUpdate?.halfInstalled, undefined);
    // Still on the old release: the pages are its own.
    fs.rmSync(builtRev, { force: true });
    assert.equal((await make([], OLD.slice(1)).checkForUpdate()).failedUpdate?.halfInstalled, undefined);
  });

  // Try again from the half-built tree fails again: the pages are still the release the
  // FIRST attempt left, whatever the process runs now, through every further failure and
  // restart; one that succeeds clears it.
  it("names the pages' release right through a second and a third failure, each after a restart, until one succeeds", async (t: TestContext) => {
    await failedOnce(t);
    fs.rmSync(path.join(ROOT, "build", ".built-rev"), { force: true });
    for (const attempt of ["second", "third"]) {
      await updateNoticesStore.reload(); // a restart onto the moved tree
      const box = make([], NEW.slice(1));
      await box.checkForUpdate();
      await box.applyUpdate(); // Try again, as the notice asks; it fails again
      await until(() => box.getStatus().phase === "idle", "the poller to read the failure", 5000);
      const s = await box.checkForUpdate();
      assert.equal(s.failedUpdate?.tag, NEW);
      assert.deepEqual(s.failedUpdate?.halfInstalled, { pagesFrom: OLD }, `after the ${attempt} failure the pages were named as the release that failed`);
    }
    await updateNoticesStore.reload();
    const box = make([], NEW.slice(1));
    await box.checkForUpdate();
    outcome = "ok";
    await box.applyUpdate();
    await until(() => box.getStatus().step === "restarting", "the poller to read the success", 5000);
    assert.equal(box.getStatus().failedUpdate, undefined, "a Try again that succeeded left the notice");
  });

  // The launch clears the last result for its run; one that throws after that point
  // must not take the failure, and with it the schedule's hold, along with it.
  for (const where of ["the spawn", "the strategy's plan"] as const) {
    it(`a Try again that throws at ${where} keeps the failure and its hold`, async (t: TestContext) => {
      const { u } = await failedOnce(t);
      if (where === "the spawn") {
        (u as unknown as { deps: { spawn: unknown } }).deps.spawn = () => {
          throw new Error("spawn bash EAGAIN");
        };
      } else {
        (u as unknown as { strategy: { plan: unknown } }).strategy.plan = () => {
          throw new Error("no plan");
        };
      }
      await assert.rejects(() => u.applyUpdate());
      const s = u.getStatus();
      assert.equal(s.failedUpdate?.tag, NEW, `a launch that threw at ${where} lost the failure`);
      assert.equal(s.failedUpdate?.unfinished, undefined, `a launch that threw at ${where} lost the failure's reason`);
      assert.match(s.lastResult?.log ?? "", /npm run build failed$/);
      assert.equal(s.phase, "idle");
      assert.equal(retryHeld({ ...s, targetTag: NEW }), true, "the schedule could retry the release that failed");
    });
  }

  // Every write in a launch can fail; none may leave a state that lets the schedule
  // retry the release that failed, or names the wrong one. The worst pair: the record
  // is written, the launch throws, and the put-back fails too.
  it("a Try again whose launch throws and whose put-back fails still holds the failed release", async (t: TestContext) => {
    const { u } = await failedOnce(t);
    (u as unknown as { deps: { spawn: unknown } }).deps.spawn = () => {
      throw new Error("spawn bash EAGAIN");
    };
    const real = updateNoticesStore.update.bind(updateNoticesStore);
    let writes = 0;
    t.mock.method(updateNoticesStore, "update", (async (...args: Parameters<typeof real>) => {
      if (++writes === 2) throw new Error("EIO: the put-back failed");
      return real(...args);
    }) as typeof real);
    await assert.rejects(() => u.applyUpdate(), /could not be put back/);
    const s = u.getStatus();
    assert.equal(s.failedUpdate?.tag, NEW, "the failed release lost its name");
    assert.equal(retryHeld({ ...s, targetTag: NEW }), true, "the schedule could retry the release that failed");
  });

  // A record of the last build that cannot be read (a directory where the file
  // should be, permissions) says nothing either way: no half-built notice, and the
  // check is not thrown away for it. Said once.
  it("a build record that cannot be read costs the check nothing, and the notice says what it cannot tell", async (t: TestContext) => {
    const { heard } = await failedOnce(t);
    await updateNoticesStore.reload();
    const builtRev = path.join(ROOT, "build", ".built-rev");
    fs.rmSync(builtRev, { recursive: true, force: true });
    fs.mkdirSync(builtRev, { recursive: true });
    t.after(() => fs.rmSync(path.join(ROOT, "build"), { recursive: true, force: true }));
    const box = make([], NEW.slice(1));
    await box.checkForUpdate();
    const s = await box.checkForUpdate();
    assert.equal(s.error, null, "an unreadable build record threw the whole check away");
    assert.equal(s.targetTag, NEW);
    // What is true: the server runs the failed release, and whether its build finished
    // cannot be told. The notice says the pages MAY still be the earlier release's.
    assert.deepEqual(s.failedUpdate?.halfInstalled, { pagesFrom: OLD, unsure: true }, "a half-built server with an unreadable record said nothing of its pages");
    assert.equal(heard.text("log", "warn").filter((l) => /^\[updater\] could not read the record of the last finished build/.test(l)).length, 1, JSON.stringify(heard.text("log", "warn")));
  });

  // The power goes while a Try again runs, before its script has written a result.
  // After the reboot there is no result of that run at all; what is on file is the
  // attempt, and an attempt with no result of its own is a failed or unfinished
  // update of its release: held from the schedule, offered with Try again.
  it("a power cut during a Try again leaves the release held and offered after the reboot", async (t: TestContext) => {
    const { u } = await failedOnce(t);
    outcome = "dies";
    await u.applyUpdate();
    for (const version of [OLD, NEW].map((v) => v.slice(1))) {
      await updateNoticesStore.reload(); // the reboot
      const s = await make([], version).checkForUpdate();
      assert.equal(s.failedUpdate?.tag, NEW, `after a reboot on ${version} the release that never finished was not named`);
      assert.equal(s.failedUpdate?.unfinished, true);
      assert.equal(retryHeld({ ...s, targetTag: NEW }), true, `after a reboot on ${version} the schedule could retry it`);
    }
  });

  // The other side of that rule: a run that did install and lost only its result (the
  // power went after the build, before the result was written) is running now, built
  // in full; it is never shown as failed.
  it("a run that installed but lost its result is not shown as failed", async (t: TestContext) => {
    await failedOnce(t);
    fs.rmSync(path.join(TMP, "update-result.json"), { force: true });
    const builtRev = path.join(ROOT, "build", ".built-rev");
    fs.mkdirSync(path.dirname(builtRev), { recursive: true });
    fs.writeFileSync(builtRev, `${"f".repeat(40)}\n`);
    t.after(() => fs.rmSync(path.join(ROOT, "build"), { recursive: true, force: true }));
    await updateNoticesStore.reload();
    const s = await make([], NEW.slice(1)).checkForUpdate();
    assert.equal(s.failedUpdate, undefined, "an installed release was shown as failed for want of its result");
  });

  // The fourth review's repros, kept: each broke the invariant that the schedule never
  // re-applies a release that failed here, or shows an installed one as failed.
  it("REVIEW-A a track switch that pins no tag keeps the failed release held", async (t: TestContext) => {
    recordConsole(t);
    let broken = false;
    const tags = () => { if (broken) throw new Error("fatal: offline"); return [NEW, OLD]; };
    const u = updaterFor(true, { head: () => head, onSpawn: script, tags });
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "first failure", 5000);
    assert.equal(retryHeld(await u.checkForUpdate()), true, "precondition");
    broken = true;
    await u.switchTrack("main").catch(() => {});
    await until(() => u.getStatus().phase === "idle", "second run", 5000);
    broken = false;
    const s = await u.checkForUpdate();
    assert.equal(s.targetTag, NEW);
    assert.equal(retryHeld(s), true, `REVIEW-A hold lost: failedUpdate=${JSON.stringify(s.failedUpdate)} lastResult.ok=${s.lastResult?.ok}`);
    assert.notEqual(s.autoApplyBlocked, undefined, "the schedule may apply the release that failed");
  });

  it("REVIEW-B2 a corrupt update record set aside keeps the schedule off the failed release", async (t: TestContext) => {
    const { heard } = await failedOnce(t);
    await new Promise((r) => setTimeout(r, 300));
    const file = path.join(TMP, "update-notices.json");
    assert.ok(fs.existsSync(file), "store file at " + file);
    assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).lastAttempt, "attempt on disk");
    fs.writeFileSync(file, "{not json");
    await updateNoticesStore.reload();
    const s = await make().checkForUpdate();
    const aside = fs.readdirSync(TMP).filter((f) => f.startsWith("update-notices.json.corrupt-"));
    assert.ok(aside.length > 0 || heard.text("error").some((l) => /update-notices\.json.*could not be parsed/.test(l)), "corrupt file was not read: " + JSON.stringify(fs.readdirSync(TMP)));
    assert.equal(s.lastResult?.ok, false);
    assert.notEqual(s.autoApplyBlocked, undefined, `REVIEW-B2 hold lost: targetTag=${s.targetTag} failedUpdate=${JSON.stringify(s.failedUpdate)}`);
  });

  it("REVIEW-C an installed run that lost its result is shown as installed when the first check is offline", async (t: TestContext) => {
    await failedOnce(t);
    fs.rmSync(path.join(TMP, "update-result.json"), { force: true });
    const builtRev = path.join(ROOT, "build", ".built-rev");
    fs.mkdirSync(path.dirname(builtRev), { recursive: true });
    fs.writeFileSync(builtRev, `${"f".repeat(40)}\n`);
    t.after(() => fs.rmSync(path.join(ROOT, "build"), { recursive: true, force: true }));
    await updateNoticesStore.reload();
    const s = await updaterFor(true, { head: () => head, version: NEW.slice(1), offline: true }).checkForUpdate();
    assert.equal(s.failedUpdate, undefined, `REVIEW-C installed shown as failed while offline: ${JSON.stringify(s.failedUpdate)}`);
  });

  // The scripts keep the last 4000 characters of a run's log; a tail cut there can begin
  // in the middle of a URL's userinfo. The status never serves that first partial line.
  it("serves a cut log tail without its first partial line", async (t: TestContext) => {
    const { u } = await failedOnce(t);
    // The last 4000 characters, the cut falling inside "https://u:FAKE_TOKEN_123@...".
    const severed = "TOKEN_123@example.com/o/r.git/': Could not resolve host\n";
    const last = "\n[update] git fetch failed (offline?)";
    const tail = severed + "[update] ".padEnd(4000 - severed.length - last.length, "x") + last;
    assert.equal(tail.length, 4000);
    fs.writeFileSync(path.join(TMP, "update-result.json"), JSON.stringify({ ok: false, finishedAt: new Date().toISOString(), log: tail }));
    const served = u.getStatus().lastResult?.log ?? "";
    assert.ok(!served.includes("TOKEN_123"), "a cut tail's first partial line, the end of a credential, was served");
    assert.match(served, /git fetch failed \(offline\?\)$/);
  });

  // vNEW fails and the server restarts on its code, the pages still vOLD's. A newer
  // vNEWER is then tried and fails too: the pages are still vOLD's, not the release
  // the process happened to run when vNEWER was tried.
  it("names the pages' release right when a different, newer release fails after a half-built restart", async (t: TestContext) => {
    const NEWER = "v1.10.0-beta.32";
    await failedOnce(t);
    fs.rmSync(path.join(ROOT, "build", ".built-rev"), { force: true });
    const releases = async () => parseReleases([{ tag_name: NEWER, name: NEWER, draft: false, published_at: "2026-08-14T00:00:00Z" }, ...RELEASES.map((r) => ({ tag_name: r.tag, name: r.tag, draft: false, published_at: "2026-08-13T00:00:00Z" }))]);
    const tags = () => [NEWER, NEW, OLD];
    const at = (version: string) => updaterFor(true, { head: () => head, tags, version, onSpawn: script, releases });
    await updateNoticesStore.reload(); // restart on vNEW's code
    const onNew = at(NEW.slice(1));
    assert.equal((await onNew.checkForUpdate()).targetTag, NEWER);
    await onNew.applyUpdate(); // vNEWER, which fails too
    await until(() => onNew.getStatus().phase === "idle", "the poller to read the failure", 5000);
    await updateNoticesStore.reload(); // restart on vNEWER's code
    const s = await at(NEWER.slice(1)).checkForUpdate();
    assert.equal(s.failedUpdate?.tag, NEWER);
    assert.deepEqual(s.failedUpdate?.halfInstalled, { pagesFrom: OLD }, "the pages were named as the release the process ran when the newer one was tried");
  });

  it("dismissing the notice hides it and keeps the schedule off the release", async (t: TestContext) => {
    const { u } = await failedOnce(t);
    const s = await u.dismissFailedUpdate();
    assert.equal(s.failedUpdate?.dismissed, true);
    assert.equal(retryHeld(s), true, "a dismiss let the schedule retry the release that failed");
    assert.deepEqual(s.autoApplyBlocked, { why: "failed", tag: NEW }, "a dismiss freed the schedule");
  });

  it("an update that succeeds clears the failure", async (t: TestContext) => {
    const { u } = await failedOnce(t);
    outcome = "ok";
    await u.applyUpdate();
    await until(() => u.getStatus().step === "restarting", "the poller to read the success", 5000);
    assert.equal(u.getStatus().failedUpdate, undefined);
  });

  // A packaged install records the release it tries as a checkout does, so its failure
  // is named and the schedule does not apply it again (updater-fail-closed.test.ts has a
  // row per packaged kind and state).
  it("names the release on a packaged install, and the schedule does not retry it", async (t: TestContext) => {
    recordConsole(t);
    declare("tarball");
    const u = updaterFor(false, { onSpawn: script });
    await u.checkForUpdate();
    await u.applyUpdate();
    await until(() => u.getStatus().phase === "idle", "the poller to read the failed result", 5000);
    assert.equal(u.getStatus().failedUpdate?.tag, NEW);
    assert.deepEqual(u.getStatus().autoApplyBlocked, { why: "failed", tag: NEW });
    assert.equal(u.getStatus().lastResult?.ok, false);
  });
});
