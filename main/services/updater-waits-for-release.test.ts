// The release workflow pushes a tag at once and publishes the GitHub release,
// with its notes and signed assets, about fifteen minutes later. A checkout that
// took the tag in that window showed an "Updated to" dialog with no grouped notes
// (it fell back to raw commit subjects) and pointed helpers at assets that did
// not exist yet.
//
// These drive the real checkForUpdate and the real apply pin (targetTagFor, via
// switchTrack's launch) over the two seams a test cannot have: git and the
// releases API. The merge-commit tests run REAL git in a temp repo.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";

import { Updater } from "./updater.js";
import { APP_ROOT } from "./app-root.js";
import { captureConsole } from "./fixtures/capture-console.js";
import { clearReleaseCache, fetchReleases, GitHubReadError, parseReleases, type FetchLike, type ReleaseInfo } from "./update/release-check.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// A real data directory is never resolved by a test: see app-paths.ts.
tempDataDir("updater-waits-");

const release = (tag: string, body = `## Fixed\n\n- **x** — notes for ${tag}`): ReleaseInfo =>
  parseReleases([{ tag_name: tag, name: tag, draft: false, published_at: "2026-10-28T00:00:00Z", body, assets: [] }])[0];

/** git as a checkout on `branch` answers it, with `tags` merged into upstream. */
function fakeGit(tags: string[], branch = "beta", current = "v1.26.0") {
  return async (args: string[]): Promise<string> => {
    const a = args.join(" ");
    if (a === "rev-parse --show-toplevel") return APP_ROOT;
    if (a === "rev-parse --abbrev-ref HEAD") return branch;
    if (a.startsWith("fetch")) return "";
    if (a === "rev-parse --short HEAD") return "abc1234";
    if (a === "show -s --format=%cI HEAD") return "2026-10-01T00:00:00Z";
    if (a.startsWith("tag --list")) return tags.join("\n");
    if (a.startsWith("describe")) return current;
    if (a.startsWith("rev-parse --short")) return "def5678";
    if (a.startsWith("show -s")) return "2026-10-28T00:00:00Z";
    if (a.startsWith("rev-list --count")) return "3";
    if (a.startsWith("log")) return "fix(slots): a change an operator would notice";
    return "";
  };
}

const updaterFor = (tags: string[], fetchReleases: () => Promise<ReleaseInfo[]>, branch = "beta") =>
  new Updater({ git: fakeGit(tags, branch), fetchReleases, version: () => "1.26.0" });

