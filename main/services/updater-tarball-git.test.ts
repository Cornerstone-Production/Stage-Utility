// A tarball install whose `git` is broken. install.sh unpacks the release into a folder
// with no `.git`, declares STAGE_UTILITY_INSTALL_KIND=tarball and records the track in
// the data folder's update-track; nothing about it needs git. On a Mac without the
// Command Line Tools, /usr/bin/git is Apple's stub, which fails with its own text: that
// must not stop the install checking or updating. The same layout with a `.git` in it is
// a checkout git cannot answer for, which stays an error (updater-fail-closed.test.ts).
//
// Real git calls (no git seam): a stub `git` first on PATH. POSIX shell stubs, so not on
// Windows.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";

const TMP = tempDataDir("stage-tarball-git-", { home: true });
const ROOT = path.join(TMP, "app");
// What the release tarball unpacks to, as far as the updater looks: no `.git`.
fs.mkdirSync(path.join(ROOT, "build"), { recursive: true });
fs.mkdirSync(path.join(ROOT, "scripts"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "package.json"), JSON.stringify({ name: "stage-utility", version: "1.10.0-beta.30" }));
fs.writeFileSync(path.join(ROOT, "server.ts"), "");
fs.writeFileSync(path.join(ROOT, "build", "index.html"), "");
fs.writeFileSync(path.join(TMP, "update-track"), "beta");
process.env.STAGE_UTILITY_ROOT = ROOT;
process.env.STAGE_UTILITY_INSTALL_KIND = "tarball";

const { APP_ROOT } = await import("./app-root.js");
assert.equal(APP_ROOT, ROOT);
const { Updater } = await import("./updater.js");
const { parseReleases } = await import("./update/release-check.js");
const { autoApplyDecision } = await import("./auto-apply-gate.js");
const { platformAsset } = await import("./update/package-availability.js");
const { updateNoticesStore } = await import("./update-notices-store.js");

const NEW = "v1.10.0-beta.31";
const asset = (tag: string) => {
  const a = platformAsset(tag.replace(/^v/, ""), process.platform, process.arch);
  return a ? [{ name: a }] : [];
};
const RELEASES = parseReleases([
  { tag_name: NEW, name: NEW, draft: false, published_at: "2026-08-13T00:00:00Z", body: "## Fixed\n\n- **x** — a fix", assets: asset(NEW) },
  { tag_name: "v1.10.0-beta.30", name: "v1.10.0-beta.30", draft: false, published_at: "2026-08-12T00:00:00Z", body: "## Fixed\n\n- **y** — a fix", assets: asset("v1.10.0-beta.30") },
]);

const BIN = path.join(TMP, "bin");
fs.mkdirSync(BIN, { recursive: true });
const STUBS = {
  // Apple's /usr/bin/git with no Command Line Tools installed.
  xcrun: '#!/bin/sh\necho "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun" >&2\nexit 1\n',
  // A git that never answers: the updater's own timeout is all that bounds it.
  hang: "#!/bin/sh\nexec sleep 600\n",
};

function useGit(stub: keyof typeof STUBS): void {
  fs.writeFileSync(path.join(BIN, "git"), STUBS[stub], { mode: 0o755 });
}

function boot(spawned: string[]) {
  return new Updater({
    fetchReleases: async () => RELEASES,
    version: () => "1.10.0-beta.30",
    spawn: ((command: string) => {
      spawned.push(command);
      return { unref() {}, on() {}, once() {}, pid: 1 };
    }) as never,
  });
}

