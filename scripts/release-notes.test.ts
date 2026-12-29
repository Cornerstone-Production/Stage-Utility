import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import COMMIT_TYPE_FILE from "../main/services/commit-types.json" with { type: "json" };
import { summarizeChangelog } from "../main/services/changelog.js";
import { NOTES_CAP } from "../main/services/update/release-check.js";
import { parseReleaseSections } from "../main/services/update/release-notes.js";

// A release that needs a manual step needs a sentence no commit range can
// produce. Written into docs/release-notes/<version>.md next to the change that
// made it necessary — because a note remembered at release time is a note
// eventually forgotten, and the release it is forgotten on is the one where an
// operator's box silently stops updating.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "release-notes.ts");

/** The notices and overrides this repository actually ships. Read, never written. */
const SHIPPED_NOTES_DIR = path.join(HERE, "..", "docs", "release-notes");
const SHIPPED_OVERRIDE_DIR = path.join(SHIPPED_NOTES_DIR, "overrides");

/**
 * Where the fixtures go instead — one throwaway tree per test PROCESS.
 *
 * These tests need a notice file and an override file on disk, and they used to
 * write them into SHIPPED_NOTES_DIR because that is the only place the generator
 * looked. Two copies of the suite running at once then shared one `9.9.7.json`:
 * each clobbered the other's contents and deleted it out from under the other's
 * run, and the exact-list scan over the shipped overrides found a neighbour's
 * temp file and went red. Sixteen concurrent copies failed sixteen times.
 *
 * `STAGE_UTILITY_RELEASE_NOTES_DIR` (see release-notes.ts) points the generator
 * here, so nothing outside this process can see a fixture or be surprised by one.
 */
const FIXTURE_NOTES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-docs-"));
const FIXTURE_OVERRIDE_DIR = path.join(FIXTURE_NOTES_DIR, "overrides");
after(() => fs.rmSync(FIXTURE_NOTES_DIR, { recursive: true, force: true }));

/** The generator's environment, pointed at this process's fixture tree. */
const notesEnv = { ...process.env, STAGE_UTILITY_RELEASE_NOTES_DIR: FIXTURE_NOTES_DIR };

function notesFor(version: string, from: string, cwd?: string): string {
  return execFileSync("node", [SCRIPT, version, from], { encoding: "utf8", cwd, env: notesEnv });
}

