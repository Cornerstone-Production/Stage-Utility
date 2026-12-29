// The shared commit-type list, and the two places that run real code over it: the
// release level (release-level.sh) and the release workflow's version step. The
// other readers are tested beside their own code, each looping over this list.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { scratchDir } from "../main/services/fixtures/scratch-dir.js";
import COMMIT_TYPE_FILE from "../main/services/commit-types.json" with { type: "json" };
import INTERNAL_SCOPE_FILE from "../main/services/internal-scopes.json" with { type: "json" };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "release.yml");

// Each list EXACTLY, one type per line: adding a type is a deliberate act, and has
// to be declared here, where two branches adding different ones merge cleanly.
// oxfmt-ignore
const MINOR = [
  "feat",
];
// oxfmt-ignore
const PATCH = [
  "add",
  "fix",
  "perf",
  "polish",
];
// The types that add a capability, whatever their level: listed under New, never
// held back as beta-only.
// oxfmt-ignore
const CAPABILITY = [
  "add",
  "feat",
];
// oxfmt-ignore
const INVISIBLE = [
  "build",
  "chore",
  "ci",
  "docs",
  "refactor",
  "test",
];
// oxfmt-ignore
const LEGACY = [
  "style",
];

/** Every type that may carry a `!`: all but revert. */
const BREAKABLE = [...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch, ...COMMIT_TYPE_FILE.invisible];

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/**
 * A throwaway repository carrying the real release tooling, so the scripts run
 * against it as they run in the workflow: the level script, and the two JSON
 * files it reads relative to itself.
 */
function toolingRepo(version = "1.0.0") {
  // A space in the path, as a checkout under "Stage Utility" has: the override
  // reader finds its files from its own URL, which encodes the space. And reached through
  // a symlink, as a checkout may be: the reader is started by one path and is at another.
  const scratch = scratchDir();
  const dir = path.join(scratch, "commit types");
  fs.mkdirSync(path.join(scratch, "real checkout"));
  fs.symlinkSync(path.join(scratch, "real checkout"), dir, "dir");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: GIT_ENV }).trim();
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "main", "services"), { recursive: true });
  fs.copyFileSync(path.join(HERE, "release-level.sh"), path.join(dir, "scripts", "release-level.sh"));
  fs.chmodSync(path.join(dir, "scripts", "release-level.sh"), 0o755);
  // The override reader it runs, and what that imports.
  for (const f of ["release-overrides.ts", "is-main.ts", "release-pending.ts"]) {
    fs.copyFileSync(path.join(HERE, f), path.join(dir, "scripts", f));
  }
  for (const f of ["commit-types.json", "internal-scopes.json", "commit-subject.ts"]) {
    fs.copyFileSync(path.join(ROOT, "main", "services", f), path.join(dir, "main", "services", f));
  }
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: seed");

  return {
    dir,
    git,
    commit(subject: string) {
      git("commit", "-q", "--allow-empty", "-m", subject);
    },
    setVersion(v: string) {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: v }));
      git("add", "package.json");
      git("commit", "-q", "-m", `chore(release): v${v} [skip ci]`);
    },
    level(range: string) {
      return execFileSync("bash", [path.join(dir, "scripts", "release-level.sh"), range], {
        cwd: dir,
        encoding: "utf8",
        env: GIT_ENV,
      }).trim();
    },
    /** The same, survivable: a refused override is meant to exit non-zero. */
    runLevel(range: string) {
      const r = spawnSync("bash", [path.join(dir, "scripts", "release-level.sh"), range], {
        cwd: dir,
        encoding: "utf8",
        env: GIT_ENV,
      });
      return { status: r.status, stdout: (r.stdout ?? "").trim(), stderr: r.stderr ?? "" };
    },
    /** An override file for `version`, where release-overrides.ts reads it; null removes it. */
    setOverrides(version: string, body: unknown) {
      const at = path.join(dir, "docs", "release-notes", "overrides", `${version}.json`);
      if (body === null) return fs.rmSync(at, { force: true });
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, JSON.stringify(body));
    },
    head() {
      return git("rev-parse", "HEAD");
    },
  };
}