const POSIX = process.platform !== "win32";
let savedPath: string | undefined;
beforeEach(() => {
  savedPath = process.env.PATH;
  process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH ?? ""}`;
});
afterEach(async () => {
  process.env.PATH = savedPath;
  fs.rmSync(path.join(ROOT, ".git"), { recursive: true, force: true });
  // Each case is a fresh install: the record of the attempt the last one's Update now made
  // (its stub spawn never reports, so it reads as unfinished) is not this one's.
  await updateNoticesStore.update((c) => c);
  for (const f of ["update-result.json", "update-result.json.prev", "update-progress.json", "update-script.json", "update-notices.json"]) fs.rmSync(path.join(TMP, f), { force: true });
  await updateNoticesStore.reload();
});

describe("a tarball install whose git is broken", { skip: !POSIX && "the git stubs are POSIX shell scripts" }, () => {
  for (const stub of ["xcrun", "hang"] as const) {
    it(`checks, offers the release, updates and is not held, with git ${stub === "xcrun" ? "the xcrun stub" : "hanging"}`, { timeout: 20_000 }, async (t: TestContext) => {
      captureConsole(t, "log", "warn", "error");
      useGit(stub);
      const spawned: string[] = [];
      const u = boot(spawned);
      const s = await u.checkForUpdate();
      assert.equal(s.checkIncomplete, undefined, `the check was not completed: ${JSON.stringify(s.checkIncomplete)} ${s.error}`);
      assert.equal(s.error, null);
      assert.equal(s.targetTag, NEW, "no update offered");
      assert.equal(s.autoApplyBlocked, undefined, `the schedule is held: ${JSON.stringify(s.autoApplyBlocked)}`);
      const decision = autoApplyDecision({ cfg: { mode: "auto-full", dayOfWeek: null, hour: 3 }, behind: s.behind, updating: false, serviceLive: false, windowUntil: null, owed: true, blocked: s.autoApplyBlocked ?? null, now: { weekday: 0, hour: 3 } });
      assert.equal(decision.apply, true, JSON.stringify(decision));
      await u.applyUpdate();
      assert.equal(spawned.length, 1, "Update now did not start a run");
    });
  }

  // Unpacked inside someone's own repository, or on a machine with no git at all: the
  // install folder has no `.git`, so git is never asked and neither can matter.
  for (const where of ["inside a parent git repository", "with no git on PATH"] as const) {
    it(`checks, offers the release, updates and is not held, ${where}`, { timeout: 20_000 }, async (t: TestContext) => {
      captureConsole(t, "log", "warn", "error");
      const calls = path.join(TMP, "git-calls");
      fs.writeFileSync(path.join(BIN, "git"), `#!/bin/sh\necho "$@" >> "${calls}"\nexit 128\n`, { mode: 0o755 });
      if (where === "inside a parent git repository") {
        fs.mkdirSync(path.join(TMP, ".git"), { recursive: true });
        t.after(() => fs.rmSync(path.join(TMP, ".git"), { recursive: true, force: true }));
      } else {
        const empty = path.join(TMP, "empty-path");
        fs.mkdirSync(empty, { recursive: true });
        process.env.PATH = empty;
      }
      const spawned: string[] = [];
      const u = boot(spawned);
      const s = await u.checkForUpdate();
      assert.equal(s.checkIncomplete, undefined, `the check was not completed: ${JSON.stringify(s.checkIncomplete)} ${s.error}`);
      assert.equal(s.targetTag, NEW, "no update offered");
      assert.equal(s.autoApplyBlocked, undefined, `the schedule is held: ${JSON.stringify(s.autoApplyBlocked)}`);
      await u.applyUpdate();
      assert.equal(spawned.length, 1, "Update now did not start a run");
      assert.ok(!fs.existsSync(calls), `git was asked: ${fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : ""}`);
    });
  }

  it("with a .git in the same layout and git failing, the check is not completed and Update now says why", async (t: TestContext) => {
    captureConsole(t, "log", "warn", "error");
    useGit("xcrun");
    fs.mkdirSync(path.join(ROOT, ".git"));
    const spawned: string[] = [];
    const u = boot(spawned);
    const s = await u.checkForUpdate();
    assert.equal(s.checkIncomplete?.cause, "check");
    assert.deepEqual(s.autoApplyBlocked, { why: "check" });
    await assert.rejects(() => u.applyUpdate(), /Could not tell whether this install is a git checkout \(git rev-parse --show-toplevel\): .*xcrun: error: invalid active developer path/s);
    assert.equal(spawned.length, 0);
  });
});