/** The same, but survivable: an override problem is meant to exit non-zero. */
function runNotes(version: string, from: string, cwd?: string) {
  const r = spawnSync("node", [SCRIPT, version, from], { encoding: "utf8", cwd, env: notesEnv });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Put an override file in place for one run, then take it away again. */
function withOverride<T>(at: string, body: unknown, run: () => T): T {
  fs.mkdirSync(FIXTURE_OVERRIDE_DIR, { recursive: true });
  fs.writeFileSync(at, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  try {
    return run();
  } finally {
    fs.rmSync(at, { force: true });
  }
}

/** Just one section's text, so a line under another heading cannot satisfy a match. */
function sectionText(out: string, title: string): string {
  const from = out.indexOf(`## ${title}`);
  if (from === -1) return "";
  const rest = out.slice(from + 1);
  const next = rest.indexOf("\n## ");
  return next === -1 ? rest : rest.slice(0, next);
}

/**
 * A throwaway repository with a history we choose.
 *
 * The alternative — asserting against this repo's own tags — pins the test to
 * whatever happens to be in the log, so it would drift with every release and
 * say nothing precise about the rule. Here the history IS the fixture: two
 * scopes, one that existed before the anchor and one introduced after it.
 *
 * `git` and `commit` come back so a test can carry the history on past v1.1.0.
 */
function buildRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  const sha: Record<string, string> = {};
  const commit = (key: string, subject: string, body?: string) => {
    fs.appendFileSync(path.join(dir, "f"), `${subject}\n`);
    git("add", "-A");
    if (body) git("commit", "-m", subject, "-m", body);
    else git("commit", "-m", subject);
    sha[key] = git("rev-parse", "HEAD").trim();
  };

  git("init", "-q", "-b", "main");

  // BEFORE the anchor: `patch` is an established surface with a released fix.
  commit("patchFeat", "feat(patch): the patch sheet");
  commit("oldFix", "fix(patch): a column that would not save");
  git("tag", "v1.0.0");

  // AFTER: a brand-new `signage` feature and the fixes that built it, plus one
  // more fix to the OLD surface, which a reader has had all along.
  commit("signageFeat", "feat(signage): playlists and a scheduler");
  commit("lostEdit", "fix(signage): a lost edit and a clipped number");
  commit("firstGraphic", "fix(signage): stop sending every wall back to its first graphic");
  commit("rackColour", "fix(patch): the rack colour bled onto the row stripes");
  // The case the scope heuristic is blind to: `patch` is an OLD scope, so a fix
  // under it reads as a fix to something the reader has had all along. This one
  // is not — it repairs a feature added in this very range, and only the author
  // knows that, so the author says so.
  commit("diagramFeat", "feat(patch): a printable diagram");
  commit("legendTwice", "fix(patch): the diagram printed its legend twice", "Beta-only: true");
  // `perf` is its own section. Two, so both halves are covered: one an operator
  // reads, and one held back for never having been in a released version.
  commit("streamPerf", "perf(patch): one stream instead of a six-request poll");
  commit("askOncePerf", "perf(signage): ask once per pair, not every hour", "Beta-only: true");
  // `polish` reads the same way: an operator-visible refinement under an old scope,
  // and one the author marked Beta-only because it refines the diagram above.
  commit("rackSpacing", "polish(patch): more room between rack rows");
  commit("legendSpacing", "polish(patch): the diagram legend sits closer to its title", "Beta-only: true");
  // And a breaking change, so every heading the generator can emit is emitted.
  commit("slugBang", "feat(patch)!: a display without a slug now redirects");
  git("tag", "v1.1.0");
  git("tag", "v1.1.0-beta.1");
  // Second names for the same two releases, so the override tests name a version
  // this repository will never publish — an override file is keyed by version, and
  // 1.1.0.json reading as a fixture only works while 1.1.0 is nobody's release.
  git("tag", "v9.9.7");
  git("tag", "v9.9.7-beta.1");
  // A branch sitting on a fix that IS in range. Without a SHA check an override
  // could name this and apply to whatever the branch points at later.
  git("branch", "movable", sha.rackColour);

  return { dir, sha, git, commit };
}

describe("a scope that names a renamed feature", () => {
  it("is shown under the feature's current name", () => {
    // Commits on beta are never rewritten, so `feat(scriptview): ...` stays in the
    // log for good. The generated notes are where ServiceCue has to say ServiceCue.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-rename-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
      git("init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "f"), "1");
      git("add", "-A");
      git("commit", "-q", "-m", "feat(patch): the patch sheet");
      git("tag", "v1.0.0");
      fs.appendFileSync(path.join(dir, "f"), "2");
      git("add", "-A");
      git("commit", "-q", "-m", "feat(scriptview): text size on the page");
      git("tag", "v1.1.0");
      const out = notesFor("1.1.0", "v1.0.0", dir);
      assert.match(out, /- \*\*ServiceCue\*\* — text size on the page/);
      assert.doesNotMatch(out, /\*\*scriptview\*\*/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a scope that is a prototype member", () => {
  it("is shown as written in the published notes, not as the member's source", () => {
    // `constructor` is a scope anyone can type. A bare lookup on a plain object
    // answered with Object itself and the notes printed "function Object() { [native code] }".
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-proto-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
      git("init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "f"), "1");
      git("add", "-A");
      git("commit", "-q", "-m", "feat(patch): the patch sheet");
      git("tag", "v1.0.0");
      for (const scope of ["constructor", "toString", "__proto__"]) {
        fs.appendFileSync(path.join(dir, "f"), "2");
        git("add", "-A");
        git("commit", "-q", "-m", `feat(${scope}): a thing for ${scope}`);
      }
      git("tag", "v1.1.0");
      const out = notesFor("1.1.0", "v1.0.0", dir);
      assert.doesNotMatch(out, /native code/);
      for (const scope of ["constructor", "toString", "__proto__"]) {
        assert.match(out, new RegExp(`- \\*\\*${scope}\\*\\* — a thing for ${scope}`), `${scope} was not shown as written:\n${out}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release notes", () => {
  // Versions this repository will never publish, tagged in a fixture history: the
  // generator reads the range up to the version's tag and fails when it cannot.
  const repo = buildRepo();
  repo.git("tag", "v9.9.9-notice-test");
  repo.git("tag", "v9.9.8-no-notice");
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  it("prepends the notice for a version that has one, above everything generated", () => {
    const version = "9.9.9-notice-test";
    const file = path.join(FIXTURE_NOTES_DIR, `${version}.md`);
    fs.mkdirSync(FIXTURE_NOTES_DIR, { recursive: true });
    fs.writeFileSync(file, "> **Read this first.** One manual step.\n");
    try {
      const out = notesFor(version, "v1.0.0", repo.dir);
      assert.match(out, /Read this first/, "the notice must appear");
      // Above the generated sections, or a reader scrolling past bullets misses it.
      assert.ok(out.indexOf("Read this first") < out.indexOf("## Install"), "notice must come first");
      // And separated from them. The notice is trimmed on read, so without a
      // restored trailing newline the next heading butts onto its last line —
      // every other section is joined with a blank line between.
      assert.doesNotMatch(out, /\S\n## /, "a generated heading must not follow prose without a blank line");
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("fails, rather than publishing a maintenance release, when git cannot read the range", () => {
    const r = runNotes("9.9.6", "v1.0.0", repo.dir); // no v9.9.6 tag
    assert.notEqual(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /Maintenance release/);
    assert.match(r.stderr, /v1\.0\.0\.\.v9\.9\.6/);
  });

  it("fails when a notice exists and cannot be read, rather than leaving it out", () => {
    const at = path.join(FIXTURE_NOTES_DIR, "9.9.8-no-notice.md");
    fs.mkdirSync(at, { recursive: true }); // a directory: EISDIR, not ENOENT
    try {
      const r = runNotes("9.9.8-no-notice", "v1.0.0", repo.dir);
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, /EISDIR/);
    } finally {
      fs.rmSync(at, { recursive: true, force: true });
    }
  });

  it("reads every scope before the anchor, past a megabyte of history", () => {
    // More subject text before the anchor than execFileSync's default 1 MiB
    // buffer. A reader cut off there saw no old scopes at all, and held a fix
    // to a long-standing surface back as build-out of the new feature.
    const big = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-big-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: big,
          encoding: "utf8",
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "feat(patch): the patch sheet");
      const message = path.join(big, ".message");
      fs.writeFileSync(message, `${"x".repeat(1.2 * 1024 * 1024)}\n`);
      git("commit", "-q", "--allow-empty", "-F", message);
      git("tag", "v1.0.0");
      git("commit", "-q", "--allow-empty", "-m", "feat(patch): a printable diagram");
      git("commit", "-q", "--allow-empty", "-m", "fix(patch): a column that would not save");
      git("tag", "v1.1.0");
      const out = notesFor("1.1.0", "v1.0.0", big);
      assert.match(sectionText(out, "Fixed"), /a column that would not save/, out);
      assert.doesNotMatch(out, /further fix/, out);
    } finally {
      fs.rmSync(big, { recursive: true, force: true });
    }
  });

  it("says nothing extra for an ordinary release", () => {
    const out = notesFor("9.9.8-no-notice", "v1.0.0", repo.dir);
    assert.doesNotMatch(out, /Read this first/);
    assert.match(out, /## Install/, "the ordinary sections still render");
  });

  it("ships a notice for 1.10.0, the release that needs one", () => {
    // Packaged installs on 1.9.x cannot self-update to it — in-app updates for
    // them are new IN 1.10.0 — so it must say so, with the command.
    const file = path.join(SHIPPED_NOTES_DIR, "1.10.0.md");
    assert.ok(fs.existsSync(file), "docs/release-notes/1.10.0.md must exist");
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /install\.sh/, "must give the Linux/macOS command");
    assert.match(text, /install\.ps1/, "must give the Windows command");
    assert.match(text, /brew upgrade/, "must give the Homebrew command");
    assert.match(text, /checkout/i, "must say a git checkout needs none of it");
  });

  it("finds the shipped notices without being told where they are", () => {
    // Every other test here points the generator at FIXTURE_NOTES_DIR, so this
    // is the only one left that exercises the default — `docs/release-notes`
    // beside the script. Without it, a generator that had stopped reading the
    // real directory altogether would keep the whole file green.
    //
    // Matched on the notice's own first line, read from the file rather than
    // copied here, so the assertion cannot drift from it. The first draft of
    // this test looked for `install.sh` and was VACUOUS: the generated Install
    // section carries the same command, so it passed with the default path
    // pointed at a directory that does not exist.
    const firstLine = fs.readFileSync(path.join(SHIPPED_NOTES_DIR, "1.10.0.md"), "utf8")
      .trim().split("\n")[0];
    // In a fixture history tagged with both versions: the generator fails on a range
    // git cannot read, and this test must not depend on the checkout's tags.
    repo.git("tag", "v1.9.4", "v1.0.0");
    repo.git("tag", "v1.10.0", "v1.1.0");
    const out = execFileSync("node", [SCRIPT, "1.10.0", "v1.9.4"], { encoding: "utf8", cwd: repo.dir });
    assert.ok(out.includes(firstLine), `the shipped 1.10.0 notice never reached the notes: ${firstLine}`);
    assert.ok(out.indexOf(firstLine) < out.indexOf("## Install"), "and it must still come first");
  });
});

// A stable release folds in thirty-odd betas. "Fixed" filled up with the small
// corrections that BUILT the release's own new features — a reader who has never
// had digital signage does not need eleven lines about signage bugs, and those
// lines crowded out fixes to the things they do have.
//
// The rule is deliberately narrow: a fix is held back only when its scope both
// shipped a feature in this range AND never appeared before the anchor. A
// release carrying `feat(ui)` for a new colour picker also carried `fix(ui)` for
// tinted icons that scrolled wrong — a real fix to long-standing behaviour, and
// the second condition is what keeps it in the list.
describe("fixes made while building a brand-new feature", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  it("a stable release drops them", () => {
    const fixed = sectionText(notesFor("1.1.0", "v1.0.0", repo.dir), "Fixed");
    assert.doesNotMatch(
      fixed,
      /a lost edit and a clipped number/,
      "a fix to a feature introduced in this same release is build-out churn, not news",
    );
    assert.doesNotMatch(fixed, /first graphic/, "the same, for the second one");
  });

  it("but keeps fixes to something the reader already had", () => {
    const fixed = sectionText(notesFor("1.1.0", "v1.0.0", repo.dir), "Fixed");
    assert.match(
      fixed,
      /rack colour bled/,
      "patch shipped before the anchor, so a fix to it is a real fix and must survive",
    );
  });

  it("and says how many it held back, rather than filtering silently", () => {
    // A silent filter reads as "nothing else changed", which is the failure the
    // whole generator exists to avoid.
    assert.match(notesFor("1.1.0", "v1.0.0", repo.dir), /3 further fixes made while building/);
  });

  it("holds back a fix the author marked Beta-only, whatever its scope", () => {
    // THE SCOPE HEURISTIC IS BLIND TO THIS ONE. `patch` shipped before the
    // anchor, so every rule above reads a fix under it as a fix to long-standing
    // behaviour — and this one repairs a feature added in the same range. Only
    // the author knows; the trailer is how they say so.
    const fixed = sectionText(notesFor("1.1.0", "v1.0.0", repo.dir), "Fixed");
    assert.doesNotMatch(
      fixed,
      /legend twice/,
      "a fix the author marked Beta-only reached a stable release's notes — the reader never had that bug",
    );
    // And the rule did not become "suppress everything under an old scope".
    assert.match(
      fixed,
      /rack colour bled/,
      "an unmarked fix to the same old scope was suppressed with it",
    );
  });

  it("a Beta-only fix still counts toward the held-back total", () => {
    // Suppressed is not the same as unmentioned. A silent filter is the failure
    // the whole generator exists to avoid, and that is as true of a fix the
    // author held back as of one the scope rule held back.
    assert.match(notesFor("1.1.0", "v1.0.0", repo.dir), /3 further fixes made while building/);
  });

  it("a PRERELEASE keeps everything", () => {
    // Someone on the beta track has been running the broken version. For them
    // the fix is the news, and hiding it would hide the reason to update.
    const fixed = sectionText(notesFor("1.1.0-beta.1", "v1.0.0", repo.dir), "Fixed");
    assert.match(fixed, /a lost edit and a clipped number/);
    assert.match(fixed, /first graphic/);
    // Including one marked Beta-only: the beta reader IS the person who had it.
    assert.match(fixed, /legend twice/);
    assert.doesNotMatch(fixed, /further fixes made while building/);
  });

  it("the new feature itself is still announced", () => {
    // Holding back the fixes must not hold back the thing they were fixing.
    assert.match(notesFor("1.1.0", "v1.0.0", repo.dir), /playlists and a scheduler/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `Beta-only: true` is the author's call, and the author gets it wrong. By the
// time a review catches it the commit is on `beta`, which is never force-pushed,
// so the body cannot be corrected — the notes machinery is the only place left.
//
// Both directions matter. A missing trailer advertises a bug an upgrader never
// had; a wrong one deletes a real fix from the list.
describe("an override for a Beta-only decision that can no longer be made in the commit", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  const VERSION = "9.9.7";
  const file = path.join(FIXTURE_OVERRIDE_DIR, `${VERSION}.json`);
  const preFile = path.join(FIXTURE_OVERRIDE_DIR, `${VERSION}-beta.1.json`);

  it("shows a fix whose Beta-only trailer is wrong", () => {
    // The 1.18.0 case: a fix to behaviour the last stable release really had,
    // marked Beta-only by mistake. The trailer deletes it from the notes and the
    // commit can no longer be edited, so the reader never learns it was fixed.
    const out = withOverride(file, [
      { commit: repo.sha.legendTwice, betaOnly: false, reason: "v1.0.0 shipped the same double legend." },
    ], () => notesFor(VERSION, "v1.0.0", repo.dir));
    assert.match(
      sectionText(out, "Fixed"),
      /legend twice/,
      "a real fix is still being suppressed by a trailer the override says is wrong",
    );
  });

  it("holds back a fix whose trailer is missing", () => {
    // The other 1.18.0 case: the body says outright that the bug never reached a
    // stable tag, and the trailer was never added.
    const out = withOverride(file, [
      { commit: repo.sha.rackColour, betaOnly: true, reason: "Built and broken inside this release." },
    ], () => notesFor(VERSION, "v1.0.0", repo.dir));
    assert.doesNotMatch(
      sectionText(out, "Fixed"),
      /rack colour bled/,
      "a fix nobody could have hit is still being advertised to upgraders",
    );
    // Suppressed is not unmentioned: three from the scope rule plus this one.
    assert.match(out, /4 further fixes made while building/, "the held-back count did not take it in");
  });

  it("beats the scope heuristic, not just the trailer", () => {
    // `signage` is new this range, so the heuristic holds every fix under it
    // back. An override saying otherwise is the author correcting the machine.
    const out = withOverride(file, [
      { commit: repo.sha.lostEdit, betaOnly: false, reason: "The clipped number predates signage." },
    ], () => notesFor(VERSION, "v1.0.0", repo.dir));
    assert.match(sectionText(out, "Fixed"), /a lost edit and a clipped number/);
  });

  it("says on the release log what it changed and why", () => {
    // The reason is the whole point. Left in a file nobody reads it is the same
    // silent decision moved somewhere else, so it goes to the release log.
    const r = withOverride(file, [
      { commit: repo.sha.rackColour, betaOnly: true, reason: "Built and broken inside this release." },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.equal(r.status, 0);
    assert.match(r.stderr, /held back as beta-only, overriding a missing trailer/);
    assert.match(r.stderr, /Built and broken inside this release\./, "the reason never reached the log");
    assert.doesNotMatch(r.stdout, /rack colour bled/, "and the notes must still be corrected");
  });

  it("an override with no reason stops the release", () => {
    const r = withOverride(file, [{ commit: repo.sha.rackColour, betaOnly: true }], () =>
      runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0, "notes were generated from an override that says nothing");
    assert.match(r.stderr, /has no "reason"/);
  });

  it("an empty reason is no reason", () => {
    const r = withOverride(file, [{ commit: repo.sha.rackColour, betaOnly: true, reason: "   " }], () =>
      runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /has no "reason"/);
  });

  it("an override with no direction stops the release", () => {
    const r = withOverride(file, [{ commit: repo.sha.rackColour, reason: "because" }], () =>
      runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /needs "betaOnly": true or false/);
  });

  it("an override naming a commit this repository does not have stops the release", () => {
    const r = withOverride(file, [
      { commit: "0000000000000000000000000000000000000000", betaOnly: true, reason: "because" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /does not name one commit in this repository/);
  });

  it("an override naming a commit outside the release stops the release", () => {
    // A correction that can never apply is worse than none: it reads as handled.
    const r = withOverride(file, [
      { commit: repo.sha.oldFix, betaOnly: true, reason: "a commit from before the anchor" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /which is not a non-breaking .+ commit in/);
    // And it says what an override CAN name: every patch type the shared list has
    // but a capability, which is never beta-only.
    for (const t of COMMIT_TYPE_FILE.patch.filter((t) => !COMMIT_TYPE_FILE.capability.includes(t))) assert.match(r.stderr, new RegExp(`\\b${t}:`), `${t} is not named`);
  });

  it("an override naming something that is not a fix stops the release", () => {
    // `betaOnly` only ever holds back a patch-level commit. On a feat it would
    // read as applied and change nothing.
    const r = withOverride(file, [
      { commit: repo.sha.signageFeat, betaOnly: true, reason: "wrong commit pasted" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /which is not a non-breaking .+ commit in/);
  });

  it("an \"as\" lists a feat as the type it names: polish under Improved, not New", () => {
    const r = withOverride(file, [
      { commit: repo.sha.diagramFeat, as: "polish", reason: "Too small to name a release after." },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.equal(r.status, 0, r.stderr);
    assert.match(sectionText(r.stdout, "Improved"), /a printable diagram/);
    assert.doesNotMatch(sectionText(r.stdout, "New"), /a printable diagram/);
    assert.match(r.stderr, /counted as polish: — Too small to name a release after\./);
  });

  it("an \"as\" that would raise a commit's level stops the release", () => {
    const r = withOverride(file, [
      { commit: repo.sha.rackColour, as: "feat", reason: "trying to make it bigger" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0, "a raising override was applied");
    assert.match(r.stderr, /would raise "fix\(patch\): the rack colour bled onto the row stripes" from patch to minor/);
  });

  it("an \"as\" that names no type stops the release", () => {
    const r = withOverride(file, [
      { commit: repo.sha.diagramFeat, as: "tweak", reason: "not a type" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /"as" must be one of/);
  });

  it("omits a feature from the notes, and counts it nowhere", () => {
    // A `feat` cannot be Beta-only. A release that carries a feature and the revert
    // that took it out again must not announce it, and must not say it held anything
    // back either: nothing was held back, the change is not there.
    const plain = notesFor(VERSION, "v1.0.0", repo.dir);
    assert.match(sectionText(plain, "New"), /a printable diagram/, "the control: it is announced without the override");
    const out = withOverride(file, [
      { commit: repo.sha.diagramFeat, omit: true, reason: "Reverted in this release." },
    ], () => notesFor(VERSION, "v1.0.0", repo.dir));
    assert.doesNotMatch(out, /a printable diagram/, "an omitted feature is still in the notes");
    assert.match(sectionText(out, "New"), /playlists and a scheduler/, "and only that one went");
    assert.equal(
      out.match(/\d+ further (fix|fixes|improvement|improvements) made while building/g)?.join("|"),
      plain.match(/\d+ further (fix|fixes|improvement|improvements) made while building/g)?.join("|"),
      "an omission changed a held-back count",
    );
  });

  it("omits a fix too, and says on the release log that it did and why", () => {
    const r = withOverride(file, [
      { commit: repo.sha.rackColour, omit: true, reason: "Reverted in this release." },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /rack colour bled/);
    assert.match(r.stderr, /left out of the notes — Reverted in this release\./);
    // Left out, not held back: the held-back count must not take it in (three from
    // the scope rule and the one trailer, as without any override).
    assert.match(r.stdout, /3 further fixes made while building/);
  });

  it("an omitted commit with a direction as well stops the release", () => {
    const r = withOverride(file, [
      { commit: repo.sha.diagramFeat, omit: true, betaOnly: true, reason: "both" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /has both "omit" and "betaOnly"/);
  });

  it("an omit that is not true stops the release", () => {
    const r = withOverride(file, [
      { commit: repo.sha.diagramFeat, omit: false, reason: "a mistake for betaOnly: false" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /"omit" can only be true/);
  });

  it("an omit naming a commit outside the release stops the release", () => {
    const r = withOverride(file, [
      { commit: repo.sha.oldFix, omit: true, reason: "a commit from before the anchor" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0, "an omission that can never apply read as handled");
    assert.match(r.stderr, /which is not a non-breaking .+ commit in/);
  });

  it("a PRERELEASE shows an omitted feature: the beta track has been running it", () => {
    const out = withOverride(preFile, [
      { commit: repo.sha.diagramFeat, omit: true, reason: "Reverted in the release." },
    ], () => notesFor(`${VERSION}-beta.1`, "v1.0.0", repo.dir));
    assert.match(sectionText(out, "New"), /a printable diagram/);
  });

  it("a file that will not parse stops the release rather than quietly generating notes", () => {
    const r = withOverride(file, "{ not json", () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0, "a broken override file generated notes as though it were absent");
    assert.match(r.stderr, /is not valid JSON/);
  });

  it("a file that is not a list stops the release", () => {
    const r = withOverride(file, { commit: repo.sha.rackColour }, () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /must be a JSON array of overrides/);
  });

  it("the same commit overridden twice stops the release", () => {
    const r = withOverride(file, [
      { commit: repo.sha.rackColour, betaOnly: true, reason: "one" },
      { commit: repo.sha.rackColour, betaOnly: false, reason: "and the opposite" },
    ], () => runNotes(VERSION, "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /is overridden twice/);
  });

  it("a PRERELEASE keeps everything, overrides included", () => {
    // Someone on the beta track HAS been running the broken version, so nothing
    // is held back from them — and an override that held one back would hide the
    // very fix they are being asked to test.
    const out = withOverride(preFile, [
      { commit: repo.sha.rackColour, betaOnly: true, reason: "Built and broken inside this release." },
    ], () => notesFor(`${VERSION}-beta.1`, "v1.0.0", repo.dir));
    assert.match(sectionText(out, "Fixed"), /rack colour bled/);
  });

  it("no file at all is the ordinary case and generates notes as before", () => {
    assert.equal(fs.existsSync(file), false, "the fixture leaked an override file");
    const r = runNotes(VERSION, "v1.0.0", repo.dir);
    assert.equal(r.status, 0);
    assert.match(sectionText(r.stdout, "Fixed"), /rack colour bled/);
  });
});

// The corrections this repository actually ships. Each is a claim about a commit
// on `beta`, so each is checked against that commit rather than taken on trust.
describe("the overrides in docs/release-notes/overrides", () => {
  const REPO_ROOT = path.join(HERE, "..");

  /** Every release with an override, EXACTLY. Adding one is a deliberate act and
   *  should have to be declared here; a file quietly disappearing is the bug.
   *
   *  In RELEASE order, not alphabetical — versions do not sort lexicographically
   *  past 9.x, and release order is the order a reader actually cares about. One
   *  entry per line so two branches each shipping an override touch different
   *  lines and merge cleanly; a same-line collision still resolves as "keep
   *  both", appended in whichever order git picks. */
  const VERSIONS_WITH_OVERRIDES = [
    "1.18.0",
    "1.19.0",
    "1.27.0",
    "1.28.1",
    "1.29.0",
    "1.29.1",
    "1.30.0",
    "1.31.0",
    "1.31.1",
    "1.32.0",
  ];

  interface Override { commit: string; betaOnly?: boolean; omit?: boolean; as?: string; reason: string }

  function subjectOf(sha: string): string {
    return execFileSync("git", ["log", "-1", "--format=%s", sha], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    }).trim();
  }

  it("are exactly the releases that declare one", () => {
    const found = fs.readdirSync(SHIPPED_OVERRIDE_DIR).filter((f) => f.endsWith(".json")).sort();
    assert.deepEqual(found, VERSIONS_WITH_OVERRIDES.map((v) => `${v}.json`));
  });

  it("each name a commit this repository carries, and say why", () => {
    for (const v of VERSIONS_WITH_OVERRIDES) {
      const list = JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, `${v}.json`), "utf8")) as Override[];
      assert.ok(list.length, `${v}.json is empty`);
      for (const e of list) {
        // A direction, an omission, or a type: exactly one of the three.
        assert.equal(
          [typeof e.betaOnly === "boolean", e.omit === true, typeof e.as === "string"].filter(Boolean).length,
          1,
          `${v}.json: ${e.commit} needs exactly one of "betaOnly", "omit": true, or "as"`,
        );
        assert.ok(e.reason?.trim(), `${v}.json: ${e.commit} has no reason`);
        // Reachable from HEAD, not merely a valid-looking hex string.
        assert.doesNotThrow(
          () => execFileSync("git", ["merge-base", "--is-ancestor", e.commit, "HEAD"], { cwd: REPO_ROOT }),
          `${v}.json: ${e.commit} is not an ancestor of HEAD`,
        );
      }
    }
  });

  it("1.29.0 holds back exactly these fixes as beta-only", () => {
    // A fix to something built in this release cycle is not news to anyone
    // upgrading from v1.28.1. The trailer cannot be added to a commit already on
    // `beta`, so each is named here. Matched by the SUBJECT git reports for each
    // SHA, sorted, one per line: a wrong SHA cannot satisfy it, and two branches
    // that each add one merge.
    const list = JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, "1.29.0.json"), "utf8")) as Override[];
    const held = list.filter((e) => e.betaOnly === true).map((e) => subjectOf(e.commit)).sort();
    assert.deepEqual(held, [
      "fix: a service window longer than four days keeps its end, the service, and drops its start",
      "polish(servicecue): an empty role is greyed in the tray and tagged in the roles list",
      "polish(servicecue): an open layout card shows its address and who uses it",
      "polish: F1 the import report says layout, not preset",
      "polish: F13 the no-Planning-Center Landing page body is the mockup's, and one inline-link style",
      "polish: F2 a loading layout is not a failure, and the layouts read is one hook",
      "polish: F5 the launcher's public branches are tested, and Edit layouts does not jump while loading",
      "polish: F7 the flash id lives in flash.ts, and the snooze key does not depend on landing-type order",
      "polish: F9 Used by is in Screens' order, and two docs claims say what is true",
    ]);
  });

  it("1.31.1 lists the live reading fix once: its follow-ups on this branch are held back", () => {
    // One bug on main (a live item published under a plan it was not read for), fixed
    // across one PR. bbc06a40e is its Fixed entry; the commits that finish it are not
    // separate news. Matched by subject, sorted, one per line.
    const list = JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, "1.31.1.json"), "utf8")) as Override[];
    const held = list.filter((e) => e.betaOnly === true).map((e) => subjectOf(e.commit)).sort();
    assert.deepEqual(held, [
      "fix(servicecue): the dropped live reading line is scrubbed whole",
      "fix: a live reading is recorded only under the plan it was read for",
      "fix: a tick on a left plan's reading reads the followed plan at the live cadence",
    ]);
  });

  it("1.32.0 corrects exactly these trailers", () => {
    // Matched by subject, sorted, one per line: a wrong SHA cannot satisfy it.
    const list = JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, "1.32.0.json"), "utf8")) as Override[];
    const decided = (b: boolean) => list.filter((e) => e.betaOnly === b).map((e) => subjectOf(e.commit)).sort();
    assert.deepEqual(decided(true), [
      "fix(history): a taper picked back up after an edit stops where it stopped, and after a refused one",
      "fix(history): an edit that ends an attendance taper says so in the log",
      "fix(history): say why a merge did not apply a time correction, in words true for every cause",
      "fix(history): the Data archive panel says which services an import leaves out while they record",
      "fix(history): the unlabeled-milestone log line keeps every interpolation scrubbed",
      "fix(pco): a roster read discarded after a plan switch still says on /log when it failed, and why",
      "fix(renderer): a menu's editor gives focus back to the trigger when Enter or Escape closes it",
      "fix(server): a store keeps its set-aside entries through a save before any read, and forgets them with their file",
      "fix(slots): a stray saved-layouts entry stays where it is on import, and is said once however it moves",
      "fix(updater): a token only for scripts that ask, and a reason on every refusal to stop",
      "fix(updater): an install with no .git is not asked git whether it is a checkout",
      "fix(video): an import names the new feeds whose leftover password it cleared",
      "fix: a merge that stops after the baptism timer moved says the sessions moved",
    ]);
    assert.deepEqual(decided(false), [
      "fix(archive): after a failed write under Merge, the panel says the file holds this machine's rows only",
      "fix(plan): the rollover's scan follows the newest-wins rule like every other scan",
      "fix(server): a backup of a server holding entries it keeps aside restores, with them as they are",
      "fix(server): end a hung server only when it is launchd's job, and never let a test reach the real launchctl",
      "fix(server): screens or views that are all kept aside no longer read as a first run that replaces the views",
      "fix(slots): a save of several boards stays on screen when a plan's boards were being read",
      "fix(slots): a save whose board cannot be read back shows the rows it saved, and answers that it saved",
      "fix(updater): a git error is not a packaged install, and an offline checkout can still update",
      "fix(updater): a restart onto an unfinished build says the pages are the old release's",
      "fix(video): a stored feed the page cannot play no longer stops the server, and video's start is its own failure",
    ]);
    // Left out: two server fixes a later commit replaces, the merge's counted carry a later
    // commit reverts, three whose subjects say nothing an operator meets, and one that
    // promises more than its body does.
    assert.deepEqual(list.filter((e) => e.omit).map((e) => subjectOf(e.commit)).sort(), [
      "fix(archive): a merge removes each source's files once they have moved, so a retry adds nothing twice",
      "fix(history): merging keeps the target's left-out item left out on a run the source adds",
      "fix(history): merging two services keeps an item left out of the timers left out",
      "fix(patch): one usePatchFile hook reads the patch again on a backoff, and a pushed patch beats a failure",
      "fix(scripts): the screenshot run refuses a stale build, stops its server on a signal, and reads its flags",
      "fix(server): a restore refuses an OSC, RossTalk or wireless entry with no config",
      "fix(server): an entry kept aside is never shown on a log line, and a restore drops its credential",
      "fix: scrub the refused-switch line, and move the setEnabled re-read guard to scores",
    ]);
  });

  it("1.29.0 leaves out exactly the photo themes commits, and nothing else", () => {
    // Photo themes was held out of 1.29.0 after its commits were on `beta`. A
    // `feat` cannot be held back as beta-only, so each is left out of the notes by
    // name. Matched by the SUBJECT git reports for each SHA, sorted, one per line:
    // a wrong SHA cannot satisfy it, and two branches that each add one merge.
    const list = JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, "1.29.0.json"), "utf8")) as Override[];
    const omitted = list.filter((e) => e.omit).map((e) => subjectOf(e.commit)).sort();
    assert.deepEqual(omitted, [
      "feat: connect OpenAI with an API key on Integrations",
      "feat: read photo themes and re-read them when the channel moves",
      "feat: send each themed person's original photo with the theme",
      "feat: theme a service's mic slot photos from the Mic slots page",
      "feat: theme a service's mic slot photos with one OpenAI prompt",
      "fix: Approve and Approve all ready approve only the edits that were shown",
      "fix: Generate no longer says everyone has a photo when nobody could be sent",
      "fix: Generate's count matches what it sends, and the sheet names whom it skipped",
      "fix: Redo all says how many photos it will bill and asks before sending",
      "fix: Redo all's count comes from the server, by the rule Redo all sends with",
      "fix: Redo from a plan whose roster cannot be read says so instead of \"not on this plan\"",
      "fix: Theme photos names a plan's day on the app's calendar, not UTC's",
      "fix: Theme photos stays open without a working OpenAI key",
      "fix: a changed prompt stays flagged until everyone made under the old one is redone",
      "fix: a person removed or a theme deleted while an original is read is not sent to OpenAI",
      "fix: a run stopped by a refused key or exhausted credits fails each person once",
      "fix: a theme change whose save fails no longer drops the edits it would have cancelled",
      "fix: an OpenAI answer that only starts like a PNG fails the person with a reason",
      "fix: an edit that lands behind a remove of that person is not kept",
      "fix: photo themes pay once per photo and keep the operator's choices",
      "fix: removing someone whose first theme photo is being made cancels it instead of a 404",
      "fix: the OpenAI tile and dialog follow a key saved, removed or refused elsewhere",
      "fix: the Theme photos review findings",
      "perf: a photo-themes frame that changes nothing no longer re-renders the Mic slots page",
      "polish: OpenAI sits with the other integrations as a tile that opens its key dialog",
      "polish: Theme photos and the OpenAI dialog draw their links with the shared inline-link style",
      "polish: Theme photos names a plan's day in the Mic slots page's own order",
    ]);
  });

  it("1.29.1 counts exactly the publishing-token generator's commits as add", () => {
    // Too small a feature to make 1.29.1 a minor: listed under New, released as a
    // patch. Matched by the SUBJECT git reports for each SHA, sorted, one per line.
    // The file also carries this release's Beta-only decisions; only its re-typings are pinned here.
    const list = (JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, "1.29.1.json"), "utf8")) as Override[]).filter((e) => e.as);
    assert.ok(list.every((e) => e.as === "add"), "1.29.1 re-types only to add");
    assert.deepEqual(list.map((e) => subjectOf(e.commit)).sort(), [
      "feat(servicecue): Generate new token on the Public link card",
      "feat(servicecue): generate the publishing token from the server",
      "feat(servicecue): make the first publishing token from setup",
      "feat(servicecue): the Cloudflare client sets a secret on the Worker",
    ]);
  });

  it("1.18.0 corrects the three trailers the release review found", () => {
    // Frozen on purpose: a shipped release's overrides stop changing. Matched by
    // the SUBJECT git reports for the SHA, so a wrong SHA cannot satisfy it.
    const list = JSON.parse(fs.readFileSync(path.join(SHIPPED_OVERRIDE_DIR, "1.18.0.json"), "utf8")) as Override[];
    assert.equal(list.length, 3);
    const bySubject = new Map(list.map((e) => [subjectOf(e.commit), e]));

    const safespace = bySubject.get("fix: SafeSpace edges a pre-PR review found by driving them");
    assert.ok(safespace, "the SafeSpace commit is no longer overridden — it returns to the Fixed list");
    assert.equal(safespace.betaOnly, true, "it must be held back: its own body says it never reached a stable tag");

    const simulated = bySubject.get("fix(cues): the verdict line says when a dispatch was simulated");
    assert.ok(simulated, "the simulated-dispatch commit is no longer overridden — its wrong trailer wins again");
    assert.equal(simulated.betaOnly, false, "v1.17.1 logged a bare 'dispatched' in simulate mode, which is the default");

    const skippedTick = bySubject.get("fix(sensource): a skipped tick defers the reading instead of killing it");
    assert.ok(skippedTick, "the skipped-tick commit is no longer overridden — it returns to the Fixed list");
    assert.equal(
      skippedTick.betaOnly,
      true,
      "it must be held back: the SafeSpace and fast-attendance pollers it fixes do not exist at v1.17.1",
    );
  });
});

// `perf` reached the operator as a bug fix. "anchor the record clock instead of
// polling a timecode" and "drop include=items from the once-per-second PCO live
// read" are both work that made the app quicker, and both went out under Fixed —
// read as a report of something that had been broken on their install.
//
// The dialog has rendered an Improved heading since it learned about sections
// (SECTION_ORDER, and a tone for it in update-notices.tsx). Nothing was ever
// routed there.
describe("a change to the release tooling itself is not user-visible", () => {
  // 1.18.0's published notes carried "correct a Beta-only trailer the commit
  // can no longer carry" under New and three more like it under Fixed. Real
  // commits, honestly typed — and invisible to every operator. The scope says
  // which machinery moved, so the scope is what decides, from the one list
  // main/services/internal-scopes.json that the update dialog and the
  // workflow's version decision also read.
  const LEVEL = path.join(HERE, "release-level.sh");
  const level = (range: string, cwd: string) =>
    execFileSync("bash", [LEVEL, range], {
      encoding: "utf8",
      cwd,
      env: { ...process.env, REPO_ROOT: path.join(HERE, "..") },
    }).trim();

  function toolingRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-tooling-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
    const commit = (subject: string) => {
      fs.appendFileSync(path.join(dir, "f"), `${subject}\n`);
      git("add", "-A");
      git("commit", "-q", "-m", subject);
    };
    git("init", "-q", "-b", "main");
    commit("feat(patch): the patch sheet");
    git("tag", "v1.0.0");
    commit("feat(release): correct a Beta-only trailer the commit can no longer carry");
    commit("fix(release): an override must name a SHA, not a branch");
    commit("fix(ci): fetch the whole history so the ancestry guard can run");
    commit("perf(dx): cache the typecheck between runs");
    commit("fix(test): a fixture that depended on the host clock");
    git("tag", "v1.0.1");
    commit("fix(patch): a column that would not save");
    git("tag", "v1.0.2");
    commit("feat(release)!: notes now need a token");
    git("tag", "v2.0.0");
    return dir;
  }
  const dir = toolingRepo();
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("leaves no line and no count behind in the notes", () => {
    const out = notesFor("1.0.1", "v1.0.0", dir);
    for (const word of ["trailer", "override", "ancestry", "typecheck", "fixture"]) {
      assert.ok(!out.includes(word), `${word} reached the notes:\n${out}`);
    }
    // Not "held back" either: a tooling commit was never a candidate, so it
    // must not inflate the "N further fixes not listed" line.
    assert.ok(!/further (fix|improvement)/.test(out), out);
    assert.ok(!out.includes("## Fixed"), out);
  });

  it("does not release on tooling alone, and does not let it pick the level", () => {
    assert.equal(level("v1.0.0..v1.0.1", dir), "none");
    // The feat(release) in range must not lift this patch to a minor.
    assert.equal(level("v1.0.0..v1.0.2", dir), "patch");
  });

  it("a breaking change still counts and still shows, whatever its scope", () => {
    assert.equal(level("v1.0.2..v2.0.0", dir), "major");
    assert.match(sectionText(notesFor("2.0.0", "v1.0.2", dir), "Breaking"), /notes now need a token/);
  });

  it("the scopes the in-app dialog hides are the scopes the notes hide", () => {
    // One file, read by all three consumers. If someone adds a fourth list this
    // is where it shows.
    const file = path.join(HERE, "..", "main", "services", "internal-scopes.json");
    const shared = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(shared.scopes, ["ci", "dx", "release", "test"]);
    // The reader treats this as a Set, so order carries no meaning here — sorted
    // so two branches each adding a scope merge cleanly instead of both
    // appending to the same line.
    assert.deepEqual(
      shared.scopes,
      [...shared.scopes].sort(),
      "keep this list sorted so two branches adding entries merge cleanly",
    );
  });
});

describe("add is a small capability: New in the notes, patch in the level", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  // Past v1.1.0, on the old `patch` scope. The trailer is there to prove it is
  // ignored: a capability is never "beta-only", whatever its level.
  repo.commit("tokenAdd", "add(patch): generate the publishing token from setup", "Beta-only: true");
  repo.commit("laterFix", "fix(patch): the token field keeps its value");
  repo.git("tag", "v1.1.1");

  it("lists an add under New, not Improved or Fixed, and holds none of it back", () => {
    const out = notesFor("1.1.1", "v1.1.0", repo.dir);
    assert.match(sectionText(out, "New"), /generate the publishing token from setup/);
    assert.doesNotMatch(sectionText(out, "Improved"), /publishing token/);
    assert.doesNotMatch(sectionText(out, "Fixed"), /publishing token from setup/);
    assert.doesNotMatch(out, /further improvement/, "an add was counted as a held-back improvement");
  });
});

describe("perf is an improvement, not a bug fix", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  it("a perf commit lands under Improved", () => {
    const out = notesFor("1.1.0", "v1.0.0", repo.dir);
    assert.match(sectionText(out, "Improved"), /one stream instead of a six-request poll/);
    assert.doesNotMatch(
      sectionText(out, "Fixed"),
      /six-request poll/,
      "a perf commit still reaches the operator as a bug they had",
    );
  });

  it("a held-back perf is counted as an improvement, not as a fix", () => {
    // Each section's arithmetic is its own, or the Fixed note claims a count
    // that includes work no reasonable person would call a fix.
    const out = notesFor("1.1.0", "v1.0.0", repo.dir);
    assert.match(sectionText(out, "Improved"), /\b2 further improvements made while building/);
    assert.match(sectionText(out, "Fixed"), /3 further fixes made while building/);
  });

  it("every heading the generator emits is one the update dialog renders", () => {
    // The whole class of bug, checked by running both real pieces against each
    // other rather than by reading either. A section the generator invents, or
    // renames, disappears from the dialog without a word — which is exactly how
    // four perf commits went out mislabelled and nobody could see it.
    // The headings that are deliberately NOT change lists. Exact, so a new one
    // has to be declared here rather than quietly excusing itself.
    const NOT_A_CHANGE_LIST = ["Full changelog", "Install"];

    const out = notesFor("1.1.0", "v1.0.0", repo.dir);
    const headings = [...out.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    assert.deepEqual(headings.filter((h) => NOT_A_CHANGE_LIST.includes(h)), NOT_A_CHANGE_LIST);

    const emitted = headings.filter((h) => !NOT_A_CHANGE_LIST.includes(h));
    assert.deepEqual(emitted, ["Breaking", "New", "Improved", "Fixed"]);

    const rendered = parseReleaseSections(out, 100).map((s) => s.section);
    assert.deepEqual(rendered, emitted, "the dialog drops a heading the notes generator emits");
  });
});

// A release big enough that the budget bites, driven end to end: the generator
// writes the body, the REAL dialog parser reads it back. That pairing is where
// Finding 3 lived — the generator said `- …and 37 more` and the parser dropped
// the line, so a 49-feature release reached the operator as twelve bullets with
// nothing to suggest anything was missing.
describe("a release too big for one page", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-big-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const FEATURES = 49;
  const FIXES = 32;

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "feat(old): the surface everything else fixes");
  git("tag", "v1.0.0");
  for (let i = 0; i < FEATURES; i++) git("commit", "-q", "--allow-empty", "-m", `feat(old): feature ${i}`);
  for (let i = 0; i < FIXES; i++) git("commit", "-q", "--allow-empty", "-m", `fix(old): fix ${i}`);
  git("tag", "v1.1.0");

  const body = notesFor("1.1.0", "v1.0.0", dir);

  it("says how much of each section it left out", () => {
    // 49 and 32 are what 1.18.0 actually carried, and the old per-section cap
    // of 12 cut 57 of the 81.
    assert.match(sectionText(body, "New"), /…and \d+ more/);
    assert.match(sectionText(body, "Fixed"), /…and \d+ more/);
  });

  it("spends the whole budget and no more", () => {
    const bullets = [...body.matchAll(/^- /gm)].length
      - [...body.matchAll(/^- …and \d+ more$/gm)].length;
    assert.equal(bullets, 40, "the budget is a total across sections, spent exactly");
  });

  it("gives the smaller section more than a fixed cap would, and the bigger one much more", () => {
    // The point of replacing the per-section cap: the split follows the shape
    // of the release rather than being the same twelve whatever it contains.
    const count = (title: string) => [...sectionText(body, title).matchAll(/^- /gm)].length
      - [...sectionText(body, title).matchAll(/^- …and/gm)].length;
    assert.equal(count("New"), 24);
    assert.equal(count("Fixed"), 16);
  });

  it("fits inside the dialog's own cap, so one release is never cut twice", () => {
    // If the release page could out-grow NOTES_CAP the dialog would silently
    // re-cut it, and the number an operator reads on the page and the number
    // they read in the dialog would be two different numbers.
    const shown = parseReleaseSections(body, NOTES_CAP);
    const bullets = shown.reduce((n, s) => n + s.lines.length, 0);
    assert.equal(bullets, 40);
    assert.ok(bullets <= NOTES_CAP, `${bullets} bullets against a NOTES_CAP of ${NOTES_CAP}`);
  });

  it("the dialog reports exactly what the generator cut", () => {
    const shown = parseReleaseSections(body, NOTES_CAP);
    const omitted = Object.fromEntries(shown.map((s) => [s.section, s.omitted]));
    assert.deepEqual(omitted, { New: FEATURES - 24, Fixed: FIXES - 16 });
  });

  it("links the full changelog, so the count points somewhere", () => {
    assert.match(body, /## Full changelog/);
    assert.match(body, /compare\/v1\.0\.0\.\.\.v1\.1\.0/);
    // And it is not a change section: a markdown link is not a change line.
    assert.equal(parseReleaseSections(body, NOTES_CAP).some((s) => /compare/.test(s.note ?? "")), false);
  });
});

// An override corrects a commit that can no longer be edited. Naming anything
// that can MOVE — a branch, a tag — makes the correction apply to whatever that
// name points at on the day the release is cut, which is the one property it
// must not have. `git rev-parse` resolves a branch name without complaint.
describe("an override names a commit, not a name for one", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const file = path.join(FIXTURE_OVERRIDE_DIR, "9.9.7.json");

  it("a branch name stops the release, even one sitting on a fix in range", () => {
    // `movable` points at a fix this release carries, so without the check the
    // override APPLIES — quietly, to whatever that branch points at next time.
    const r = withOverride(file, [{ commit: "movable", betaOnly: true, reason: "whatever is on that branch today" }], () =>
      runNotes("9.9.7", "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0, "an override pinned to a branch generated notes");
    assert.match(r.stderr, /is not a commit SHA/);
    assert.match(sectionText(r.stdout, "Fixed"), /^$|rack colour bled/, "and it must not have been applied");
  });

  it("a tag stops the release too", () => {
    const r = withOverride(file, [{ commit: "v1.1.0", betaOnly: true, reason: "a tag can be moved" }], () =>
      runNotes("9.9.7", "v1.0.0", repo.dir));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /is not a commit SHA/);
  });

  it("a short SHA is still fine — that is what a person pastes", () => {
    const out = withOverride(
      file,
      [{ commit: repo.sha.rackColour.slice(0, 9), betaOnly: true, reason: "Built and broken inside this release." }],
      () => notesFor("9.9.7", "v1.0.0", repo.dir),
    );
    assert.doesNotMatch(sectionText(out, "Fixed"), /rack colour bled/);
  });
});

// The commit types are main/services/commit-types.json's, so these loop over what
// it says: a type added there is covered here the day it is added, and a generator
// carrying its own copy of the list goes red.
describe("every commit type the shared list names is routed by its level", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  // Under `patch`, a scope the anchor already has, so nothing here is held back.
  for (const t of [...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch]) {
    repo.commit(`type_${t}`, `${t}(patch): the ${t} commit`);
  }
  // A hidden type's words repeat a feature's. The type is never listed, but a
  // line it let through would claim the slot the feature needs. Hidden is the
  // invisible types and the legacy ones, which only old history carries.
  const HIDDEN = [...COMMIT_TYPE_FILE.invisible, ...COMMIT_TYPE_FILE.legacy];
  for (const t of HIDDEN) {
    repo.commit(`feat_${t}`, `feat(patch): the ${t} words`);
    repo.commit(`hidden_${t}`, `${t}(patch): the ${t} words`);
  }
  repo.git("tag", "v1.2.0");
  const out = notesFor("1.2.0", "v1.1.0", repo.dir);

  /** The sections a line landed in. */
  const where = (words: string) =>
    ["Breaking", "New", "Improved", "Fixed"].filter((s) => sectionText(out, s).includes(`**patch** — ${words}`));

  it("a capability type is New, at either level", () => {
    for (const t of COMMIT_TYPE_FILE.capability) assert.deepEqual(where(`the ${t} commit`), ["New"], t);
    for (const t of COMMIT_TYPE_FILE.minor) assert.ok(COMMIT_TYPE_FILE.capability.includes(t), `${t} is minor and not New`);
  });

  it("fix is Fixed and every other patch type that is not a capability is Improved", () => {
    for (const t of COMMIT_TYPE_FILE.patch.filter((t) => !COMMIT_TYPE_FILE.capability.includes(t))) {
      assert.deepEqual(where(`the ${t} commit`), [t === "fix" ? "Fixed" : "Improved"], t);
    }
  });

  it("a hidden type is not listed, and does not take a feature's place", () => {
    for (const t of HIDDEN) assert.deepEqual(where(`the ${t} words`), ["New"], t);
  });
});

// A patch type has no section of its own beyond Fixed: `polish` reads as an
// improvement, and is held back as beta-only exactly as a fix is.
describe("a polish commit is held back as beta-only, like a fix", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  it("a Beta-only polish is held back and counted with the improvements", () => {
    // Nobody upgrading from stable saw the unpolished diagram, so a stable
    // release does not announce polishing it.
    const out = notesFor("1.1.0", "v1.0.0", repo.dir);
    assert.doesNotMatch(sectionText(out, "Improved"), /legend sits closer/);
    assert.match(sectionText(out, "Improved"), /\b2 further improvements made while building/);
    assert.match(sectionText(out, "Fixed"), /\b3 further fixes made while building/, "polish was counted as a fix");
  });

  it("sets the held-back note off from the last bullet by a blank line", () => {
    // Directly under a bullet it is a lazy continuation of it, and reads as part
    // of that bullet on the release page.
    const out = notesFor("1.1.0", "v1.0.0", repo.dir);
    assert.match(sectionText(out, "Improved"), /\n\n2 further improvements made while building/);
    assert.match(sectionText(out, "Fixed"), /\n\n3 further fixes made while building/);
  });

  it("a prerelease keeps it", () => {
    const out = notesFor("1.1.0-beta.1", "v1.0.0", repo.dir);
    assert.match(sectionText(out, "Improved"), /legend sits closer/);
    assert.doesNotMatch(out, /further improvements? made while building/);
  });

  it("an override can hold one back or show one, like a fix", () => {
    const file = path.join(FIXTURE_OVERRIDE_DIR, "9.9.7.json");
    const held = withOverride(file, [
      { commit: repo.sha.rackSpacing, betaOnly: true, reason: "Spacing on a table built in this release." },
    ], () => notesFor("9.9.7", "v1.0.0", repo.dir));
    assert.doesNotMatch(sectionText(held, "Improved"), /more room between rack rows/);
    assert.match(sectionText(held, "Improved"), /\b3 further improvements made while building/);

    const shown = withOverride(file, [
      { commit: repo.sha.legendSpacing, betaOnly: false, reason: "The legend shipped in v1.0.0." },
    ], () => notesFor("9.9.7", "v1.0.0", repo.dir));
    assert.match(sectionText(shown, "Improved"), /legend sits closer/);
  });
});

// A hand-written notice and the generated sections both want the same heading.
// Prepended whole, the release page carried two `## Improved` headings, one of
// them above New and the other below it.
describe("a hand-written notice and the generated sections share one heading", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const version = "9.9.7";
  const noticeFile = path.join(FIXTURE_NOTES_DIR, `${version}.md`);

  function withNotice<T>(text: string, run: () => T): T {
    fs.mkdirSync(FIXTURE_NOTES_DIR, { recursive: true });
    fs.writeFileSync(noticeFile, text);
    try {
      return run();
    } finally {
      fs.rmSync(noticeFile, { force: true });
    }
  }

  const notesWith = (notice: string, from = "v1.0.0") =>
    withNotice(notice, () => notesFor(version, from, repo.dir));
  /** How many lines are exactly `## title`, fenced or not. */
  const headingCount = (out: string, title: string) =>
    out.split("\n").filter((l) => l === `## ${title}`).length;

  const NOTICE = [
    "Overview prose for the release.",
    "",
    "## Changed",
    "",
    "- A behaviour changed.",
    "",
    "## Improved",
    "",
    "- A hand-written improvement.",
    "",
  ].join("\n");

  it("writes Improved once, hand-written bullets first, then the generated ones", () => {
    const out = notesWith(NOTICE);
    assert.equal(headingCount(out, "Improved"), 1, `Improved appears twice:\n${out}`);

    const improved = sectionText(out, "Improved");
    const handWritten = improved.indexOf("A hand-written improvement.");
    const generated = improved.indexOf("more room between rack rows");
    assert.ok(handWritten !== -1, "the hand-written bullet was lost");
    assert.ok(generated !== -1, "the generated polish bullet is missing");
    assert.ok(handWritten < generated, "hand-written bullets come first");
    assert.match(improved, /- A hand-written improvement\.\n- \*\*patch\*\*/, "one tight list, not two");
  });

  it("leaves the prose and the sections the generator does not write where they were", () => {
    const out = notesWith(NOTICE);
    assert.ok(out.startsWith("Overview prose for the release.\n\n## Changed"), out);
    assert.match(sectionText(out, "Changed"), /A behaviour changed\./);
    assert.doesNotMatch(sectionText(out, "Changed"), /hand-written improvement/, "Improved's bullets stayed under Changed");
  });

  it("the dialog reads the one section as both sets of bullets", () => {
    // The real parser over the real output, not a count of headings.
    const improved = parseReleaseSections(notesWith(NOTICE), 100).find((s) => s.section === "Improved");
    assert.ok(improved);
    assert.ok(improved.lines.some((l) => l.includes("A hand-written improvement.")));
    assert.ok(improved.lines.some((l) => l.includes("more room between rack rows")));
  });

  it("keeps a hand-written Improved when nothing generated lands there", () => {
    // From the last polish on: only the breaking change after it is in range.
    const out = notesWith(NOTICE, repo.sha.legendSpacing);
    assert.match(sectionText(out, "Breaking"), /a display without a slug/, "the range is not the one this test means");
    assert.equal(headingCount(out, "Improved"), 1);
    assert.match(sectionText(out, "Improved"), /A hand-written improvement\./);
  });

  for (const sub of ["###", "#"]) {
    it(`keeps a ${sub} under the section it was written in, with the generated lines above it`, () => {
      // Only a `##` ends a section. A sub-heading that did would send everything
      // after it up to the overview, above the heading it belongs to.
      const out = notesWith(
        ["## Improved", "", "- A hand-written improvement.", "", `${sub} Details`, "", "Why the table moved.", ""].join("\n"),
      );
      assert.equal(headingCount(out, "Improved"), 1);
      assert.match(sectionText(out, "Improved"), new RegExp(`${sub} Details\\n\\nWhy the table moved\\.`));
      assert.ok(out.indexOf(`${sub} Details`) > out.indexOf("## Improved"), "the sub-heading was lifted out above its section");

      // The dialog ends a section at ANY line starting with `#`, so everything
      // generated has to sit above the sub-heading or the dialog never sees it.
      const improved = parseReleaseSections(out, 100).find((s) => s.section === "Improved");
      assert.ok(improved);
      assert.ok(improved.lines.some((l) => l.includes("A hand-written improvement.")));
      assert.ok(improved.lines.some((l) => l.includes("more room between rack rows")), "the generated bullets sit under the sub-heading");
      assert.match(improved.note ?? "", /further improvements made while building/, "so does the held-back note");
    });
  }

  it("merges two hand-written sections of the same name under the one heading", () => {
    const out = notesWith(
      ["## Improved", "", "- First hand-written.", "", "## Changed", "", "- A behaviour changed.", "", "## Improved", "", "- Second hand-written.", ""].join("\n"),
    );
    assert.equal(headingCount(out, "Improved"), 1);
    const improved = sectionText(out, "Improved");
    assert.ok(improved.includes("First hand-written."), "the first section was dropped when the second began");
    assert.ok(improved.indexOf("First hand-written.") < improved.indexOf("Second hand-written."), "the written lines are out of order");
    assert.match(sectionText(out, "Changed"), /A behaviour changed\./);
  });

  it("lifts every section the generator writes, not only Improved", () => {
    const TITLES = ["Breaking", "New", "Improved", "Fixed"];
    const out = notesWith(TITLES.flatMap((t) => [`## ${t}`, "", `- Hand-written ${t}.`, ""]).join("\n"));
    for (const t of TITLES) {
      assert.equal(headingCount(out, t), 1, `${t} appears twice`);
      const firstBullet = sectionText(out, t).split("\n").find((l) => l.startsWith("- "));
      assert.equal(firstBullet, `- Hand-written ${t}.`, `${t} does not lead with what was written`);
    }
  });

  // Each block holds a `## Improved` that is a comment, not a heading.
  const FENCED: Record<string, string[]> = {
    "a backtick fence": ["```bash", "## Improved", "echo hi", "```"],
    "a tilde fence": ["~~~bash", "## Improved", "echo hi", "~~~"],
    "a tilde fence with backticks inside it": ["~~~bash", "```", "## Improved", "echo hi", "~~~"],
    "a longer fence with a shorter marker inside it": ["````md", "```", "## Improved", "echo hi", "````"],
  };
  for (const [name, block] of Object.entries(FENCED)) {
    it(`does not mistake a comment inside ${name} for a heading`, () => {
      const out = notesWith(["Run this:", "", ...block, "", NOTICE].join("\n"));
      assert.ok(out.includes(block.join("\n")), "the fenced line was lifted out of its code block");
      assert.equal(headingCount(out, "Improved"), 2, "one in the fence, one real heading");
      // The fence holds the first `## Improved`, so the real section is the last.
      assert.match(out.slice(out.lastIndexOf("## Improved")), /A hand-written improvement\./);
    });
  }

  it("joins the generated bullets to a hand-written list whose last bullet wraps", () => {
    // The last LINE is a continuation, not a bullet; the last PARAGRAPH is the list.
    const out = notesWith(["## Improved", "", "- A hand-written improvement that runs on", "  to a second line.", ""].join("\n"));
    assert.match(sectionText(out, "Improved"), /to a second line\.\n- \*\*patch\*\*/, "a blank line split the list in two");
  });
});

// The update dialog's "What's new" (summarizeChangelog) and these notes read a subject through one
// parser (main/services/commit-subject.ts). Run both over the same history: a `refactor!:` was in the
// notes and missing from the dialog, which is how a breaking release hid its breaking line.
describe("the notes and the update dialog agree on which subjects are shown", () => {
  const repo = buildRepo();
  after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  repo.git("tag", "parity-base");

  const subjects: string[] = [];
  const add = (prefix: string, n: number) => {
    const subject = `${prefix}: parity case ${n} end`;
    subjects.push(subject);
    repo.commit(`parity${n}`, subject);
  };
  let n = 0;
  const types = [...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch, ...COMMIT_TYPE_FILE.invisible, ...COMMIT_TYPE_FILE.legacy];
  for (const t of types) {
    add(t, n++);
    add(`${t}(patch)`, n++); // an established scope: a fix to it is not build-out
    add(`${t}(release)`, n++); // an internal scope
    add(`${t}!`, n++);
    add(`${t}(release)!`, n++);
  }
  repo.git("tag", "v9.0.0");
  // Few enough breaking subjects that the notes' bullet budget cuts none of them.
  const out = notesFor("9.0.0", "parity-base", repo.dir);
  const dialog = summarizeChangelog(subjects, 1000);

  it("every subject is shown by both or by neither", () => {
    const disagree = subjects.filter((subject) => {
      const text = subject.replace(/^[^:]+: /, "");
      return out.includes(text) !== dialog.some((line) => line.endsWith(text));
    });
    assert.deepEqual(disagree, []);
  });

  it("the comparison saw both a shown and a hidden subject", () => {
    assert.ok(subjects.some((s) => out.includes(s.replace(/^[^:]+: /, ""))));
    assert.ok(subjects.some((s) => !out.includes(s.replace(/^[^:]+: /, ""))));
  });
});
