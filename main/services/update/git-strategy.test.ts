import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { parseReleases } from "./release-check.js";

// The check logs to update.log in the data dir: a scratch one.
tempDataDir("stage-git-strategy-");
const { CheckoutCheck, GitStrategy } = await import("./git-strategy.js");
import type { ApplyOptions } from "./strategy.js";

const all = () => true;
const base: ApplyOptions = { track: "beta", checkout: false, deferRestart: false, version: null, stepDown: null, env: {} };

describe("GitStrategy", () => {
  it("refuses when the update script is missing", () => {
    const s = new GitStrategy("/srv/app", "linux", (p) => !p.endsWith("update.sh"));
    const r = s.canApply();
    assert.equal(r.ok, false);
    assert.match((r as { ok: false; reason: string }).reason, /update\.sh/);
  });

  it("refuses when there is no checkout", () => {
    const s = new GitStrategy("/srv/app", "linux", (p) => !p.endsWith(".git"));
    assert.equal(s.canApply().ok, false);
  });

  it("applies when both the script and the checkout are present", () => {
    assert.equal(new GitStrategy("/srv/app", "linux", all).canApply().ok, true);
  });

  it("plans a bash spawn of the repo's update script", () => {
    const p = new GitStrategy("/srv/app", "linux", all).plan(base);
    assert.equal(p.command, "bash");
    assert.deepEqual(p.args, ["/srv/app/scripts/update.sh"]);
  });

  it("passes the checkout flag through only when switching tracks", () => {
    const s = new GitStrategy("/srv/app", "linux", all);
    assert.equal(s.plan({ ...base, checkout: true }).env.STAGE_UPDATE_CHECKOUT, "1");
    assert.equal(s.plan(base).env.STAGE_UPDATE_CHECKOUT, "");
  });

  it("carries the track, and a pinned version only when one is given", () => {
    const s = new GitStrategy("/srv/app", "linux", all);
    assert.equal(s.plan(base).env.STAGE_UPDATE_BRANCH, "beta");
    assert.equal(s.plan(base).env.STAGE_UPDATE_TAG, undefined);
    assert.equal(s.plan({ ...base, version: "v1.9.6" }).env.STAGE_UPDATE_TAG, "v1.9.6");
  });

  it("passes a track switch's step-down target on, and never on any other run or one it inherited", () => {
    const s = new GitStrategy("/srv/app", "linux", all);
    const inherited = { STAGE_UPDATE_STEP_DOWN: "v1.0.0", STAGE_UPDATE_ALLOW_UNSIGNED: "1" };
    assert.equal(s.plan({ ...base, checkout: true, stepDown: "v1.9.6", env: inherited }).env.STAGE_UPDATE_STEP_DOWN, "v1.9.6");
    assert.equal(s.plan({ ...base, checkout: false, stepDown: "v1.9.6", env: inherited }).env.STAGE_UPDATE_STEP_DOWN, "", "only a track switch steps down");
    assert.equal(s.plan({ ...base, checkout: true, env: inherited }).env.STAGE_UPDATE_STEP_DOWN, "", "a switch with no target carries none");
    assert.equal(s.plan({ ...base, env: inherited }).env.STAGE_UPDATE_STEP_DOWN, "");
    for (const o of [{ ...base, env: inherited }, { ...base, checkout: true, stepDown: "v1.9.6", env: inherited }]) {
      assert.equal(s.plan(o).env.STAGE_UPDATE_ALLOW_UNSIGNED, "", "the hand-set override never rides a run the server starts");
    }
  });

  it("runs update.ps1 through PowerShell on Windows, not bash", () => {
    // Regression guard: a bash spawn of a .ps1 file fails instantly and, because
    // the child is detached with stdio ignored, silently.
    const p = new GitStrategy("C:\\app", "win32", all).plan(base);
    assert.equal(p.command, "powershell.exe");
    assert.ok(p.args.some((a) => a.endsWith("update.ps1")), "must point at the PowerShell script");
    assert.ok(!p.args.some((a) => a.endsWith("update.sh")), "must not point at the bash script");
  });
});