describe("main/services/commit-types.json", () => {
  it("lists the types by level, exactly", () => {
    assert.deepEqual(COMMIT_TYPE_FILE.minor, MINOR);
    assert.deepEqual(COMMIT_TYPE_FILE.patch, PATCH);
    assert.deepEqual(COMMIT_TYPE_FILE.capability, CAPABILITY);
    assert.deepEqual(COMMIT_TYPE_FILE.invisible, INVISIBLE);
    assert.deepEqual(COMMIT_TYPE_FILE.legacy, LEGACY);
    assert.deepEqual(COMMIT_TYPE_FILE.revert, ["revert"]);
  });

  it("keeps every list sorted", () => {
    for (const list of [COMMIT_TYPE_FILE.minor, COMMIT_TYPE_FILE.patch, COMMIT_TYPE_FILE.capability, COMMIT_TYPE_FILE.invisible, COMMIT_TYPE_FILE.legacy]) {
      assert.deepEqual(list, [...list].sort());
    }
  });

  it("a capability is a type that releases, at minor or patch", () => {
    const releasing = [...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch];
    for (const t of COMMIT_TYPE_FILE.capability) assert.ok(releasing.includes(t), t);
  });
});

describe("release-level.sh reads the levels from the shared list", () => {
  const repo = toolingRepo();

  /** The level of one commit on its own. */
  function levelOf(subject: string): string {
    repo.commit(subject);
    return repo.level("HEAD~1..HEAD");
  }

  const LEVELS: Array<[readonly string[], string]> = [
    [COMMIT_TYPE_FILE.minor, "minor"],
    [COMMIT_TYPE_FILE.patch, "patch"],
    [COMMIT_TYPE_FILE.invisible, "none"],
    [COMMIT_TYPE_FILE.legacy, "none"],
    [COMMIT_TYPE_FILE.revert, "none"],
  ];

  it("each type releases at the level the list gives it, scoped or not", () => {
    for (const [types, level] of LEVELS) {
      for (const t of types) {
        for (const subject of [`${t}: a change`, `${t}(x): a change`]) assert.equal(levelOf(subject), level, subject);
      }
    }
  });

  it("a breaking change of any type but revert is a major", () => {
    for (const t of BREAKABLE) {
      for (const subject of [`${t}!: a change`, `${t}(x)!: a change`]) assert.equal(levelOf(subject), "major", subject);
    }
    // A revert has no `!` form, and the lint rejects one: it must not read as major here.
    for (const t of COMMIT_TYPE_FILE.revert) {
      for (const subject of [`${t}!: a change`, `${t}(x)!: a change`]) assert.equal(levelOf(subject), "none", subject);
    }
  });

  it("a minor or patch type scoped to the release tooling releases nothing", () => {
    for (const scope of INTERNAL_SCOPE_FILE.scopes) {
      for (const t of [...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch]) {
        assert.equal(levelOf(`${t}(${scope}): machinery`), "none", `${t}(${scope})`);
      }
    }
  });

  it("an add is a patch: a small capability does not raise the release to a minor", () => {
    repo.commit("add(x): a small capability");
    repo.commit("fix(z): a bug");
    assert.equal(repo.level("HEAD~2..HEAD"), "patch");
  });

  it("a feat anywhere in the range keeps it a minor, whatever lands after", () => {
    repo.commit("feat(x): a capability");
    repo.commit("polish(y): spacing");
    repo.commit("fix(z): a bug");
    assert.equal(repo.level("HEAD~3..HEAD"), "minor");
    assert.equal(repo.level("HEAD~2..HEAD"), "patch");
  });

  it("a body breaks only by the footer, never by the phrase in prose", () => {
    const levelWithBody = (subject: string, body: string) => {
      repo.git("commit", "-q", "--allow-empty", "-m", subject, "-m", body);
      return repo.level("HEAD~1..HEAD");
    };
    for (const prose of [
      "Removes the old BREAKING CHANGE guard from the notes.",
      "BREAKING CHANGE without a colon is a sentence, not a footer.",
      "  BREAKING CHANGE: indented, so quoted rather than a footer.",
    ]) {
      assert.equal(levelWithBody("fix(x): a bug", prose), "patch", prose);
      assert.equal(levelWithBody("feat(x): a capability", prose), "minor", prose);
    }
    for (const footer of ["BREAKING CHANGE: slots.json from before this will not load", "BREAKING-CHANGE: slots.json from before this will not load"]) {
      assert.equal(levelWithBody("fix(x): a bug", `Why it breaks.\n\n${footer}`), "major", footer);
    }
  });
});