describe("a checkout waits for a tag's release to be published", () => {
  it("takes the newest tag when its release is published", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const s = await updaterFor(["v1.27.0", "v1.26.0"], async () => [release("v1.27.0"), release("v1.26.0")]).checkForUpdate();
    assert.equal(s.targetTag, "v1.27.0");
  });

  it("takes the previous published tag while the newest is unpublished, and says so once", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const u = updaterFor(["v1.28.0", "v1.27.0", "v1.26.0"], async () => [release("v1.27.0"), release("v1.26.0")]);
    const first = await u.checkForUpdate();
    await u.checkForUpdate();
    assert.equal(first.targetTag, "v1.27.0", "took a tag whose release does not exist");
    assert.equal(first.releasesBehind, 1, "the held tag counted as an update Update cannot bring");
    const held = lines.filter((l) => /v1\.28\.0 is tagged but its release is not published yet/.test(l));
    assert.equal(held.length, 1, `the hold must be logged once across two checks: ${JSON.stringify(lines)}`);
    assert.match(held[0], /^\[updater\]/);
  });

  it("offers nothing on a track the list names no release for", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    // main takes stable tags only; the API knows a beta and nothing stable.
    const s = await updaterFor(["v1.27.0", "v1.26.0"], async () => [release("v1.27.0-beta.1")], "main").checkForUpdate();
    assert.equal(s.releasesBehind, 0, "offered a stable tag the list does not name");
    const none = await updaterFor(["v1.27.0", "v1.26.0"], async () => []).checkForUpdate();
    assert.equal(none.releasesBehind, 0, "offered a tag from an empty list");
  });

  it("does not offer a tag HEAD was moved to by hand when the list does not name it", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    // A hand `git pull` (or a hand run with the override) left HEAD on v1.28.0, which
    // the list does not name; no update this server started went there.
    const u = new Updater({ git: fakeGit(["v1.28.0", "v1.27.0", "v1.26.0"], "beta", "v1.28.0"), fetchReleases: async () => [release("v1.27.0"), release("v1.26.0")], version: () => "1.26.0" });
    const s = await u.checkForUpdate();
    assert.equal(s.targetTag, "v1.27.0", "offered a tag only a hand pull reached");
  });

  it("offers no tag the list does not name, and never the branch tip in its place", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    // The published release is not among this checkout's tags.
    const s = await updaterFor(["v1.28.0"], async () => [release("v1.27.0")], "main").checkForUpdate();
    assert.equal(s.releasesBehind, 0, "offered v1.28.0, which the list does not name");
    assert.equal(s.tagBased, true, "fell back to following the branch tip");
  });

  it("does not hold an unpublished tag older than the newest published one", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    // v1.25.0 fell off the API's first page; v1.27.0 is published.
    const s = await updaterFor(["v1.27.0", "v1.25.0"], async () => [release("v1.27.0")]).checkForUpdate();
    assert.equal(s.targetTag, "v1.27.0");
    assert.ok(!lines.some((l) => /v1\.25\.0/.test(l)), "an old tag was reported as waiting");
  });

  it("takes the dialog notes from the published release it chose", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const s = await updaterFor(
      ["v1.28.0", "v1.27.0", "v1.26.0"],
      async () => [release("v1.27.0", "## New\n\n- **widgets** — notes for the published one"), release("v1.26.0")],
    ).checkForUpdate();
    const all = (s.changelogSections ?? []).flatMap((sec) => sec.lines).join(" ");
    assert.match(all, /notes for the published one/);
  });

  it("pins the apply to the same tag the check chose", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const u = updaterFor(["v1.28.0", "v1.27.0", "v1.26.0"], async () => [release("v1.27.0"), release("v1.26.0")]);
    const checked = await u.checkForUpdate();
    // targetTagFor is what switchTrack and the track switch pin to.
    const pin = await (u as unknown as { targetTagFor(b: string): Promise<string | null> }).targetTagFor("beta");
    assert.equal(pin, checked.targetTag);
    assert.equal(pin, "v1.27.0");
  });
});

// A track whose releases are not on the list's one page: a release/qsys checkout on
// v1.30.0-beta.3 while thirty newer betas fill the page. Its newer tag is looked up
// by tag, once per check, and the panel never reads "Up to date" while a newer tag
// is there that GitHub lists no release for.
describe("a newer tag the releases page cannot show", () => {
  const page = Array.from({ length: 30 }, (_, i) => release(`v1.32.0-beta.${i + 1}`));
  const probe = (byTag: (tag: string) => Promise<ReleaseInfo | null>, lookups: string[] = []) =>
    new Updater({
      git: fakeGit(["v1.30.0-beta.4", "v1.30.0-beta.3"], "release/qsys", "v1.30.0-beta.3"),
      fetchReleases: async () => page,
      fetchReleaseByTag: async (tag) => {
        lookups.push(tag);
        return byTag(tag);
      },
      version: () => "1.30.0-beta.3",
    });

  it("is offered once a lookup by its tag finds its release", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const lookups: string[] = [];
    const s = await probe(async (tag) => release(tag), lookups).checkForUpdate();
    assert.equal(s.targetTag, "v1.30.0-beta.4", "a published release off the page read as nothing to install");
    assert.equal(s.unpublishedTag, undefined);
    assert.deepEqual(lookups, ["v1.30.0-beta.4"], "one lookup, for the newest tag only");
  });

  it("with no release for it, is not offered and is named, said once on [updater]", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    const u = probe(async () => null);
    const s = await u.checkForUpdate();
    await u.checkForUpdate();
    assert.equal(s.releasesBehind, 0);
    assert.equal(s.unpublishedTag, "v1.30.0-beta.4", "a newer tag with no release read as up to date");
    assert.equal(lines.filter((l) => /v1\.30\.0-beta\.4 is tagged but its release is not published yet/.test(l)).length, 1, JSON.stringify(lines));
  });

  it("is no longer named once its release is published", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    let published = false;
    const u = probe(async (tag) => (published ? release(tag) : null));
    assert.equal((await u.checkForUpdate()).unpublishedTag, "v1.30.0-beta.4");
    published = true;
    const s = await u.checkForUpdate();
    assert.equal(s.targetTag, "v1.30.0-beta.4");
    assert.equal(s.unpublishedTag, undefined, "a tag offered for install is still named as having no release");
  });

  it("a checkout on its newest tag, which the list names, is up to date and looks nothing up", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const lookups: string[] = [];
    const u = new Updater({
      git: fakeGit(["v1.30.0-beta.3"], "release/qsys", "v1.30.0-beta.3"),
      fetchReleases: async () => [release("v1.30.0-beta.3")],
      fetchReleaseByTag: async (tag) => (lookups.push(tag), null),
      version: () => "1.30.0-beta.3",
    });
    const s = await u.checkForUpdate();
    assert.equal(s.releasesBehind, 0);
    assert.equal(s.unpublishedTag, undefined);
    assert.deepEqual(lookups, []);
  });
});

