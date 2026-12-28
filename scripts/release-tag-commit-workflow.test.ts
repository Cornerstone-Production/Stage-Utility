// release.yml publishes a release only when the tag on GitHub is still at the commit
// the release job pushed it at. Releases here are immutable, so the commit a tag is
// at when its release is created is the one the release is locked to for good; a
// tag moved in the minutes between the tag push and the create must not be
// published.
//
// Both halves run the steps' own shell on temporary repositories: the push step
// (whose `bump` output is the commit), with its push redirected to a local bare
// repository, and the create step, with `gh` and `node` stood in for and its
// origin a separate bare repository whose tag a test can move.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { testSigningKey } from "../main/services/fixtures/test-signing-key.js";
import { assertNoEscapes, git, gitEnv, gitRewrite, moveTag, pushedTag, signableTree, signedSet, StepJail } from "./release-tag-test-helpers.ts";

const KEY = testSigningKey();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = path.join(HERE, "..", ".github", "workflows", "release.yml");

interface Step {
  id?: string;
  name?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  outputs?: Record<string, string>;
  steps?: Step[];
}
const jobs = (parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, Job> }).jobs;
const push = jobs["release"]?.steps?.find((s) => s.id === "push");
const create = jobs["artifacts"]?.steps?.find((s) => s.name === "Create the release with its assets");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-tag-commit-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the release job hands over the commit it tagged", () => {
  const REPO = "owner/repo";
  const TOKEN = "x";

  const REMOTE = `https://x-access-token:${TOKEN}@github.com/${REPO}.git`;

  /**
   * The push step's shell in a repository on `beta`, in a jail: git for real (recorded),
   * `npm version` stood in for, nothing else on PATH. Its hard-coded GitHub URL is rewritten
   * to a bare `origin`, and git may reach local repositories only, so a step that pushes
   * anywhere else fails here rather than dialling GitHub. Returns every git call it made.
   */
  function runPush(beforePush: (origin: string) => void = () => undefined): { status: number | null; out: Record<string, string[]>; err: string; origin: string; base: string; calls: string[][] } {
    assert.ok(push?.run, "no push step");
    const tree = path.join(dir, "tree");
    const origin = path.join(dir, "origin.git");
    fs.mkdirSync(tree);
    for (const f of ["package.json", "package-lock.json"]) fs.writeFileSync(path.join(tree, f), '{"version":"1.2.2"}\n');
    git(tree, ["init", "-q", "-b", "beta"]);
    git(tree, ["add", "."]);
    git(tree, ["commit", "-q", "-m", "x"]);
    const base = git(tree, ["rev-parse", "HEAD"]);
    git(dir, ["clone", "-q", "--bare", tree, origin]);
    beforePush(origin);
    const jail = new StepJail({ real: ["git"], stubs: { npm: 'printf \'{"version":"%s"}\\n\' "$2" > package.json; printf \'{"version":"%s"}\\n\' "$2" > package-lock.json' } });
    try {
      const r = jail.run(push.run, {
        cwd: tree,
        name: push.name!,
        env: {
          V: "1.2.3",
          GH_TOKEN: TOKEN,
          GITHUB_REPOSITORY: REPO,
          GITHUB_REF_NAME: "beta",
          ...gitRewrite([[origin, REMOTE]]),
          GIT_CONFIG_COUNT: "3",
          GIT_CONFIG_KEY_1: "commit.gpgsign",
          GIT_CONFIG_VALUE_1: "false",
          GIT_CONFIG_KEY_2: "tag.gpgsign",
          GIT_CONFIG_VALUE_2: "false",
        },
      });
      const out: Record<string, string[]> = {};
      for (const line of r.outputs) {
        const [k, ...v] = line.split("=");
        (out[k] ??= []).push(v.join("="));
      }
      return { status: r.status, out, err: r.out, origin, base, calls: jail.calls().filter((c) => c[0] === "git") };
    } finally {
      jail.dispose();
    }
  }

  // A push made with the app's token starts workflows: the bump must say [skip ci]. The
  // branch moves fast-forward only and with its tag, in one push, to the token's URL.
  it("commits the bump once, [skip ci], and pushes it and its tag in one atomic, unforced push with the app token", () => {
    const r = runPush();
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.calls.filter((c) => c[1] === "push"), [["git", "push", "--atomic", REMOTE, "HEAD:beta", "v1.2.3"]]);
    // What reached the remote: one commit on the branch, the bump, with that message.
    assert.deepEqual(git(r.origin, ["log", "--format=%s", `${r.base}..refs/heads/beta`]).split("\n"), ["chore(release): v1.2.3 [skip ci]"]);
    assert.equal(git(r.origin, ["rev-parse", "refs/heads/beta^"]), r.base, "the bump is not a fast-forward of the branch");
  });

  it("writes bump=, the commit the pushed tag is at on the remote", () => {
    const r = runPush();
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.out["pushed"], ["true"]);
    const tagged = git(r.origin, ["rev-parse", "refs/tags/v1.2.3^{commit}"]);
    assert.match(tagged, /^[0-9a-f]{40}$/);
    assert.deepEqual(r.out["bump"], [tagged]);
    assert.equal(git(r.origin, ["rev-parse", "refs/heads/beta"]), tagged, "the bump commit is the branch tip it pushed");
  });

  it("writes no bump when the branch moved and the run stands down", () => {
    const r = runPush((origin) => {
      const other = path.join(dir, "other");
      git(dir, ["clone", "-q", origin, other]);
      git(other, ["commit", "-q", "--allow-empty", "-m", "merged meanwhile"]);
      git(other, ["push", "-q", "origin", "HEAD:beta"]);
    });
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.out["pushed"], ["false"]);
    assert.equal(r.out["bump"], undefined);
    assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/tags/v1.2.3"], { cwd: r.origin, env: gitEnv() }).status, 1, "no tag pushed");
  });

  /** Origin's beta tip and whether it has the tag, to compare before and after a push. */
  const originState = (origin: string) => ({
    beta: git(origin, ["rev-parse", "refs/heads/beta"]),
    tagged: spawnSync("git", ["rev-parse", "-q", "--verify", "refs/tags/v1.2.3"], { cwd: origin, env: gitEnv() }).status === 0,
  });

  it("pushes neither the bump nor the tag when the remote refuses the tag", () => {
    let before = { beta: "", tagged: false };
    const r = runPush((origin) => {
      // A tag ruleset, as the remote applies it: every tag update is refused.
      const hook = path.join(origin, "hooks", "update");
      fs.writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/tags/*) echo "tags are protected" >&2; exit 1 ;; esac\n', { mode: 0o755 });
      before = originState(origin);
    });
    assert.equal(r.status, 1, r.err);
    assert.deepEqual(originState(r.origin), before, "the branch moved without its tag");
    assert.equal(r.out["pushed"], undefined, "a refused tag must not read as a stand-down");
    assert.match(r.err, /::error::pushing the v1\.2\.3 bump to beta failed, and not because the branch moved/);
  });

  it("fails, pushing nothing, when the tag is already on the remote", () => {
    let before = { beta: "", tagged: false };
    const r = runPush((origin) => {
      git(origin, ["tag", "v1.2.3", "refs/heads/beta"]);
      before = originState(origin);
    });
    assert.equal(r.status, 1, r.err);
    assert.deepEqual(originState(r.origin), before);
    assert.equal(r.out["pushed"], undefined);
    assert.match(r.err, /v1\.2\.3 -> v1\.2\.3 \(already exists\)/);
  });

  it("hands bump to the create step as COMMIT, through the release job's outputs", () => {
    assert.equal(jobs["release"]?.outputs?.["commit"], "${{ steps.push.outputs.bump }}");
    assert.equal(create?.env?.["COMMIT"], "${{ needs.release.outputs.commit }}");
  });
});

describe("the create step publishes only a tag still where the release job pushed it", () => {
  /**
   * The create step's shell on a tagged tree with a bare origin, in a jail: git for real
   * (local repositories only), `gh` and `node` stood in for. What it said and whether it published.
   */
  function runCreate(commit: (tagged: string) => string, onOrigin: (origin: string, tree: string) => void = () => undefined) {
    assert.ok(create?.run, "no create step");
    const tree = path.join(dir, "tree");
    fs.mkdirSync(path.join(tree, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tree, "dist", "stage-utility-1.2.3-linux-x64.tar.gz"), "x");
    // What the choose step hands the create step.
    fs.writeFileSync(path.join(dir, "release-assets"), "dist/stage-utility-1.2.3-linux-x64.tar.gz\n");
    signableTree(tree, KEY);
    const { commit: tagged, origin } = pushedTag(tree);
    signedSet(tree, KEY, tagged);
    onOrigin(origin, tree);
    const script = create.run.replaceAll("/tmp/notes.md", path.join(dir, "notes.md"));
    const jail = new StepJail({ linked: ["git"], stubs: { gh: "exit 0", node: "exit 0" } });
    try {
      const r = jail.run(script, { cwd: tree, env: { GH_TOKEN: "x", V: "1.2.3", LAST: "v1.2.2", STABLE: "v1.2.0", PRE: "true", RUNNER_TEMP: dir, COMMIT: commit(tagged) }, name: create.name!, noBuild: true });
      const gh = jail.calls().filter((c) => c[0] === "gh");
      return { status: r.status, err: r.out, published: gh.some((c) => c[1] === "release" && c[2] === "create"), args: gh.flatMap((c) => c.slice(1)), tagged };
    } finally {
      jail.dispose();
    }
  }
  const MOVED = /::error title=Release commit::v1\.2\.3 is at (.+?) on GitHub, but the release job tagged ([0-9a-f]{40}), so v1\.2\.3 is not published/;

  it("publishes when the tag on GitHub is at the commit the release job tagged", () => {
    const r = runCreate((t) => t);
    assert.equal(r.status, 0, r.err);
    assert.ok(r.published, "gh release create ran");
    assert.doesNotMatch(r.err, /title=Release commit/);
  });

  // The check above reads the tag seconds before the create. Should it vanish in between,
  // gh would otherwise make a new tag at the default branch's head and lock the release to it.
  it("creates with --verify-tag, so gh never makes the tag itself", () => {
    const r = runCreate((t) => t);
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.args.slice(0, 4), ["release", "create", "v1.2.3", "--verify-tag"]);
  });

  it("publishes an annotated tag on GitHub that points at that commit", () => {
    const r = runCreate((t) => t, (origin) => git(origin, ["tag", "-f", "-a", "-m", "annotated", "v1.2.3", "v1.2.3^{commit}"]));
    assert.equal(r.status, 0, r.err);
    assert.ok(r.published);
  });

  it("refuses, and publishes nothing, when the tag moved on GitHub but not in this checkout", () => {
    let moved = "";
    const r = runCreate((t) => t, (origin) => {
      moved = moveTag(origin);
    });
    assert.equal(r.status, 1, r.err);
    assert.equal(r.published, false, "gh release create must not run");
    const m = MOVED.exec(r.err);
    assert.ok(m, r.err);
    assert.equal(m[1], moved);
    assert.equal(m[2], r.tagged);
  });

  it("refuses when the tag is not on GitHub at all", () => {
    const r = runCreate((t) => t, (origin) => git(origin, ["tag", "-d", "v1.2.3"]));
    assert.equal(r.status, 1, r.err);
    assert.equal(r.published, false);
    assert.equal(MOVED.exec(r.err)?.[1], "no commit");
  });

  it("refuses when GitHub cannot be read", () => {
    const r = runCreate((t) => t, (_origin, tree) => git(tree, ["remote", "set-url", "origin", path.join(dir, "nowhere.git")]));
    assert.equal(r.status, 1, r.err);
    assert.equal(r.published, false);
    assert.match(r.err, /::error title=Release commit::could not read v1\.2\.3 from GitHub, so it is not published/);
  });

  for (const [label, commit] of [
    ["no commit", () => ""],
    ["a short sha", (t: string) => t.slice(0, 12)],
    ["an upper-case sha", (t: string) => t.toUpperCase()],
    ["a sha with a character too many", (t: string) => `${t}0`],
    ["a sha with a second line", (t: string) => `${t}\nx`],
    ["a ref name", () => "v1.2.3"],
  ] as const) {
    it(`refuses, and publishes nothing, when the release job hands over ${label}`, () => {
      const r = runCreate(commit);
      assert.equal(r.status, 1, r.err);
      assert.equal(r.published, false);
      assert.match(r.err, /::error title=Release commit::the release job handed over '[^]*' as the commit it tagged, which is not a commit, so v1\.2\.3 cannot be checked and is not published/);
    });
  }
});

// The jail records what a step calls by name; it is not a sandbox. A command called by name
// that the test did not provide is not found, git refuses non-file transports, and what it
// cannot stop (a step that resets PATH, uses `command -p` or `env`, names a tool by its
// absolute path, sets GIT_ALLOW_PROTOCOL or opens /dev/tcp) is refused by reading the step
// before it runs.
describe("a jailed step", () => {
  it("fails, not found, on gh, npm or curl called by name when none was stood in for", () => {
    const jail = new StepJail({ real: ["git"] });
    try {
      for (const cmd of ["gh release create v1.2.3", "npm ci", "curl -fsS https://example.invalid/"]) {
        const r = jail.run(cmd, { cwd: dir });
        assert.equal(r.status, 127, `${cmd}: ${r.out}`);
        assert.match(r.out, new RegExp(`${cmd.split(" ")[0]}: command not found`));
      }
      assert.deepEqual(jail.calls(), [], "a command not provided was found");
    } finally {
      jail.dispose();
    }
  });

  it("refuses a non-file git transport by default", () => {
    const jail = new StepJail({ real: ["git"] });
    try {
      const r = jail.run("git ls-remote https://github.com/owner/repo.git", { cwd: dir });
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, /transport 'https' not allowed/);
    } finally {
      jail.dispose();
    }
  });

  // Each of these would run a real tool, or reach the network, unrecorded.
  for (const script of [
    "PATH=/usr/bin:/bin npm ci || true",
    "command -p npm run build || true",
    "/usr/local/bin/npm ci",
    "env PATH=/usr/bin npm ci",
    "env -i curl https://example.invalid/",
    "export PATH=/usr/bin",
    "exec 3<>/dev/tcp/example.invalid/80",
    "GIT_ALLOW_PROTOCOL=https git ls-remote https://example.invalid/x.git",
    'out=$(exec /usr/bin/curl -s https://example.invalid/)',
    "bash -c 'PATH=/bin curl https://example.invalid/'",
  ]) {
    it(`is refused before it runs: ${script}`, () => {
      const jail = new StepJail();
      try {
        assert.throws(() => jail.run(script, { cwd: dir, name: "a step" }), /a step: does what a jailed step may not/);
        assert.deepEqual(jail.calls(), [], "it ran");
      } finally {
        jail.dispose();
      }
    });
    it(`is not refused for the same words in a comment or a string: ${script}`, () => {
      assert.doesNotThrow(() => assertNoEscapes(`# ${script}\necho ${JSON.stringify(script)}`, { name: "a step" }));
    });
  }
});