describe("an override's \"as\" counts a commit at a lower level", () => {
  const repo = toolingRepo();
  repo.git("tag", "v1.0.0");
  repo.commit("fix(x): a bug");
  const fix = repo.head();
  repo.commit("feat(servicecue): generate the publishing token");
  const feat = repo.head();
  repo.commit("polish(y): spacing");

  it("a feat re-typed as an add leaves the release a patch, and is a minor without it", () => {
    assert.equal(repo.level("v1.0.0..HEAD"), "minor");
    repo.setOverrides("1.0.1", [{ commit: feat.slice(0, 8), as: "add", reason: "too small to name a release after" }]);
    try {
      const r = repo.runLevel("v1.0.0..HEAD");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "patch");
      // Said on the release log, with the reason.
      assert.match(r.stderr, /counted as add: — too small to name a release after/);
    } finally {
      repo.setOverrides("1.0.1", null);
    }
  });

  it("an override for a commit outside the range changes nothing", () => {
    repo.setOverrides("1.0.1", [{ commit: feat.slice(0, 8), as: "add", reason: "an older release's file" }]);
    try {
      repo.commit("feat(z): a later feature");
      assert.equal(repo.level("HEAD~1..HEAD"), "minor");
    } finally {
      repo.setOverrides("1.0.1", null);
    }
  });

  it("an override that would raise a commit's level is refused, and the level fails", () => {
    repo.setOverrides("1.0.1", [{ commit: fix.slice(0, 8), as: "feat", reason: "trying to make it bigger" }]);
    try {
      const r = repo.runLevel("v1.0.0..HEAD");
      assert.notEqual(r.status, 0, `a raising override was applied: ${r.stdout}`);
      assert.match(r.stderr, /would raise "fix\(x\): a bug" from patch to minor/);
      assert.equal(r.stdout, "", "a level was printed after the refusal");
    } finally {
      repo.setOverrides("1.0.1", null);
    }
  });
});

/** The workflow's own "Decide the version" step, which this file runs as written. */
function decideVersionScript(): string {
  const wf = parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, { steps?: Array<{ id?: string; run?: string }> }> };
  for (const job of Object.values(wf.jobs)) {
    const step = job.steps?.find((s) => s.id === "version");
    if (step?.run) return step.run;
  }
  throw new Error("release.yml has no step with id: version");
}