// Switch track is the operator's own choice of release, made at a shell or in Settings,
// and it goes ahead while GitHub cannot be read, pinning the newest tag on the chosen
// track as it always has: its signed manifest is still checked before anything moves.
// Pinned before the check stopped failing open, and unchanged by it.
describe("Switch track while GitHub's releases cannot be read", () => {
  it("pins the newest tag on the chosen track, as it always has", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const spawned: Record<string, string>[] = [];
    const u = new Updater({
      git: fakeGit(["v2.1.0", "v2.0.0", "v2.1.0-beta.3"], "beta"),
      fetchReleases: async () => {
        throw new Error("Release check failed: GitHub answered 503");
      },
      fetchTagCommit: async () => "",
      version: () => "2.1.0-beta.3",
      pinned: { git: async () => Buffer.alloc(0), readFile: async () => Buffer.alloc(0) },
      spawn: ((_c: string, _a: string[], o: { env: Record<string, string> }) => {
        spawned.push(o.env);
        return { unref() {}, on() {}, once() {} };
      }) as never,
    });
    await u.switchTrack("main");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].STAGE_UPDATE_TAG, "v2.1.0");
    assert.equal(spawned[0].STAGE_UPDATE_CHECKOUT, "1");
  });
});

// A tag exists before its release is published, and a release run that cannot sign
// publishes nothing, so a tag the releases list has not confirmed is never offered.
// While the list cannot be read nothing new is offered and the schedule applies
// nothing; what was confirmed before stays offered (in memory: a restart in the
// outage forgets it).
describe("a checkout while GitHub's releases cannot be read", () => {
  /** fetch as GitHub answers it, one way per name. */
  const answers: Record<string, FetchLike> = {
    timeout: async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    },
    "503": async () => ({ ok: false, status: 503, text: async () => "" }),
    "403 rate limit": async () => ({
      ok: false,
      status: 403,
      text: async () => '{"message":"API rate limit exceeded"}',
      headers: { get: (n: string) => (n === "x-ratelimit-remaining" ? "0" : n === "x-ratelimit-reset" ? "1893456000" : null) },
    }),
    "garbage body": async () => ({ ok: true, status: 200, text: async () => "<html>not json" }),
    // GitHub's secondary rate limit: a 403 with Retry-After and no used-up quota header.
    "403 secondary rate limit": async () => ({
      ok: false,
      status: 403,
      text: async () => '{"message":"You have exceeded a secondary rate limit."}',
      headers: { get: (n: string) => (n.toLowerCase() === "retry-after" ? "60" : null) },
    }),
  };
  const listing = (tags: string[]): FetchLike => async (url) => ({
    ok: true,
    status: url.endsWith("/latest") ? 404 : 200,
    text: async () => JSON.stringify(url.endsWith("/latest") ? {} : tags.map((tag) => ({ tag_name: tag, name: tag, draft: false, published_at: "2026-10-28T00:00:00Z", body: "" }))),
  });

  it("offers no tag it has not seen published: after a restart with GitHub unreadable, nothing is offered", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const s = await updaterFor(["v1.28.0", "v1.27.0", "v1.26.0"], async () => {
      throw new Error("Release check failed: GitHub answered 503");
    }).checkForUpdate();
    assert.equal(s.releasesBehind, 0, `offered ${s.targetTag}, which nothing confirmed was published`);
    assert.equal(s.targetTag, "v1.26.0", "the target is not the release it runs");
    assert.equal(s.tagBased, true, "an unreadable list made the checkout follow its branch tip");
    assert.equal(s.checkIncomplete?.lastCompleteAt, null);
  });

  for (const [name, fails] of Object.entries(answers)) {
    it(`${name}: offers nothing new, keeps what was confirmed, and offers again once GitHub answers`, async (t: TestContext) => {
      captureConsole(t, "log", "warn");
      clearReleaseCache();
      let doFetch: FetchLike = listing(["v1.27.0", "v1.26.0"]);
      const tags = ["v1.27.0", "v1.26.0"];
      // git that takes a few milliseconds after the read, as a real one does: a check
      // stamped twice (once at the read, once at the end) is then always told apart.
      const slowGit = fakeGit(tags);
      const git = async (args: string[]) => {
        if (args[0] === "describe") await new Promise((r) => setTimeout(r, 5));
        return slowGit(args);
      };
      const u = new Updater({ git, fetchReleases: () => fetchReleases(doFetch), version: () => "1.26.0" });
      const before = await u.checkForUpdate();
      assert.equal(before.targetTag, "v1.27.0");
      // A newer tag lands while GitHub cannot be read.
      tags.unshift("v1.28.0");
      doFetch = fails;
      const during = await u.checkForUpdate();
      assert.equal(during.targetTag, "v1.27.0", `${name}: offered a tag nothing confirmed, or dropped the one that was`);
      assert.equal(during.releasesBehind, 1);
      assert.ok(during.checkIncomplete, `${name}: the status does not say the releases cannot be read`);
      const cause = { timeout: { cause: "no-answer" }, "503": { cause: "error", status: 503 }, "403 rate limit": { cause: "rate-limit" }, "garbage body": { cause: "unreadable" }, "403 secondary rate limit": { cause: "rate-limit" } }[name];
      const { since: _since, lastCompleteAt: _last, ...why } = during.checkIncomplete ?? {};
      assert.deepEqual(why, cause, `${name}: read as the wrong cause`);
      assert.equal(during.checkIncomplete?.lastCompleteAt, before.lastCheckedAt, "one check stamped its read and its end at two times");
      clearReleaseCache();
      doFetch = listing(["v1.28.0", "v1.27.0", "v1.26.0"]);
      const after = await u.checkForUpdate();
      assert.equal(after.targetTag, "v1.28.0");
      assert.equal(after.checkIncomplete, undefined);
    });
  }

  it("says so once when GitHub stops answering and once when it answers again, however many checks", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    let up = true;
    const u = updaterFor(["v1.27.0", "v1.26.0"], async () => {
      if (!up) throw new Error("Release check failed: GitHub answered 503");
      return [release("v1.27.0"), release("v1.26.0")];
    });
    for (const state of [true, false, false, false, false, true, true, true, false, false]) {
      up = state;
      await u.checkForUpdate();
    }
    const said = lines.filter((l) => /^\[updater\] (cannot check for updates|updates can be checked again)/.test(l));
    assert.deepEqual(
      said.map((l) => l.replace(/ — .*/, "")),
      [
        "[updater] cannot check for updates: GitHub's releases could not be read; nothing new is offered until they can",
        "[updater] updates can be checked again; checking for updates as usual",
        "[updater] cannot check for updates: GitHub's releases could not be read; nothing new is offered until they can",
      ],
    );
  });
});