describe("CheckoutCheck, after an update that failed once it had moved the checkout", () => {
  // update.sh moves HEAD to the release before it installs and builds, so a build
  // that fails leaves HEAD on v2.0.0 under a server still running v1.9.0.
  const check = (running: string) =>
    new CheckoutCheck({
      running: () => running,
      attempted: () => null,
      fetchReleaseByTag: async () => null,
      git: async (args) => {
        const a = args.join(" ");
        if (a === "rev-parse --abbrev-ref HEAD") return "main";
        if (a.startsWith("fetch")) return "";
        if (a.startsWith("tag --list")) return "v1.9.0\nv2.0.0";
        if (a.startsWith("describe")) return "v2.0.0";
        if (a === "rev-parse --short HEAD") return "new2000";
        if (a === "rev-parse --short v1.9.0") return "old1900";
        if (a.startsWith("rev-parse --short")) return "new2000";
        if (a.startsWith("show -s")) return "2026-12-01T00:00:00Z";
        if (a === "rev-list --count HEAD..v2.0.0") return "0";
        if (a === "rev-list --count v1.9.0..v2.0.0") return "4";
        if (a.startsWith("rev-list --count")) return "0";
        if (a === "log --no-merges --format=%s v1.9.0..v2.0.0") return "fix(slots): a change an operator would notice";
        if (a.startsWith("log")) return "";
        throw new Error(`unexpected git call: git ${a}`);
      },
      fetchReleases: async () =>
        parseReleases(["v2.0.0", "v1.9.0"].map((tag) => ({ tag_name: tag, name: tag, draft: false, published_at: "2026-12-01T00:00:00Z", body: "" }))),
    });

  it("reports the version the server is running, and the release it failed to install as still to come", async () => {
    const s = await check("1.9.0").check();
    assert.equal(s.currentTag, "v1.9.0", "the moved HEAD was reported as the running version");
    assert.equal(s.currentSha, "old1900", "the moved HEAD's commit was reported as the running one");
    assert.equal(s.releasesBehind, 1, "the release that failed to install read as installed, so nothing was offered");
    assert.equal(s.behind, 4);
    assert.deepEqual(s.changelog, ["slots — a change an operator would notice"], "what the release brings was counted from the moved HEAD");
    assert.equal(s.aheadOfRelease, false);
  });

  it("reads HEAD as before when HEAD is what the server runs", async () => {
    const s = await check("2.0.0").check();
    assert.equal(s.currentTag, "v2.0.0");
    assert.equal(s.currentSha, "new2000");
    assert.equal(s.releasesBehind, 0);
  });
});

describe("CheckoutCheck, on a checkout past the newest release", () => {
  /** A checkout on main, `past` commits on top of v2.0.0, the newest release; `describe` is the newest tag at or behind HEAD. */
  const check = (past: number, describe = "v2.0.0") =>
    new CheckoutCheck({
      running: () => describe.slice(1),
      attempted: () => null,
      fetchReleaseByTag: async () => null,
      git: async (args) => {
        const a = args.join(" ");
        if (a === "rev-parse --abbrev-ref HEAD") return "main";
        if (a.startsWith("fetch")) return "";
        if (a.startsWith("tag --list")) return "v1.9.0\nv2.0.0";
        if (a.startsWith("describe")) return describe;
        if (a.startsWith("rev-parse --short")) return "abc1234";
        if (a.startsWith("show -s")) return "2026-12-01T00:00:00Z";
        if (a === "rev-list --count HEAD..v2.0.0") return "0";
        if (a === "rev-list --count v2.0.0..HEAD") return String(past);
        if (a.startsWith("log")) return "";
        throw new Error(`unexpected git call: git ${a}`);
      },
      fetchReleases: async () =>
        parseReleases(["v2.0.0", "v1.9.0"].map((tag) => ({ tag_name: tag, name: tag, draft: false, published_at: "2026-12-01T00:00:00Z", body: "" }))),
    });

  it("reports it newer than the latest release, not behind, and says so on [updater] once per release", async (t: TestContext) => {
    const said = recordConsole(t);
    const c = check(3);
    const first = await c.check();
    assert.equal(first.aheadOfRelease, true);
    assert.equal(first.behind, 0);
    assert.equal(first.targetTag, "v2.0.0");
    await c.check();
    assert.deepEqual(
      said.text("log").filter((l) => l.includes("newer than")),
      ["[updater] this install is newer than v2.0.0, the latest release on main; it will update at the next one"],
    );
  });

  it("is not ahead on the release itself, or past an older one (a rollback's shape)", async () => {
    assert.equal((await check(0).check()).aheadOfRelease, false);
    assert.equal((await check(3, "v1.9.0").check()).aheadOfRelease, false);
  });
});