describe("the release workflow's Decide-the-version step", () => {
  const script = decideVersionScript();

  function decide(repo: ReturnType<typeof toolingRepo>, branch: "beta" | "main") {
    const out = path.join(repo.dir, ".gh-output");
    const summary = path.join(repo.dir, ".gh-summary");
    fs.writeFileSync(out, "");
    fs.writeFileSync(summary, "");
    const r = spawnSync("bash", ["-e", "-c", script], {
      cwd: repo.dir,
      encoding: "utf8",
      env: { ...GIT_ENV, GITHUB_REF_NAME: branch, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const outputs = Object.fromEntries(
      fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    return { outputs, stdout: r.stdout, summary: fs.readFileSync(summary, "utf8") };
  }

  it("a polish alone on a stable release is a patch", () => {
    const repo = toolingRepo();
    repo.git("tag", "v1.0.0");
    repo.commit("polish(patch): more room between rack rows");
    assert.equal(decide(repo, "main").outputs["version"], "1.0.1");
    assert.equal(decide(repo, "beta").outputs["version"], "1.0.1-beta.1");
  });

  it("a feat is a minor, and a polish after it rides the same minor", () => {
    const repo = toolingRepo();
    repo.git("tag", "v1.0.0");
    repo.commit("polish(patch): more room between rack rows");
    repo.setVersion("1.0.1-beta.1");
    repo.git("tag", "v1.0.1-beta.1");

    repo.commit("feat(patch): a printable diagram");
    const feat = decide(repo, "beta");
    assert.equal(feat.outputs["version"], "1.1.0-beta.1");
    assert.equal(feat.outputs["level"], "minor");
    repo.setVersion("1.1.0-beta.1");
    repo.git("tag", "v1.1.0-beta.1");

    // The polish alone is patch-level news, but the pending release is still the
    // minor the feat opened — it must not pull the base back to a patch, and it
    // must not push it on to 1.2.0.
    repo.commit("polish(patch): the diagram legend sits closer to its title");
    const next = decide(repo, "beta");
    assert.equal(next.outputs["version"], "1.1.0-beta.2");
    assert.equal(next.outputs["level"], "minor");
    assert.equal(decide(repo, "main").outputs["version"], "1.1.0");
  });

  it("a polish scoped to the tooling stands down, and the run names the types that do release", () => {
    const repo = toolingRepo();
    repo.git("tag", "v1.0.0");
    repo.commit("polish(release): a nicer summary table");
    repo.commit("docs: a note");
    const r = decide(repo, "beta");
    assert.equal(r.outputs["skip"], "true");

    // The step spells the shared list out by hand, so what it printed has to agree.
    const tk = (t: string) => `\`${t}\``;
    const releasing = [...COMMIT_TYPE_FILE.minor, ...COMMIT_TYPE_FILE.patch];
    const quiet = [...COMMIT_TYPE_FILE.invisible, ...COMMIT_TYPE_FILE.revert].map(tk);
    assert.ok(r.summary.includes(`Only ${releasing.map(tk).join(", ")} or a breaking change trigger a release.`), r.summary);
    assert.ok(r.summary.includes(`${quiet.slice(0, -1).join(", ")} and ${quiet.at(-1)} do not, and`), r.summary);
    assert.ok(r.summary.includes(`neither does a ${releasing.map(tk).join("/")} scoped to the release tooling itself`), r.summary);
    assert.ok(r.stdout.includes(`none of them ${releasing.join("/")}.`), r.stdout);
  });

  describe("a beta release run and Decide the version agree on what is new", () => {
    it("a fix the stable release shipped before beta tagged it is not news once main is merged back", () => {
      const repo = toolingRepo("1.0.1-beta.1");
      repo.git("tag", "v1.0.1-beta.1");
      repo.git("checkout", "-q", "-b", "beta");
      repo.commit("fix: the clock keeps its zone");
      // The release PR ships it as stable before a beta release tags it.
      repo.git("checkout", "-q", "main");
      repo.git("merge", "-q", "--no-ff", "-m", "Merge beta", "beta");
      repo.setVersion("1.0.1");
      repo.git("tag", "v1.0.1");
      repo.git("checkout", "-q", "beta");
      repo.git("merge", "-q", "--no-ff", "-m", "Merge main into beta", "main");

      assert.equal(decide(repo, "beta").outputs["skip"], "true", "Decide stands down");
      assert.deepEqual(pending(repo), { release: "release=false", line: `[release] nothing new since v1.0.1` });
    });

    it("beta's head is not released again as a beta once a stable release has shipped it", () => {
      // The release PR merges while beta's head is still untagged, and a beta release
      // runs before main is merged back: a beta now would be 1.0.1-beta.2 after 1.0.1.
      const repo = toolingRepo("1.0.1-beta.1");
      repo.git("tag", "v1.0.1-beta.1");
      repo.git("checkout", "-q", "-b", "beta");
      repo.commit("fix: the clock keeps its zone");
      repo.git("checkout", "-q", "main");
      repo.git("merge", "-q", "--no-ff", "-m", "Merge beta", "beta");
      repo.setVersion("1.0.1");
      repo.git("tag", "v1.0.1");
      repo.git("checkout", "-q", "beta");
      assert.deepEqual(pending(repo), { release: "release=false", line: "[release] nothing new since v1.0.1-beta.1" });
    });

    it("a fix since the last tag is news to both", () => {
      const repo = toolingRepo("1.0.1-beta.1");
      repo.git("tag", "v1.0.1-beta.1");
      repo.git("checkout", "-q", "-b", "beta");
      repo.commit("fix: the clock keeps its zone");
      assert.equal(decide(repo, "beta").outputs["version"], "1.0.1-beta.2");
      assert.equal(pending(repo).release, "release=true");
    });
  });
});

/** Whether beta's head is news, asked as release.yml's target job asks it, its step run as written. */
function pending(repo: ReturnType<typeof toolingRepo>) {
  const wf = parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, { steps?: Array<{ id?: string; run?: string }> }> };
  const run = wf.jobs["target"]?.steps?.find((s) => s.id === "pending")?.run;
  assert.ok(run, "release.yml's target job has no step with id: pending");
  fs.copyFileSync(path.join(HERE, "release-pending.sh"), path.join(repo.dir, "scripts", "release-pending.sh"));
  fs.chmodSync(path.join(repo.dir, "scripts", "release-pending.sh"), 0o755);
  repo.git("checkout", "-q", "beta");
  const out = path.join(repo.dir, ".pending-output");
  fs.writeFileSync(out, "");
  const r = spawnSync("bash", ["-c", run], { cwd: repo.dir, encoding: "utf8", env: { ...GIT_ENV, GITHUB_OUTPUT: out } });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return { release: fs.readFileSync(out, "utf8").trim(), line: r.stdout.split("\n")[0] };
}