// A check can fail before it reaches GitHub: the fetch of the tags. Any check that
// fails counts as "cannot be checked" for the schedule, so a scheduled hour inside a
// network blip never installs from the last check's numbers.
describe("a check whose fetch of the tags fails", () => {
  it("keeps the confirmed update offered, says the tags could not be fetched, and clears once they can", async (t: TestContext) => {
    const lines = captureConsole(t, "log", "warn");
    let offline = false;
    const base = fakeGit(["v1.27.0", "v1.26.0"]);
    const git = async (args: string[]) => {
      if (offline && args[0] === "fetch") throw new Error("fatal: unable to access 'https://someone:FAKE_TOKEN_123@example.com/x.git/': Could not resolve host");
      return base(args);
    };
    const u = new Updater({ git, fetchReleases: async () => [release("v1.27.0"), release("v1.26.0")], version: () => "1.26.0" });
    const good = await u.checkForUpdate();
    offline = true;
    const during = await u.checkForUpdate();
    await u.checkForUpdate();
    assert.equal(during.targetTag, "v1.27.0", "the confirmed update was taken back");
    assert.deepEqual(
      { cause: during.checkIncomplete?.cause, lastCompleteAt: (during.checkIncomplete as { lastCompleteAt?: string } | undefined)?.lastCompleteAt },
      { cause: "fetch", lastCompleteAt: good.lastCheckedAt },
      "a failed fetch did not count as a check that could not be made",
    );
    assert.ok(!JSON.stringify(during).includes("FAKE_TOKEN_123"), "a credential in the remote's URL reached the status");
    offline = false;
    const after = await u.checkForUpdate();
    assert.equal(after.checkIncomplete, undefined);
    assert.ok(!lines.some((l) => l.includes("FAKE_TOKEN_123")), "a credential in the remote's URL reached the log");
    assert.deepEqual(lines.filter((l) => /the update check failed/.test(l)), [], "each failed check said so again beside the once-per-change line");
    const said = lines.filter((l) => /^\[updater\] (cannot check for updates|updates can be checked again)/.test(l)).map((l) => l.replace(/ — .*/, ""));
    assert.deepEqual(said, [
      "[updater] cannot check for updates: the release tags could not be fetched; nothing new is offered until they can",
      "[updater] updates can be checked again; checking for updates as usual",
    ]);
  });
});

// The by-tag lookup can fail while the list reads. Nothing it would confirm is
// offered, nothing is named as having no release, and the check counts as one that
// could not be made, with the lookup's cause; said once, however many checks.
describe("a by-tag lookup that fails", () => {
  const page = Array.from({ length: 30 }, (_, i) => release(`v1.32.0-beta.${i + 1}`));
  const fails: Record<string, { throw: () => never; cause: Record<string, unknown> }> = {
    throws: { throw: () => { throw new TypeError("fetch failed"); }, cause: { cause: "no-answer" } },
    timeout: { throw: () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); }, cause: { cause: "no-answer" } },
    "503": { throw: () => { throw new GitHubReadError("Release read failed: GitHub answered 503", "error", 503); }, cause: { cause: "error", status: 503 } },
    "403": { throw: () => { throw new GitHubReadError("Release read failed: rate limited", "rate-limit"); }, cause: { cause: "rate-limit" } },
  };
  for (const [name, f] of Object.entries(fails)) {
    it(`${name}: offers nothing new and names nothing, and says the check could not be made`, async (t: TestContext) => {
      const lines = captureConsole(t, "log", "warn");
      const u = new Updater({
        git: fakeGit(["v1.30.0-beta.4", "v1.30.0-beta.3"], "release/qsys", "v1.30.0-beta.3"),
        fetchReleases: async () => page,
        fetchReleaseByTag: async () => f.throw(),
        version: () => "1.30.0-beta.3",
      });
      let s = await u.checkForUpdate();
      for (let i = 0; i < 2; i++) s = await u.checkForUpdate();
      assert.equal(s.targetTag, "v1.30.0-beta.3", `${name}: offered a release GitHub never confirmed`);
      assert.equal(s.unpublishedTag, undefined, `${name}: named a release as having none when its lookup failed`);
      const { since: _s, lastCompleteAt: _l, lastCompleteAt: _r, ...why } = (s.checkIncomplete ?? {}) as Record<string, unknown>;
      assert.deepEqual(why, f.cause, `${name}: the check did not say why it could not be made`);
      assert.equal(lines.filter((l) => /^\[updater\] (cannot check|.*can be (read|checked) again)/.test(l)).length, 1, `${name}: the state flapped: ${JSON.stringify(lines)}`);
    });
  }
});

// The operator's Check can land while the hourly check runs. The check the schedule
// reads must never come back complete when its own lookup failed.
describe("two checks at once", () => {
  it("are one check: both see its result, an incomplete one included", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const page = Array.from({ length: 30 }, (_, i) => release(`v1.32.0-beta.${i + 1}`));
    let lookups = 0;
    const u = new Updater({
      git: fakeGit(["v1.30.0-beta.4", "v1.30.0-beta.3"], "release/qsys", "v1.30.0-beta.3"),
      fetchReleases: async () => page,
      fetchReleaseByTag: async () => {
        const mine = ++lookups;
        await new Promise((r) => setTimeout(r, mine === 1 ? 50 : 150));
        throw new TypeError("fetch failed");
      },
      version: () => "1.30.0-beta.3",
    });
    const first = u.checkForUpdate();
    await new Promise((r) => setTimeout(r, 10));
    const second = u.checkForUpdate();
    const [a, b] = await Promise.all([first, second]);
    assert.notEqual(a.checkIncomplete, undefined, "the first check's lookup failed, yet it came back complete");
    assert.deepEqual(b.checkIncomplete, a.checkIncomplete);
    assert.equal(lookups, 1, "the second check ran its own reads beside the first");
  });
});

describe("merge commits never reach the commit-subject list", () => {
  function realRepo(): { dir: string; git: (args: string[]) => Promise<string> } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-merge-"));
    const run = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" })
        .toString()
        .trim();
    run("init", "-q", "-b", "beta");
    run("commit", "-q", "--allow-empty", "-m", "fix(base): the installed state");
    run("tag", "v1.26.0");
    run("checkout", "-q", "-b", "side");
    run("commit", "-q", "--allow-empty", "-m", "fix(side): a real change on a branch");
    run("checkout", "-q", "beta");
    run("commit", "-q", "--allow-empty", "-m", "feat(beta): a real change on beta");
    run("merge", "-q", "--no-ff", "side", "-m", "Merge origin/beta into refactor/shared-inspector-rows");
    // A merge whose subject the changelog's own pattern cannot recognise: only
    // `git log --no-merges` keeps it out.
    run("checkout", "-q", "-b", "side2");
    run("commit", "-q", "--allow-empty", "-m", "fix(side2): another real change");
    run("checkout", "-q", "beta");
    run("merge", "-q", "--no-ff", "side2", "-m", "Bring the second branch across");
    run("tag", "v1.27.0");
    run("update-ref", "refs/remotes/origin/beta", "HEAD");
    run("reset", "-q", "--hard", "v1.26.0");
    return {
      dir,
      git: async (args) => {
        if (args.join(" ") === "rev-parse --show-toplevel") return APP_ROOT;
        if (args[0] === "fetch") return "";
        return run(...args);
      },
    };
  }

  it("a `Merge origin/beta into x` commit is not in the changelog", async (t: TestContext) => {
    captureConsole(t, "log", "warn");
    const { dir, git } = realRepo();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const s = await new Updater({ git, fetchReleases: async () => [release("v1.27.0"), release("v1.26.0")], version: () => "1.26.0" }).checkForUpdate();
    assert.equal(s.targetTag, "v1.27.0");
    const text = (s.changelog ?? []).join("\n");
    assert.match(text, /a real change on beta/, "the fixture lost the real commits");
    assert.match(text, /a real change on a branch/);
    assert.match(text, /another real change/);
    assert.ok(!/Merge|Bring the second/i.test(text), `a merge commit reached the list: ${text}`);
  });
});
