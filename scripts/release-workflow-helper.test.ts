// The release workflow's Mac output helper jobs.
//
// They must be harmless until the helper exists. Merging the workflow before
// helper/macos/build-app.sh is in the tree has to leave a release exactly as it
// was: the macOS job SKIPPED, nothing waiting on it, the release created as ever.
//
// The workflow is parsed, not searched. The `if` is evaluated against each state
// the gate can be in, and the gate's own shell is run against a tree with and
// without the script, so a gate that no longer looks at the file goes red.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { testSigningKey } from "../main/services/fixtures/test-signing-key.js";
import { isRecord } from "../main/types/is-record.ts";
import { assertNoEscapes, evaluate, git, gitRewrite, pushedTag, runJailed, shellCommands, signableTree, signedSet, StepJail, stepEnv } from "./release-tag-test-helpers.ts";

const KEY = testSigningKey();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = path.join(HERE, "..", ".github", "workflows", "release.yml");
const HELPER_ARCH = "./.github/actions/helper-arch";
/** The artifacts job's step that publishes the release, by its exact name. */
const CREATE = "Create the release with its assets";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  "continue-on-error"?: boolean;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  strategy?: { matrix?: Record<string, unknown> };
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  outputs?: Record<string, string>;
  permissions?: Record<string, string> | string;
  environment?: string;
  env?: Record<string, string>;
  steps?: Step[];
}
const doc = parse(fs.readFileSync(WORKFLOW, "utf8")) as { on?: { push?: { branches?: string[] } }; jobs: Record<string, Job> };
const jobs = doc.jobs;
// The one architecture's build, shared by the helper job and its Intel fallback.
const action = parse(fs.readFileSync(path.join(HERE, "..", HELPER_ARCH, "action.yml"), "utf8")) as { runs: { using?: string; steps: Step[] } };
const actionSteps = action.runs.steps;
const actionBuild = actionSteps.find((st) => st.name === "Build and package the architecture");
type ArchBuild = { arch: string; uploaded: { status: number | null; out: string; files: string[] }; codesign: string[][]; out: string; temp: string };
let archBuildsRun: ArchBuild[] | undefined;
/**
 * The action's build step's own shell, for both architectures one after the other in one
 * tree, as the helper job runs them, in a StepJail with the tools a Mac has stood in for.
 * Returns, per architecture, what it left in the upload directory and every codesign call
 * it made. Run once, for the two tests that read it.
 */
function runArchBuilds(): ArchBuild[] {
  if (archBuildsRun) return archBuildsRun;
  assert.ok(actionBuild?.run, "the action has no build step");
  const upload = actionSteps.find((st) => st.uses?.startsWith("actions/upload-artifact@"));
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-helper-arch-"));
  const jail = new StepJail({
    stubs: {
      lipo: 'cat "$2"',
      PlistBuddy: 'echo "$V"',
      codesign: "exit 0",
      shasum: "exit 0",
      // ditto -c -k --keepParent <app> <zip>, or ditto -x -k <zip> <dir>
      ditto: 'if [ "$1" = -c ]; then echo zip > "$5"; else mkdir -p "$4"; fi',
    },
  });
  try {
    jail.file(tree, "helper/macos/build-app.sh", 'mkdir -p "$OUT/StageUtilityOutput.app/Contents/MacOS"; echo "$2" > "$OUT/StageUtilityOutput.app/Contents/MacOS/StageUtilityOutput"');
    // The one absolute path in the step (allowed by name in ESCAPES_ALLOWED), stood in for like the rest.
    assertNoEscapes(actionBuild.run, { name: actionBuild.name! });
    const script = actionBuild.run.replaceAll("/usr/libexec/PlistBuddy", "PlistBuddy");
    const temp = path.join(tree, "tmp");
    archBuildsRun = ["arm64", "x86_64"].map((arch) => {
      const before = jail.calls().length;
      const r = jail.run(script, { cwd: tree, env: { RUNNER_TEMP: temp, ARCH: arch, V: "1.2.3" }, name: actionBuild.name! });
      const dir = path.join(tree, String(upload?.with?.["path"]).replace("${{ inputs.arch }}", arch));
      const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
      const codesign = jail.calls().slice(before).filter((c) => c[0] === "codesign").map((c) => c.slice(1));
      return { arch, uploaded: { status: r.status, out: r.out, files }, codesign, out: path.join(temp, `helper-${arch}`), temp };
    });
    return archBuildsRun;
  } finally {
    jail.dispose();
    fs.rmSync(tree, { recursive: true, force: true });
  }
}
/** A job's per-architecture build steps, as `arch` per step. */
const archBuilds = (j: Job): { step: Step; arch: string }[] =>
  (j.steps ?? []).filter((st) => st.uses?.startsWith(HELPER_ARCH)).map((step) => ({ step, arch: String(step.with?.["arch"]) }));
const needsOf = (j: Job): string[] => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);
/**
 * The subcommand of every git call in a step's shell, read as the shell splits it
 * (shellCommands: quotes joined and dropped, comments out, `$(` and backticks starting a
 * command): `git push`, `git "push"`, `git -c user.name="A B" push` and `"$(git -C dir
 * push)"` are all "push". For the one property here that is read rather than run.
 */
function gitSubcommands(run: string): string[] {
  const found: string[] = [];
  for (const words of shellCommands(run)) {
    let at = words.findIndex((w) => !/^(!|if|then|elif|else|do|while|until|[A-Za-z_][A-Za-z0-9_]*=.*)$/.test(w));
    if (at < 0 || words[at] !== "git") continue;
    at++;
    while (at < words.length && words[at]!.startsWith("-")) at += ["-c", "-C"].includes(words[at]!) ? 2 : 1;
    if (at < words.length) found.push(words[at]!);
  }
  return found;
}
/**
 * Every secret a part of the workflow names, one entry per mention, sorted. Any `secrets`
 * not followed by `.NAME` (`secrets['X']`, `toJSON(secrets)`, a job's `secrets: inherit`)
 * is an entry of its own, so it cannot hide every secret behind one word. The whole text
 * is searched, prose included: a false red is a comment to reword, a false green a leak.
 */
const secretsIn = (value: unknown): string[] =>
  [...JSON.stringify(value).matchAll(/\bsecrets\b(?:\.([A-Za-z_][A-Za-z0-9_]*)\b)?/g)].map((m) => m[1] ?? "secrets, not by name").sort();

describe("the helper job is gated on the build script being in the tree", () => {
  const helper = jobs["helper"];
  const gate = jobs["helper-gate"];

  it("exists, on a macOS runner new enough for the helper, with a bounded run", () => {
    assert.ok(helper, "no helper job");
    assert.match(String(helper["runs-on"]), /^macos-(\d+)$/);
    assert.ok(Number(String(helper["runs-on"]).split("-")[1]) >= 14, "the helper needs macOS 14 or later to build");
    assert.ok(typeof helper["timeout-minutes"] === "number" && helper["timeout-minutes"] <= 90, "an unbounded macOS job would hold the release");
  });

  it("is skipped unless the gate found the script, and only for a published tag", () => {
    assert.ok(helper.if);
    assert.ok(helper.if.split("&&").map((c) => c.replace(/[${}\s]/g, "")).includes("always()"), "without always() a skipped gate would skip the helper by default, and so would a failed release step");
    const run = (published: string, present: string) => evaluate(helper.if as string, { published, present });
    assert.equal(run("true", "true"), true, "published and present: build");
    assert.equal(run("true", "false"), false, "no build script: SKIPPED");
    assert.equal(run("true", ""), false, "a gate that produced nothing is not a yes");
    assert.equal(run("false", "true"), false, "a run that stood down builds nothing");
    assert.equal(run("", "true"), false);
  });

  it("waits for the gate, and the gate for the release", () => {
    assert.ok(needsOf(helper).includes("helper-gate"));
    assert.ok(needsOf(helper).includes("release"));
    assert.deepEqual(needsOf(gate), ["release"]);
  });

  it("gets its answer from a step that tests for helper/macos/build-app.sh", () => {
    assert.equal(gate.outputs?.["present"], "${{ steps.probe.outputs.present }}");
    const probe = gate.steps?.find((s) => s.id === "probe");
    assert.ok(probe?.run, "the gate has no probe step");
    // The probe's own shell, run on a tree with and without the script. The
    // version reaches it through the step's env, as it does on a runner.
    assert.equal(probe.env?.["V"], "${{ needs.release.outputs.version }}");
    const script = probe.run;
    for (const [withScript, expected] of [[true, "true"], [false, "false"]] as const) {
      const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-gate-"));
      try {
        if (withScript) {
          fs.mkdirSync(path.join(tree, "helper", "macos"), { recursive: true });
          fs.writeFileSync(path.join(tree, "helper", "macos", "build-app.sh"), "#!/bin/sh\n");
        }
        const out = path.join(tree, "output");
        fs.writeFileSync(out, "");
        const r = runJailed(script, { cwd: tree, env: { GITHUB_OUTPUT: out, V: "1.2.3" }, name: probe.name! });
        assert.equal(r.status, 0, r.out);
        assert.equal(fs.readFileSync(out, "utf8").trim(), `present=${expected}`, `with${withScript ? "" : "out"} the script`);
      } finally {
        fs.rmSync(tree, { recursive: true, force: true });
      }
    }
  });

  it("builds both architectures on the one runner, each through the shared action, neither stopping the other", () => {
    assert.equal(helper.strategy, undefined, "a matrix asks GitHub for a Mac per architecture");
    const builds = archBuilds(helper);
    assert.deepEqual(builds.map((b) => b.arch), ["arm64", "x86_64"]);
    for (const { step, arch } of builds) {
      assert.equal(step.id, arch);
      assert.equal(step["continue-on-error"], true, `a failed ${arch} build would skip the other`);
      assert.equal(step.if, undefined, `${arch} is not always built`);
      assert.equal(step.with?.["version"], "${{ needs.release.outputs.version }}");
      assert.equal(step.with?.["xcode"], "${{ steps.toolchain.outputs.xcode }}");
    }
  });

  it("is a composite action that builds through build-app.sh --arch and uploads only its own architecture's directory", () => {
    assert.equal(action.runs.using, "composite");
    assert.ok(actionBuild?.run, "the action has no build step");
    assert.equal(actionBuild.shell, "bash");
    assert.equal(actionBuild.env?.["ARCH"], "${{ inputs.arch }}");
    assert.equal(actionBuild.env?.["V"], "${{ inputs.version }}");
    const upload = actionSteps.find((st) => st.uses?.startsWith("actions/upload-artifact@"));
    assert.ok(upload, "the action uploads nothing");
    assert.equal(actionSteps.at(-1), upload, "the upload is not the last step, so a failed check can still ship");
    assert.equal(upload.with?.["name"], "output-helper-${{ inputs.arch }}");
    for (const { arch, uploaded } of runArchBuilds()) {
      assert.equal(uploaded.status, 0, uploaded.out);
      assert.deepEqual(uploaded.files, [`StageUtilityOutput-${arch}.zip`], `the ${arch} artifact would carry another architecture's file`);
    }
  });

  it("caches only the compiled CEF wrapper and the build tools, per architecture and runner, keyed on what builds them", () => {
    const cache = actionSteps.find((s) => s.uses?.startsWith("actions/cache/restore@"));
    assert.ok(cache, "no cache restore step");
    assert.match(cache.uses!, /^actions\/cache\/restore@[0-9a-f]{40}$/, "pinned to a commit");
    const paths = String(cache.with?.["path"]).trim().split("\n").map((l) => l.trim()).sort();
    // Not helper/macos/.cef: CEF itself is downloaded and checksum-checked every run.
    assert.deepEqual(paths, ["helper/macos/.cef-build/${{ inputs.arch }}", "helper/macos/.tools"]);
    const key = String(cache.with?.["key"]);
    const restoreKeys = String(cache.with?.["restore-keys"]);
    // runner.arch: the Intel fallback must not restore a venv or CMake cache made on Apple silicon.
    // inputs.xcode: ninja does not notice a new compiler, so objects built by another Xcode must not be restored.
    for (const part of ["${{ inputs.arch }}", "${{ runner.arch }}", "${{ inputs.xcode }}", "helper/macos/cef.json", "helper/macos/build-tools.txt", "helper/macos/CEFHost/**"]) assert.ok(key.includes(part), `the key does not depend on ${part}`);
    for (const part of ["${{ inputs.arch }}", "${{ runner.arch }}", "${{ inputs.xcode }}"]) assert.ok(restoreKeys.includes(part), `restore-keys can restore a cache made without regard to ${part}`);
    assert.ok(actionSteps.indexOf(cache) < actionSteps.indexOf(actionBuild!), "restored before the build");
    // Each job selects Xcode and reads its version before it builds: the step's own shell,
    // with the selected Xcode's `xcodebuild -version` stood in for.
    for (const job of [helper, jobs["helper-fallback"]]) {
      const steps = job.steps ?? [];
      const toolchain = steps.find((s) => s.id === "toolchain");
      assert.ok(toolchain?.run, "no step reads the Xcode version");
      const jail = new StepJail({ stubs: { xcodebuild: '[ "$*" = -version ] || exit 2; printf "Xcode 16.4\\nBuild version 16F6\\n"' } });
      try {
        const r = jail.run(toolchain.run, { cwd: jail.dir, name: toolchain.name! });
        assert.equal(r.status, 0, r.out);
        assert.deepEqual(r.outputs, ["xcode=Xcode-16.4-Build-version-16F6"], "the cache key is not the selected Xcode's version");
        assert.deepEqual(jail.calls().filter((c) => c[0] === "xcodebuild"), [["xcodebuild", "-version"]]);
      } finally {
        jail.dispose();
      }
      const selectXcode = steps.findIndex((s) => s.uses?.endsWith("/.github/actions/select-xcode"));
      assert.ok(selectXcode >= 0 && selectXcode < steps.indexOf(toolchain!), "the version is read before Xcode is selected");
      for (const { step } of archBuilds(job)) assert.ok(steps.indexOf(toolchain!) < steps.indexOf(step), "built before the version is read");
    }
  });

  it("saves the CEF wrapper under the key it restored, after the build", () => {
    const restore = actionSteps.find((s) => s.uses?.startsWith("actions/cache/restore@"));
    const save = actionSteps.find((s) => s.uses?.startsWith("actions/cache/save@"));
    assert.ok(restore && save, "the cache is not split into a restore and a save");
    assert.match(save.uses!, /^actions\/cache\/save@[0-9a-f]{40}$/, "pinned to a commit");
    assert.equal(String(save.with?.["key"]), `\${{ steps.${restore.id}.outputs.cache-primary-key }}`, "the save does not use the restore's key");
    assert.deepEqual(String(save.with?.["path"]).trim(), String(restore.with?.["path"]).trim(), "the save and the restore name different paths");
    assert.ok(actionSteps.indexOf(save) > actionSteps.indexOf(actionBuild!), "saved before the build");
  });

  it("ends failed, naming it, when either architecture did not build, though each step stays green", () => {
    for (const job of [helper, jobs["helper-fallback"]]) {
      const steps = job.steps ?? [];
      const last = steps.at(-1);
      assert.equal(last?.name, "Fail when an architecture did not build");
      assert.equal(last.if, undefined);
      // Every build step's outcome reaches it.
      assert.deepEqual(last.env?.["OUTCOMES"], archBuilds(job).map(({ arch }) => `${arch}=\${{ steps.${arch}.outcome }}`).join(" "));
      const run = (OUTCOMES: string) => runJailed(last.run!, { cwd: os.tmpdir(), env: { OUTCOMES }, name: last.name! });
      const failed = run("arm64=success x86_64=failure");
      assert.equal(failed.status, 1, "a failed x86_64 build left the job green");
      assert.match(failed.out, /::error title=Mac output helper::the x86_64 build did not succeed/);
      assert.equal(run("arm64=cancelled x86_64=success").status, 1);
      assert.equal(run("arm64=success x86_64=success").status, 0);
      // The fallback skips what the helper job built.
      assert.equal(run("arm64=success x86_64=skipped").status, 0);
    }
  });
});

describe("the Intel fallback builds what the helper job did not", () => {
  const fallback = jobs["helper-fallback"];

  it("runs on GitHub's Intel Mac runner, a pool of its own, bounded", () => {
    assert.ok(fallback, "no helper-fallback job");
    assert.equal(fallback["runs-on"], "macos-15-intel");
    assert.ok(typeof fallback["timeout-minutes"] === "number" && fallback["timeout-minutes"] <= 90);
  });

  it("runs when the helper job did not succeed, for a published tag with the helper", () => {
    assert.deepEqual(needsOf(fallback).sort(), ["helper", "helper-gate", "release"]);
    // always(), not !cancelled(): a helper job GitHub cancelled for want of a runner is the case this job is for.
    assert.ok((fallback.if as string).split("&&").map((c) => c.replace(/[${}\s]/g, "")).includes("always()"), "a starved helper job could skip the fallback with it");
    const run = (helperResult: string, published = "true", present = "true") => evaluate(fallback.if as string, { published, present, helperResult });
    assert.equal(run("success"), false, "built again what the helper job built");
    for (const r of ["failure", "cancelled", "skipped"]) assert.equal(run(r), true, `the helper job ${r} and nothing builds`);
    assert.equal(run("failure", "false"), false, "a stand-down builds nothing");
    assert.equal(run("failure", "true", "false"), false, "a tree without the helper builds nothing");
  });

  it("builds each architecture with no zip from the helper job, and only those", () => {
    const steps = fallback.steps ?? [];
    const fetch = steps.find((st) => st.uses?.startsWith("actions/download-artifact@"));
    const probe = steps.find((st) => st.id === "missing");
    assert.ok(fetch && probe?.run, "the fallback does not look at what was uploaded");
    assert.ok(steps.indexOf(fetch) < steps.indexOf(probe));
    // Every name the action uploads matches the pattern.
    const glob = new RegExp(`^${String(fetch.with?.["pattern"]).replace(/\*/g, ".*")}$`);
    for (const arch of ["arm64", "x86_64"]) assert.match(`output-helper-${arch}`, glob);
    assert.equal(fetch.with?.["merge-multiple"], true);
    const builds = archBuilds(fallback);
    assert.deepEqual(builds.map((b) => b.arch), archBuilds(jobs["helper"]).map((b) => b.arch));
    for (const { step, arch } of builds) {
      assert.equal(step.if, `steps.missing.outputs.${arch} == 'true'`);
      assert.equal(step["continue-on-error"], true);
    }
    // The probe's own shell, with only x86_64 downloaded.
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-fallback-"));
    try {
      const dir = path.join(tree, String(fetch.with?.["path"]));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "StageUtilityOutput-x86_64.zip"), "x");
      const out = path.join(tree, "out");
      fs.writeFileSync(out, "");
      const r = runJailed(probe.run, { cwd: tree, env: { GITHUB_OUTPUT: out, ARCHES: String(fallback.env?.["ARCHES"]) }, name: probe.name! });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(fs.readFileSync(out, "utf8").trim().split("\n").sort(), ["arm64=true", "x86_64=false"]);
      assert.match(r.out, /\[release\] building arm64 on the Intel fallback/);
      assert.equal(fs.existsSync(dir), false, "the downloaded zips are left where a build could pick them up");
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });

  it("is waited for by the jobs that sign and publish the zips", () => {
    for (const name of ["sign", "artifacts"]) assert.ok(needsOf(jobs[name]).includes("helper-fallback"), `${name} can run before the fallback's zip exists`);
  });
});

describe("the release itself is unchanged by the helper", () => {
  const artifacts = jobs["artifacts"];

  it("still creates the release whatever the helper does", () => {
    assert.ok(needsOf(artifacts).includes("release"));
    assert.ok(needsOf(artifacts).includes("helper"));
    // A skipped, failed or cancelled helper must not stop the archives. That is
    // what always() does; evaluate() treats it as true, so it has to be there.
    assert.ok((artifacts.if as string).split("&&").map((c) => c.replace(/[${}\s]/g, "")).includes("always()"), "artifacts must run whatever the helper did");
    const run = (published: string, present: string) => evaluate(artifacts.if as string, { published, present });
    assert.equal(run("true", "false"), true);
    assert.equal(run("true", "true"), true);
    assert.equal(run("false", "false"), false, "a stand-down still builds nothing");
  });

  // How it pushes (one atomic, fast-forward-only push of the bump and its tag, to the
  // app token's URL) is the push step's own shell, run in release-tag-commit-workflow.test.ts.
  it("the release job does not wait on the macOS build, and keeps its own gates", () => {
    assert.deepEqual(needsOf(jobs["release"]).sort(), ["target", "verify-checks", "verify-tests"]);
  });

  it("keeps no credential after checkout, and hands the token to the push step alone", () => {
    const steps = jobs["release"].steps ?? [];
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    assert.equal(checkout?.with?.["persist-credentials"], false, "the checkout keeps the token in git config");
    // The only step in the job that runs `git push` is the one given the token. Read, not
    // run: the job's other steps write statuses and decide the version, and running every
    // one of them is a second copy of the release job. So the read is of what git is told
    // to do, whatever options come before the subcommand, with comments taken out.
    const pushers = steps.filter((s) => gitSubcommands(s.run ?? "").includes("push"));
    assert.deepEqual(pushers.map((s) => s.id), ["push"]);
    assert.equal(pushers[0]?.env?.["GH_TOKEN"], "${{ steps.app-token.outputs.token }}");
  });

  // Where beta and main have a ruleset it can admit the release app, and
  // GITHUB_TOKEN cannot be put on its bypass list; the app's token works either way.
  it("pushes with the release app's token, minted just before the push, and the job's own token cannot write", () => {
    const steps = jobs["release"].steps ?? [];
    assert.deepEqual(jobs["release"].permissions, { contents: "read", statuses: "write" });
    assert.equal(jobs["release"].environment, "release", "the app's key is an environment secret whose branch policy is beta and main");
    const mint = steps.findIndex((s) => s.id === "app-token");
    const push = steps.findIndex((s) => s.id === "push");
    assert.equal(mint, push - 1, "the token is minted in the step right before the push");
    const step = steps[mint];
    assert.match(step?.uses ?? "", /^actions\/create-github-app-token@[0-9a-f]{40}$/);
    assert.equal(step?.if, steps[push]?.if, "minted on exactly the runs that push");
    assert.deepEqual(step?.with, {
      "client-id": "${{ vars.RELEASE_APP_CLIENT_ID }}",
      "private-key": "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
      "permission-contents": "write",
    });
    const holders = Object.entries(jobs).flatMap(([job, j]) =>
      (j.steps ?? []).filter((s) => JSON.stringify(s).includes("secrets.RELEASE_APP_PRIVATE_KEY")).map((s) => `${job}: ${s.name}`));
    assert.deepEqual(holders, ["release: Mint the release app token"]);
  });

  // An app-token push starts workflows, which a GITHUB_TOKEN push never did.
  it("pushes nothing that starts a workflow: no push trigger matches the tag", () => {
    // The bump's own message is the push step's shell, run in release-tag-commit-workflow.test.ts.
    // A push trigger with no branches filter (or with a tags filter) matches a
    // tag push, and path filters are not evaluated for tags.
    const dir = path.dirname(WORKFLOW);
    const onTags = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().filter((f) => {
      const on = (parse(fs.readFileSync(path.join(dir, f), "utf8")) as { on?: unknown }).on;
      if (on === "push" || (Array.isArray(on) && on.includes("push"))) return true;
      const trigger = (on as Record<string, Record<string, unknown> | null> | undefined)?.["push"];
      if (trigger === undefined) return false;
      return trigger === null || !("branches" in trigger) || "tags" in trigger;
    });
    assert.deepEqual(onTags, []);
  });

  it("downloads every architecture that built, even when the other did not, by a pattern that matches each name", () => {
    const upload = actionSteps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    assert.ok(upload, "upload step missing");
    const names = archBuilds(jobs["helper"]).map(({ arch }) => String(upload.with?.["name"]).replace("${{ inputs.arch }}", arch));
    assert.deepEqual(names, ["output-helper-arm64", "output-helper-x86_64"]);
    for (const job of ["sign", "artifacts"]) {
      const download = jobs[job].steps?.find((s) => s.name === "Fetch the Mac output helper");
      assert.ok(download, `${job} does not fetch the helper`);
      const glob = new RegExp(`^${String(download.with?.["pattern"]).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      for (const n of names) assert.match(n, glob, `${job}'s pattern misses ${n}`);
      assert.equal(download.with?.["merge-multiple"], true, `${job} would put each zip in a folder of its own`);
      // Gating on a job's result dropped arm64's good zip from v1.29.1-beta.5 because
      // x86_64 never got a runner; and a zip can come from either the helper job or its fallback.
      assert.equal(download.if, undefined, `${job} fetches the helper only when every architecture built`);
    }
  });
});

describe("the helper's download reaches the release", () => {
  const artifacts = jobs["artifacts"];
  const download = artifacts.steps?.find((st) => st.name === "Fetch the Mac output helper");
  const create = artifacts.steps?.find((st) => st.name === CREATE);
  const choose = artifacts.steps?.find((st) => st.name === "Choose the release's assets");

  /**
   * The choose and create steps' own shells, run in a jail on a temp tree: git and openssl
   * for real, `gh` and `node` stood in for, nothing else. `edit` rewrites the list the choose
   * step hands on before the create step reads it. Returns every gh call the create made.
   */
  function runCreate(
    populate: (tree: string) => void,
    { pre = "true", latest = "", edit, gh = "exit 0" }: { pre?: string; latest?: string; edit?: (assets: string[]) => string[]; gh?: string } = {},
  ): { status: number | null; err: string; attached: string[]; args: string[]; gh: string[][]; notes: string } {
    assert.ok(create?.run, "no create step");
    assert.ok(choose?.run, "no step chooses the assets");
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-create-"));
    const jail = new StepJail({ linked: ["git", "openssl"], stubs: { gh, node: "exit 0" } });
    try {
      fs.mkdirSync(path.join(tree, "dist"));
      for (const n of ["stage-utility-1.2.3-linux-x64.tar.gz", "stage-utility-1.2.3-darwin-arm64.tar.gz"]) fs.writeFileSync(path.join(tree, "dist", n), "x");
      populate(tree);
      signableTree(tree, KEY);
      // The create step checks the tag on GitHub; here it is where the release job pushed it.
      const { commit } = pushedTag(tree);
      // A whole signature set (scripts/release-signing-workflow.test.ts covers the rest).
      signedSet(tree, KEY, commit);
      // The step writes its notes to /tmp/notes.md; keep that inside the temp tree.
      const notes = path.join(tree, "notes.md");
      const script = create.run!.replaceAll("/tmp/notes.md", notes);
      const env = { GH_TOKEN: "x", V: "1.2.3", LAST: "v1.2.2", STABLE: "v1.2.0", PRE: pre, LATEST: latest, RUNNER_TEMP: tree, COMMIT: commit };
      const chosen = jail.run(choose.run!, { cwd: tree, env, name: choose.name!, noBuild: true });
      assert.equal(chosen.status, 0, chosen.out);
      if (edit) {
        const list = path.join(tree, "release-assets");
        fs.writeFileSync(list, edit(fs.readFileSync(list, "utf8").split("\n").filter(Boolean)).map((a) => `${a}\n`).join(""));
      }
      const r = jail.run(script, { cwd: tree, env, name: CREATE, noBuild: true });
      const gh = jail.calls().filter((c) => c[0] === "gh");
      const args = gh.flatMap((c) => c.slice(1));
      return { status: r.status, err: r.out, attached: args.filter((a) => !a.startsWith("-") && /\.(tar\.gz|zip|sha256)$/.test(a)).sort(), args, gh, notes };
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
      jail.dispose();
    }
  }

  const HELPER_FILES = ["StageUtilityOutput-arm64.zip", "StageUtilityOutput-x86_64.zip"];
  const STRAY_FILES = ["StageUtilityOutput-arm64.zip.sha256", "StageUtilityOutput-x86_64.zip.sha256", "Other.zip"];
  const TARBALLS = ["dist/stage-utility-1.2.3-darwin-arm64.tar.gz", "dist/stage-utility-1.2.3-linux-x64.tar.gz"];

  it("attaches the zips the download step puts down, wherever that step is told to put them", () => {
    const dir = String(download?.with?.["path"]);
    assert.ok(dir && dir !== "undefined", "the download step has no path");
    const r = runCreate((tree) => {
      fs.mkdirSync(path.join(tree, dir), { recursive: true });
      for (const n of HELPER_FILES) fs.writeFileSync(path.join(tree, dir, n), "x");
      // Whatever else lands beside them is not published: the old checksum files, or a stray zip.
      for (const n of STRAY_FILES) fs.writeFileSync(path.join(tree, dir, n), "x");
    });
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.attached, [...TARBALLS, ...HELPER_FILES.map((n) => `${dir}/${n}`)].sort());
  });

  it("still creates the release, with the archives only, when there is no helper download", () => {
    const r = runCreate(() => undefined);
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.attached, TARBALLS);
  });

  // A published release cannot be added to, and the completeness check vets the list the
  // choose step wrote: the create attaches that list, exactly, in its one gh call.
  it("makes one gh call, the create, attaching exactly the list the check was given", () => {
    const dir = String(download?.with?.["path"]);
    // Not what is on disk: one archive taken off the list after the choice, as a check would see it.
    const dropped = "dist/stage-utility-1.2.3-darwin-arm64.tar.gz";
    let given: string[] = [];
    const r = runCreate(
      (tree) => {
        fs.mkdirSync(path.join(tree, dir), { recursive: true });
        for (const n of HELPER_FILES) fs.writeFileSync(path.join(tree, dir, n), "x");
      },
      { edit: (list) => (given = list.filter((a) => a !== dropped)) },
    );
    assert.equal(r.status, 0, r.err);
    assert.ok(given.includes(`${dir}/${HELPER_FILES[0]}`) && !given.includes(dropped), given.join(" "));
    assert.deepEqual(r.gh, [["gh", "release", "create", "v1.2.3", "--verify-tag", "--title", "v1.2.3", "--notes-file", r.notes, "--prerelease", ...given]]);
  });

  // A create GitHub refuses is a release that does not exist: the step fails, so the job
  // stops there and nothing after it (the tap) runs for a release that is not out.
  it("fails when gh release create fails, and no later step of the job runs after it", () => {
    const r = runCreate(() => undefined, { gh: '[ "$1 $2" = "release create" ] && { echo "HTTP 422: Validation Failed" >&2; exit 1; }; exit 0' });
    assert.notEqual(r.status, 0, `a failed create read as published: ${r.err}`);
    assert.doesNotMatch(r.err, /published v1\.2\.3/);
    assert.equal(r.gh.length, 1, "the create was not the call that failed");
    const steps = artifacts.steps ?? [];
    const later = steps.slice(steps.findIndex((st) => st.name === CREATE) + 1);
    assert.deepEqual(later.map((st) => st.name), ["Update the Homebrew tap"]);
    for (const st of later) assert.doesNotMatch(st.if ?? "", /\b(always|failure|cancelled|success)\s*\(/, `${st.name} runs after a failed create`);
  });

  // A stopped stable release re-run after a newer one shipped must not take Latest back.
  it("marks a stable release Latest only as the decision step says, and publishes nothing without one", () => {
    assert.equal(create?.env?.["LATEST"], "${{ steps.latest.outputs.latest }}");
    for (const latest of ["true", "false"]) {
      const r = runCreate(() => undefined, { pre: "false", latest });
      assert.equal(r.status, 0, r.err);
      assert.ok(r.args.includes(`--latest=${latest}`), r.args.join(" "));
      assert.ok(!r.args.includes("--latest") && !r.args.includes("--prerelease"), r.args.join(" "));
    }
    const none = runCreate(() => undefined, { pre: "false" });
    assert.equal(none.status, 1, none.err);
    assert.deepEqual(none.args, [], "a release was created with no Latest decision");
    assert.match(none.err, /::error title=Latest release::no decision whether v1\.2\.3 is Latest/);
    // A prerelease is never Latest and needs no decision.
    const beta = runCreate(() => undefined);
    assert.equal(beta.status, 0, beta.err);
    assert.ok(beta.args.includes("--prerelease") && !beta.args.some((a) => a.startsWith("--latest")), beta.args.join(" "));
  });

  const check = artifacts.steps?.find((st) => st.name === "Check the release is complete");
  const ARCHIVES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"].map((p) => `dist/stage-utility-1.2.3-${p}.tar.gz`);
  const ZIPS = ["helper-dist/StageUtilityOutput-arm64.zip", "helper-dist/StageUtilityOutput-x86_64.zip"];
  const SIGS = ["sig-dist/kiosk-windows.ps1.sig", "sig-dist/release-commit.txt.sig", "sig-dist/StageUtilityOutput-arm64.zip.sig", "sig-dist/StageUtilityOutput-x86_64.zip.sig", "sig-dist/web-build.txt.sig"];
  /** The release manifest and the line naming the pages, which the choose step attaches only with a whole signature set. */
  const MANIFESTS = ["payloads/release-commit.txt", "payloads/web-build.txt"];
  const PAGES = "web-dist/web-build.tar.gz";
  /** What a sign job that failed leaves out. */
  const SIGNED = [...SIGS, ...MANIFESTS];
  /** What a tree with no helper must carry besides its archives. */
  const NO_HELPER_SIGNED = [PAGES, "sig-dist/kiosk-windows.ps1.sig", "sig-dist/release-commit.txt.sig", "sig-dist/web-build.txt.sig", ...MANIFESTS];
  const COMPLETE = [...ARCHIVES, PAGES, ...ZIPS, ...SIGNED];

  /**
   * The check step's own shell, run on a temp tree: the assets the choose step wrote, a
   * tagged tree with or without the build script, and the release job's prerelease and result.
   */
  function runCheck({ pre, assets, script = true, result = "success", gate = "success" }: { pre: string; assets: string[]; script?: boolean; result?: string; gate?: string }) {
    assert.ok(check?.run, "no step checks the release is complete before it is created");
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-release-check-"));
    try {
      if (script) {
        fs.mkdirSync(path.join(tree, "helper", "macos"), { recursive: true });
        fs.writeFileSync(path.join(tree, "helper", "macos", "build-app.sh"), "#!/bin/sh\n");
      }
      fs.symlinkSync(HERE, path.join(tree, "scripts"));
      fs.writeFileSync(path.join(tree, "release-assets"), assets.map((a) => `${a}\n`).join(""));
      // The step's env as the runner hands it over: the job's ARCHES, the release job's outputs and result.
      assert.equal(check.env?.["PRE"], "${{ needs.release.outputs.prerelease }}");
      assert.equal(check.env?.["V"], "${{ needs.release.outputs.version }}");
      assert.equal(check.env?.["RELEASE_RESULT"], "${{ needs.release.result }}");
      assert.equal(check.env?.["GATE_RESULT"], "${{ needs.helper-gate.result }}");
      assert.equal(check.env?.["PUBLISHED"], "${{ steps.existing.outputs.exists }}");
      // node for real (scripts/release-assets.ts), nothing else but the plumbing.
      const r = runJailed(check.run, {
        cwd: tree,
        env: { ARCHES: String(artifacts.env?.["ARCHES"]), V: "1.2.3", PRE: pre, RELEASE_RESULT: result, GATE_RESULT: gate, PUBLISHED: "false", RUNNER_TEMP: tree },
        name: check.name!,
        noBuild: true,
        linked: ["node"],
      });
      return { status: r.status, out: r.out };
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  }
  const without = (...gone: string[]) => COMPLETE.filter((a) => !gone.includes(a));

  it("comes after every fetch and the asset choice, before the create, and nothing after it runs once it stops", () => {
    const steps = artifacts.steps ?? [];
    const at = steps.indexOf(check!);
    assert.ok(at >= 0 && at < steps.indexOf(create as Step), "the check does not come before the release is created");
    assert.ok(steps.indexOf(choose as Step) < at, "the check does not come after the assets are chosen");
    for (const fetch of steps.filter((st) => st.uses?.startsWith("actions/download-artifact@"))) assert.ok(steps.indexOf(fetch) < at, `${fetch.name} comes after the check`);
    // The stop is a failed step, so every later step, the create among them, is skipped:
    // none of them may carry a status function that runs it anyway.
    // Any status function at all: one in an `if` replaces the implicit success(), so even
    // `!success()` runs the step after the stop.
    for (const st of steps.slice(at + 1)) assert.doesNotMatch(st.if ?? "", /\b(always|failure|cancelled|success)\s*\(/, `${st.name} runs after a stopped release`);
    assert.equal(check?.if, undefined, "the check is conditional");
    assert.equal(check?.["continue-on-error" as keyof Step], undefined, "the check cannot stop anything");
    // That the create attaches exactly the list the check was given is run, above.
  });

  // v1.31.0: arm64 never got a runner and the stable release went out without it.
  for (const [label, gone] of [
    ["a helper zip", ["helper-dist/StageUtilityOutput-arm64.zip", "sig-dist/StageUtilityOutput-arm64.zip.sig"]],
    ["an archive", ["dist/stage-utility-1.2.3-linux-arm64.tar.gz"]],
    ["the pages a git install takes", [PAGES, "sig-dist/web-build.txt.sig", "payloads/web-build.txt"]],
    ["a signature", ["sig-dist/StageUtilityOutput-x86_64.zip.sig"]],
    ["every signature, as after a sign job that failed", SIGNED],
  ] as const) {
    it(`stops a stable release missing ${label}, before it is published, naming every missing file`, () => {
      const r = runCheck({ pre: "false", assets: without(...gone) });
      assert.equal(r.status, 1, `a stable release missing ${label} was not stopped`);
      const named = /::error title=Release assets::\[release\] v1\.2\.3 is not published: it is missing (.+?), and a stable release cannot be added to/.exec(r.out);
      assert.ok(named, r.out);
      assert.deepEqual(named[1]!.split(", "), gone.map((g) => g.replace(/.*\//, "")).sort());
    });
  }

  it("names the jobs that make the missing files", () => {
    const r = runCheck({ pre: "false", assets: without("dist/stage-utility-1.2.3-win-x64.tar.gz", "sig-dist/kiosk-windows.ps1.sig") });
    assert.match(r.out, /`archives`, `sign` make these files/);
  });

  it("says Re-run failed jobs when the release job succeeded, and that nothing is tagged again", () => {
    const r = runCheck({ pre: "false", assets: without(...SIGNED), result: "success" });
    assert.equal(r.status, 1);
    assert.match(r.out, /Re-run failed jobs on this run/);
    assert.match(r.out, /The release job succeeded, so it is not re-run, and nothing is tagged or bumped again/);
  });

  for (const result of ["failure", "cancelled", ""]) {
    it(`never says Re-run failed jobs when the release job's result is '${result}': it names the jobs to re-run from their own pages`, () => {
      const r = runCheck({ pre: "false", assets: without(ZIPS[0]!, ...SIGNED), result });
      assert.equal(r.status, 1);
      assert.doesNotMatch(r.out, /re-run failed jobs/i, "that button re-runs the release job, which stands down and strands the tag");
      assert.match(r.out, /re-run `helper`, `sign` from their own pages on this run/);
      assert.match(r.out, /a re-run of the release job stands the run down and leaves v1\.2\.3 unpublished/);
    });
  }

  // The helper job runs only on the gate's answer, and a re-run of `helper` from its page
  // does not ask the gate again: a failed gate leaves it skipped.
  it("names helper-gate, not helper, to re-run when the gate failed as well as the release job", () => {
    const r = runCheck({ pre: "false", assets: without(...ZIPS, ...SIGNED), result: "failure", gate: "failure" });
    assert.equal(r.status, 1);
    assert.match(r.out, /re-run `helper-gate`, `sign` from their own pages on this run/);
    assert.doesNotMatch(r.out, /re-run `helper`/);
  });

  it("still publishes a beta missing a file, with an error annotation naming it", () => {
    const r = runCheck({ pre: "true", assets: without(ZIPS[0]!, "sig-dist/StageUtilityOutput-arm64.zip.sig") });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /::error title=Release assets::\[release\] v1\.2\.3 published without: StageUtilityOutput-arm64\.zip, StageUtilityOutput-arm64\.zip\.sig/);
  });

  it("lets a complete release through, and a tree with no helper needs no zips", () => {
    for (const pre of ["true", "false"]) {
      const r = runCheck({ pre, assets: COMPLETE });
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(r.out, /::error/);
    }
    const none = runCheck({ pre: "false", assets: [...ARCHIVES, ...NO_HELPER_SIGNED], script: false });
    assert.equal(none.status, 0, none.out);
    assert.doesNotMatch(none.out, /::error/);
    // With the script in the tree, the same set is short both zips.
    assert.equal(runCheck({ pre: "false", assets: [...ARCHIVES, ...NO_HELPER_SIGNED] }).status, 1);
    // The create step is not itself conditional on the helper: only an existing release skips it.
    assert.equal(create?.if, "steps.existing.outputs.exists == 'false'");
    assert.ok((artifacts.if as string).includes("always()"));
  });
});

// `gh release create` with assets makes a draft, uploads, then publishes. A run killed part
// way leaves the draft, and `gh release view` finds a draft by its tag: read as published,
// the create and the check were skipped and the job went green with nothing published.
describe("a draft left by an interrupted create counts as not published", () => {
  const existing = jobs["artifacts"].steps?.find((st) => st.id === "existing");

  /**
   * The step's own shell with `gh` stood in for. `releases` is what GitHub holds for the
   * tag ("draft" or "published"), in the order `gh release view` finds them, with ids from
   * 100. The REST delete removes the release with that id. `gh release delete <tag>` looks
   * the tag up again, and gh races a published and a draft lookup, so the stub resolves it
   * to a published release whenever there is one. Returns the outputs, every gh call made
   * and what is left.
   */
  function runExisting(releases: string[], viewError?: string) {
    assert.ok(existing?.run, "no step asks whether the release is published");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-existing-"));
    try {
      const state = path.join(dir, "state");
      const log = path.join(dir, "gh.log");
      const output = path.join(dir, "output");
      fs.writeFileSync(state, releases.map((r, i) => `${r} ${100 + i}\n`).join(""));
      fs.writeFileSync(output, "");
      const gh = [
          'echo "$*" >> "$GH_LOG"',
          'if [ -n "${VIEW_ERROR:-}" ]; then echo "$VIEW_ERROR" >&2; exit 1; fi',
          'drop() { grep -v -x "$1" "$STATE" > "$STATE.n"; mv "$STATE.n" "$STATE"; }',
          'first=$(head -n 1 "$STATE")',
          'case "$1 $2" in',
          '  "release view")',
          '    if [ -z "$first" ]; then echo "release not found" >&2; exit 1; fi',
          `    [ "$3 $4 $5 $6 $7" = 'v1.2.3 --json isDraft,databaseId --jq "\\(.isDraft) \\(.databaseId)"' ] || { echo "unexpected: $*" >&2; exit 2; }`,
          '    read -r kind id <<<"$first"',
          '    if [ "$kind" = draft ]; then echo "true $id"; else echo "false $id"; fi ;;',
          '  "api -X")',
          '    id=${4##*/}',
          '    [ "$3 ${4%/*}" = "DELETE repos/owner/repo/releases" ] || { echo "unexpected: $*" >&2; exit 2; }',
          '    if grep -q -x "published $id" "$STATE"; then echo "deleted a published release" >&2; exit 3; fi',
          '    grep -q -x "draft $id" "$STATE" || { echo "HTTP 404: Not Found" >&2; exit 1; }',
          '    drop "draft $id" ;;',
          '  "release delete")',
          '    hit=$(grep -m 1 "^published " "$STATE" || head -n 1 "$STATE")',
          '    drop "$hit" ;;',
          '  *) echo "unexpected: $*" >&2; exit 2 ;;',
          "esac",
        ].join("\n");
      const r = runJailed(existing.run, {
        cwd: dir,
        name: existing.name!,
        noBuild: true,
        stubs: { gh },
        env: { GH_LOG: log, STATE: state, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "owner/repo", V: "1.2.3", ...(viewError ? { VIEW_ERROR: viewError } : {}) },
      });
      const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
      return { status: r.status, out: r.out, outputs: fs.readFileSync(output, "utf8").split("\n").filter(Boolean), calls, left: fs.readFileSync(state, "utf8").split("\n").filter(Boolean) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const VIEW = 'release view v1.2.3 --json isDraft,databaseId --jq "\\(.isDraft) \\(.databaseId)"';
  const DELETE = (id: number) => `api -X DELETE repos/owner/repo/releases/${id}`;

  it("deletes the draft by its id, never its tag, and says the release is not published, so it is chosen, checked and created whole", () => {
    const r = runExisting(["draft"]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["exists=false"]);
    assert.deepEqual(r.calls, [VIEW, DELETE(100), VIEW]);
    assert.deepEqual(r.left, []);
    assert.match(r.out, /\[release\] v1\.2\.3 has a draft release, left by a create that stopped part way/);
  });

  it("finds a published release beside a stale draft, and does not create it again", () => {
    const r = runExisting(["draft", "published"]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["exists=true"]);
    // By the id seen to be a draft: `gh release delete <tag>` may find the published one.
    assert.deepEqual(r.left, ["published 101"]);
    assert.deepEqual(r.calls, [VIEW, DELETE(100), VIEW]);
  });

  it("leaves a published release alone", () => {
    const r = runExisting(["published"]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["exists=true"]);
    assert.deepEqual(r.calls, [VIEW]);
  });

  it("creates a release that is not there", () => {
    const r = runExisting([]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["exists=false"]);
    assert.deepEqual(r.calls, [VIEW]);
  });

  it("stops, deciding nothing, when GitHub cannot be read or the drafts do not go", () => {
    const unread = runExisting([], "HTTP 502: Bad Gateway");
    assert.equal(unread.status, 1, unread.out);
    assert.deepEqual(unread.outputs, []);
    assert.match(unread.out, /::error::could not tell whether v1\.2\.3 is published/);
    const stuck = runExisting(["draft", "draft", "draft", "draft"]);
    assert.equal(stuck.status, 1, stuck.out);
    assert.deepEqual(stuck.outputs, []);
    assert.match(stuck.out, /::error::v1\.2\.3 still has a draft release after deleting three/);
    // Three deleted, and the fourth draft is seen before the step gives up.
    assert.deepEqual(stuck.calls, [VIEW, DELETE(100), VIEW, DELETE(101), VIEW, DELETE(102), VIEW]);
    assert.deepEqual(stuck.left, ["draft 103"]);
  });

  it("looks again after deleting a third draft, rather than reporting one left", () => {
    const r = runExisting(["draft", "draft", "draft"]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["exists=false"]);
    assert.deepEqual(r.calls, [VIEW, DELETE(100), VIEW, DELETE(101), VIEW, DELETE(102), VIEW]);
    assert.deepEqual(r.left, []);
  });

  it("gates the choice, the create and the check's source on that answer", () => {
    const steps = jobs["artifacts"].steps ?? [];
    assert.equal(steps.find((st) => st.name === "Choose the release's assets")?.if, "steps.existing.outputs.exists == 'false'");
    assert.equal(steps.find((st) => st.name === CREATE)?.if, "steps.existing.outputs.exists == 'false'");
    assert.equal(steps.find((st) => st.name === "Check the release is complete")?.env?.["PUBLISHED"], "${{ steps.existing.outputs.exists }}");
  });
});

// The releases list, as GitHub pages it, and the decision step's own shell with only `gh`
// stood in for: its --jq filter runs in real jq, page by page as gh applies it, and the
// decision in the real scripts/release-latest.ts.
describe("a stable release is Latest only when it is the newest", () => {
  const steps = jobs["artifacts"].steps ?? [];
  const step = steps.find((st) => st.id === "latest");
  const release = (tag: string, { draft = false, prerelease = false } = {}) => ({ tag_name: tag, draft, prerelease });
  // The newest stable is on the second page, and older than the first page's entries by date.
  const PAGES = [
    [release("v1.32.0", { draft: true }), release("v1.33.0-beta.2", { prerelease: true }), release("v1.31.0"), release("v1.9.9")],
    [release("v1.31.2"), release("v1.30.0")],
  ];

  function runLatest(version: string, { fail = false } = {}) {
    assert.ok(step?.run, "no step decides whether the release is Latest");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-latest-"));
    try {
      const output = path.join(dir, "output");
      const log = path.join(dir, "gh.log");
      fs.writeFileSync(output, "");
      PAGES.forEach((page, i) => fs.writeFileSync(path.join(dir, `page${i}.json`), JSON.stringify(page)));
      const gh = [
          'echo "$*" >> "$GH_LOG"',
          '[ -z "${FAIL:-}" ] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }',
          '[ "$1" = api ] || { echo "unexpected: $*" >&2; exit 2; }',
          "paginate=false; jq=''",
          'while [ $# -gt 0 ]; do case "$1" in --paginate) paginate=true ;; --jq) jq=$2; shift ;; esac; shift; done',
          'for page in "$PAGES"/page*.json; do jq -r "$jq" "$page"; [ "$paginate" = true ] || break; done',
      ].join("\n");
      // jq for real behind gh (it applies the --jq filter), node for real (scripts/release-latest.ts).
      const r = runJailed(step.run, {
        cwd: path.join(HERE, ".."),
        name: step.name!,
        noBuild: true,
        linked: ["jq", "node"],
        stubs: { gh },
        env: { GH_LOG: log, PAGES: dir, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "owner/repo", V: version, ...(fail ? { FAIL: "1" } : {}) },
      });
      return { status: r.status, out: r.out, outputs: fs.readFileSync(output, "utf8").split("\n").filter(Boolean) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("runs for a stable release about to be created, and never for a prerelease", () => {
    assert.equal(step?.if, "steps.existing.outputs.exists == 'false' && needs.release.outputs.prerelease != 'true'");
    assert.equal(step?.env?.["V"], "${{ needs.release.outputs.version }}");
    const create = steps.find((st) => st.name === CREATE);
    assert.ok(steps.indexOf(step!) >= 0 && steps.indexOf(step!) < steps.indexOf(create!), "the decision does not come before the create");
  });

  it("is Latest when newer than every published stable release, by version", () => {
    const r = runLatest("1.32.0");
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["latest=true"]);
    assert.match(r.out, /\[release\] v1\.32\.0 is newer than every published stable release \(the newest is v1\.31\.2\); marking it Latest/);
  });

  it("is not Latest when an older version is re-run after a newer one shipped, and says so", () => {
    const r = runLatest("1.31.1");
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.outputs, ["latest=false"]);
    assert.match(r.out, /\[release\] v1\.31\.1 is not newer than v1\.31\.2, already published; publishing v1\.31\.1 without marking it Latest/);
  });

  it("stops, deciding nothing, when the releases cannot be listed", () => {
    const r = runLatest("1.32.0", { fail: true });
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.outputs, []);
    assert.match(r.out, /::error title=Latest release::could not list the published releases/);
  });
});

describe("the helper jobs hold only the permissions they use", () => {
  it("the gate and the build read the repository and nothing else", () => {
    // The workflow's default is contents: read; these say so themselves.
    assert.deepEqual(jobs["helper-gate"].permissions, { contents: "read" });
    assert.deepEqual(jobs["helper"].permissions, { contents: "read" });
    assert.deepEqual(jobs["helper-fallback"].permissions, { contents: "read" });
  });
});

describe("the helper's signature is verified the way its build script verifies it", () => {
  // Run, not read: a check left in a comment, a dead branch or after an early exit is not a check.
  it("runs codesign --verify --strict, never --deep, on the build and then on the unpacked zip, and nothing else", () => {
    for (const { arch, uploaded, codesign, out, temp } of runArchBuilds()) {
      assert.equal(uploaded.status, 0, uploaded.out);
      assert.deepEqual(codesign, [
        ["--verify", "--strict", `${out}/StageUtilityOutput.app`],
        ["--verify", "--strict", `${temp}/check-${arch}/StageUtilityOutput.app`],
      ], `${arch}: the build or its unpacked zip is not verified as build-app.sh verifies it`);
    }
  });
});

describe("the archives are built beside the helper, not after it", () => {
  const archives = jobs["archives"];
  const artifacts = jobs["artifacts"];

  it("waits only for the tag, and runs whatever happens to the release job after it", () => {
    assert.deepEqual(needsOf(archives), ["release"]);
    assert.equal(evaluate(archives.if as string, { published: "true", present: "false" }), true);
    assert.equal(evaluate(archives.if as string, { published: "false", present: "false" }), false, "a stand-down builds nothing");
    assert.ok((archives.if as string).includes("always()"));
  });

  it("builds, assembles and smoke-tests the tagged tree, and hands dist/ on", () => {
    const steps = archives.steps ?? [];
    assert.equal(steps.find((st) => st.uses?.startsWith("actions/checkout@"))?.with?.["ref"], "v${{ needs.release.outputs.version }}");
    const named = (name: string) => steps.findIndex((st) => st.name === name);
    const smoke = named("Smoke-test the Linux archive");
    const upload = steps.findIndex((st) => st.uses?.startsWith("actions/upload-artifact@") === true);
    assert.ok(named("Build") >= 0 && named("Build") < named("Assemble the archives") && named("Assemble the archives") < smoke && smoke < upload, "build, assemble, smoke-test, upload, in that order");
    assert.equal(steps[upload]?.with?.["name"], "archives");
    assert.equal(steps[upload]?.with?.["path"], "dist/");
    // What every step before the smoke test runs, in order: each step's own shell in one
    // jail, npm and the assemble script stood in for and nothing else on PATH. A build left
    // in a comment, or moved after the assembly, is not a build before it.
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-archives-"));
    const jail = new StepJail({ stubs: { npm: "exit 0" } });
    try {
      jail.file(tree, "scripts/build-artifacts.sh");
      jail.file(tree, "scripts/pack-web-build.sh");
      for (const st of steps.slice(0, smoke).filter((x) => x.run)) {
        const r = jail.run(st.run!, { cwd: tree, env: stepEnv(st.env, { "needs.release.outputs.version": "1.2.3" }), name: st.name! });
        assert.equal(r.status, 0, `${st.name}: ${r.out}`);
      }
      assert.deepEqual(jail.calls(), [
        ["npm", "ci", "--include=dev"],
        ["npm", "run", "build"],
        ["scripts/build-artifacts.sh", "1.2.3", "dist"],
        ["scripts/pack-web-build.sh", "build", "web-dist"],
      ]);
    } finally {
      jail.dispose();
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });

  it("is what the publish job releases: fetched into dist before the create", () => {
    assert.ok(needsOf(artifacts).includes("archives"));
    const steps = artifacts.steps ?? [];
    const fetch = steps.find((st) => st.name === "Fetch the archives");
    assert.equal(fetch?.with?.["name"], "archives");
    assert.equal(fetch?.with?.["path"], "dist");
    assert.equal(fetch?.if, undefined, "without the archives there is nothing to release");
    assert.ok(steps.indexOf(fetch!) < steps.findIndex((st) => st.name === CREATE));
  });

  // The publish job holds contents: write and the tap token, and installs nothing: what it
  // runs is the archives job's output and four scripts from the tagged tree. Every step's
  // own shell, in order, in one jail on a tree ready to publish: whatever its `if`, so
  // nothing hides behind a condition. npm, npx, yarn and pnpm are stood in for so a call
  // is recorded rather than not found; any other tool is not found, and fails its step.
  it("runs only what it lists, and builds or installs nothing", () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-publish-"));
    const jail = new StepJail({
      real: ["git", "openssl"],
      recordPlumbing: true,
      stubs: {
        gh: ['case "$1 $2" in', '  "release view") echo "release not found" >&2; exit 1 ;;', '  "release create" | "api --paginate") ;;', '  *) echo "unexpected: gh $*" >&2; exit 2 ;;', "esac"].join("\n"),
        node: "exit 0",
        npm: "exit 0",
        npx: "exit 0",
        yarn: "exit 0",
        pnpm: "exit 0",
      },
    });
    try {
      fs.mkdirSync(path.join(tree, "dist"));
      for (const p of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"]) fs.writeFileSync(path.join(tree, "dist", `stage-utility-1.2.3-${p}.tar.gz`), "x");
      fs.mkdirSync(path.join(tree, "web-dist"));
      fs.writeFileSync(path.join(tree, "web-dist", "web-build.tar.gz"), "x");
      signableTree(tree, KEY);
      const { commit } = pushedTag(tree);
      signedSet(tree, KEY, commit);
      // The Homebrew tap, a repository of its own on GitHub, here an empty local one.
      const tap = path.join(jail.dir, "tap.git");
      git(jail.dir, ["init", "-q", "--bare", tap]);
      const values: Record<string, string> = {
        "github.token": "x",
        "secrets.STAGE_TAP_TOKEN": "x",
        "needs.release.outputs.version": "1.2.3",
        "needs.release.outputs.commit": commit,
        "needs.release.outputs.prerelease": "false",
        "needs.release.outputs.last": "v1.2.2",
        "needs.release.outputs.stable": "v1.2.0",
        "needs.release.result": "success",
        "needs.helper-gate.result": "success",
        "steps.existing.outputs.exists": "false",
        "steps.latest.outputs.latest": "true",
      };
      const env = { ...artifacts.env, GITHUB_REPOSITORY: "owner/repo", RUNNER_TEMP: jail.runnerTemp, ...gitRewrite([[tap, "https://x-access-token:x@github.com/Cornerstone-Production/homebrew-stage-utility.git"]]) };
      const ran = (artifacts.steps ?? []).filter((st) => st.run);
      assert.deepEqual(ran.map((st) => st.name), [
        "Is the release published already",
        "Choose the release's assets",
        "Check the release is complete",
        "Decide whether the release is Latest",
        CREATE,
        "Update the Homebrew tap",
      ]);
      for (const st of ran) {
        const r = jail.run(st.run!.replaceAll("/tmp/notes.md", path.join(tree, "notes.md")), { cwd: tree, env: { ...env, ...stepEnv(st.env, values) }, name: st.name!, noBuild: true });
        assert.equal(r.status, 0, `${st.name}: ${r.out}`);
      }
      const calls = jail.calls();
      assert.deepEqual([...new Set(calls.map((c) => c[0]))].sort(), [
        "awk",
        "bash",
        "gh",
        "git",
        "grep",
        "mkdir",
        "node",
        "openssl",
        "rm",
        "sed",
      ], "the publish job runs a command it does not list");
      assert.deepEqual(calls.filter((c) => c[0] === "node"), [
        ["node", "--no-warnings", "scripts/release-assets.ts"],
        ["node", "--no-warnings", "scripts/release-latest.ts", "1.2.3"],
        ["node", "--no-warnings", "scripts/release-notes.ts", "1.2.3", "v1.2.0"],
        ["node", "--no-warnings", "scripts/update-homebrew-formula.ts", "1.2.3", "--sums", "dist/SHA256SUMS", "--into", "tap/Formula"],
      ]);
    } finally {
      jail.dispose();
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });
});

describe("the gate is not run twice for one tree", () => {
  const target = jobs["target"];

  it("asks only on main, with read access to the runs and nothing else", () => {
    assert.deepEqual(target.permissions, { contents: "read", actions: "read" });
    const check = target.steps?.find((st) => st.id === "check");
    assert.equal(check?.if, "github.ref_name == 'main'");
    assert.equal(check?.run, "node --no-warnings scripts/verified-tree.ts");
    assert.equal(check?.env?.["GH_TOKEN"], "${{ github.token }}");
    assert.equal(target.steps?.find((st) => st.uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"], 0, "the beta commit must be in the clone to compare with");
  });

  it("runs the gate when there is something to release and beta did not verify it", () => {
    for (const name of ["verify-checks", "verify-tests"]) {
      assert.deepEqual(needsOf(jobs[name]), ["target"]);
      assert.equal(jobs[name].if, "${{ needs.target.outputs.release == 'true' && needs.target.outputs.verified != 'true' }}");
    }
  });

  it("releases on a passed gate or a yes, and on nothing else", () => {
    assert.equal(
      jobs["release"].if,
      "${{ !cancelled() && needs.target.result == 'success' && needs.target.outputs.release == 'true' && (needs.target.outputs.verified == 'true' || (needs.verify-checks.result == 'success' && needs.verify-tests.result == 'success')) }}",
    );
  });
});

describe("a release run releases its own ref", () => {
  const target = jobs["target"];
  const TAG = "v${{ needs.release.outputs.version }}";

  it("starts on a push to main or a dispatch, never a schedule, and every job waits for the target job", () => {
    assert.deepEqual(Object.keys(doc.on ?? {}).sort(), ["push", "workflow_dispatch"]);
    assert.deepEqual(doc.on?.push?.branches, ["main"]);
    assert.equal(target.if, undefined);
    const reaches = (name: string, seen = new Set<string>()): boolean =>
      needsOf(jobs[name]).some((n) => n === "target" || (!seen.has(n) && (seen.add(n), reaches(n, seen))));
    assert.deepEqual(Object.keys(jobs).filter((n) => n !== "target" && !reaches(n)), []);
    assert.deepEqual((doc as { concurrency?: unknown }).concurrency, { group: "release-${{ github.ref }}", "cancel-in-progress": false });
  });

  it("refuses any branch but beta and main", () => {
    const step = target.steps?.find((st) => st.id === "target");
    assert.ok(step?.run);
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "su-release-target-"));
    try {
      git(repo, ["init", "-q"]);
      git(repo, ["commit", "-q", "--allow-empty", "-m", "x"]);
      // Only what the step is handed: not this process's environment, its HOME or any token.
      const run = (GITHUB_REF_NAME: string) => {
        const r = runJailed(step.run!, { cwd: repo, env: { GITHUB_REF_NAME, GITHUB_SHA: "abc" }, name: step.name!, noBuild: true });
        return { status: r.status, out: r.outputs.join("\n"), err: r.out };
      };
      assert.equal(run("beta").status, 0);
      assert.equal(run("main").status, 0);
      const stray = run("feature");
      assert.equal(stray.status, 1);
      assert.match(stray.err, /::error::Release runs on beta or main, not feature/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  // CodeQL actions/cache-poisoning/poisonable-step: a checkout of a computed ref is
  // untrusted code in a privileged run. Only the tag a run has just released may be one.
  it("checks out the run's own commit, or the tag it released, and no computed ref", () => {
    const refs = Object.entries(jobs).flatMap(([name, j]) =>
      (j.steps ?? []).filter((st) => st.uses?.startsWith("actions/checkout@")).map((st) => `${name}: ${String(st.with?.["ref"] ?? "(default)")}`),
    );
    assert.deepEqual(refs.sort(), [
      `archives: ${TAG}`,
      `artifacts: ${TAG}`,
      `helper-fallback: ${TAG}`,
      `helper-gate: ${TAG}`,
      `helper: ${TAG}`,
      "release: (default)",
      `sign: ${TAG}`,
      "target: (default)",
      "verify-checks: (default)",
      "verify-tests: (default)",
    ]);
  });
});

describe("the failure status", () => {
  it("is written only when a verify job failed, not whenever an ancestor job (target, say) errored", () => {
    const job = jobs["verify-failed"];
    assert.deepEqual(needsOf(job).sort(), ["target", "verify-checks", "verify-tests"]);
    assert.equal(job.if, "${{ failure() && (needs.verify-checks.result == 'failure' || needs.verify-tests.result == 'failure') }}");
  });
});

describe("the release secrets live in the release environment", () => {
  it("every job that reads one names the environment, and no other job does", () => {
    const readers = Object.entries(jobs).filter(([, j]) => secretsIn(j).length > 0).map(([name]) => name).sort();
    const named = Object.entries(jobs).filter(([, j]) => j.environment === "release").map(([name]) => name).sort();
    assert.deepEqual(readers, ["artifacts", "release", "sign"]);
    assert.deepEqual(named, readers);
  });

  // The environment's branch policy is beta and main. A run elsewhere (workflow_dispatch from
  // another branch) is refused at the target job, and `published` stays false.
  it("sign and artifacts run only after the release job, which published a tag, so the branch policy cannot refuse a legitimate run", () => {
    for (const name of ["sign", "artifacts"]) {
      assert.ok(needsOf(jobs[name]).includes("release"), `${name} does not wait for release`);
      // What the `if` decides, not what it contains: `… || always()` contains the clause too.
      for (const helperResult of ["success", "failure"]) {
        assert.equal(evaluate(jobs[name].if ?? "", { published: "false", present: "true", helperResult }), false, `${name} can run without a published tag`);
        assert.equal(evaluate(jobs[name].if ?? "", { published: "true", present: "false", helperResult }), true, `${name} does not run for a published tag`);
      }
    }
  });
});

describe("a re-run of failed jobs finds what the first attempt made", () => {
  // "Re-run failed jobs" re-runs the failed jobs and the jobs that need them; the rest
  // keep their outputs and their artifacts, which the re-run reads. The archives job
  // is never re-run for a missing helper build, so its artifact must outlive the wait
  // for someone to press the button: every artifact is kept a week.
  it("keeps every artifact the release uploads for 7 days", () => {
    const uploads = [
      ...Object.entries(jobs).flatMap(([name, j]) => (j.steps ?? []).filter((st) => st.uses?.startsWith("actions/upload-artifact@")).map((st) => `${name}: ${String(st.with?.["name"])}: ${String(st.with?.["retention-days"])}`)),
      ...actionSteps.filter((st) => st.uses?.startsWith("actions/upload-artifact@")).map((st) => `helper-arch: ${String(st.with?.["name"])}: ${String(st.with?.["retention-days"])}`),
    ].sort();
    assert.deepEqual(uploads, [
      "archives: archives: 7",
      "archives: web-build: 7",
      "helper-arch: output-helper-${{ inputs.arch }}: 7",
      "sign: release-signatures: 7",
    ]);
  });

  // Structural, not a search for `git tag` or `git push`: what a job can write is what
  // its credentials allow. The release app's token is the one identity a ruleset admits
  // to beta and main, and GITHUB_TOKEN writes only where a job's permissions say so.
  //
  // What a secret can reach is set where it is issued, not here, so this cannot prove
  // a re-run pushes nothing. It pins what each job may hold instead: every secret by
  // name, the release app to the release job, and GITHUB_TOKEN's writes. A re-run does
  // reach two write credentials on purpose, both in artifacts: GITHUB_TOKEN's
  // contents: write, which creates the release (the rulesets on beta, main and tags
  // decide what else it may write), and STAGE_TAP_TOKEN, which pushes the Homebrew
  // formula to the tap, a separate repository, and pushes nothing when the formula is
  // already at that version.
  it("pins every credential each job holds, and keeps the release app's token out of every job a re-run of the helper reaches", () => {
    // The jobs that need the helper, directly or through another job, are the ones a re-run
    // of failed jobs runs again.
    const downstream = new Set<string>(["helper"]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [name, j] of Object.entries(jobs)) {
        if (downstream.has(name) || !needsOf(j).some((n) => downstream.has(n))) continue;
        downstream.add(name);
        grew = true;
      }
    }
    assert.deepEqual([...downstream].sort(), ["artifacts", "helper", "helper-fallback", "sign"]);
    assert.ok(!needsOf(jobs["release"]).some((n) => downstream.has(n)), "the release job waits on the helper, so a re-run reaches it");
    // The release app's token, minted or its key read, anywhere: a job, the workflow's own
    // env or defaults, or a composite action any job uses, at any depth.
    const APP = /create-github-app-token|RELEASE_APP_/;
    const actionsDir = path.join(HERE, "..", ".github", "actions");
    const actionFiles = (fs.readdirSync(actionsDir, { recursive: true }) as string[]).filter((f) => /(^|\/)action\.ya?ml$/.test(f)).sort();
    assert.ok(actionFiles.length > 0, "no composite actions found to check");
    assert.deepEqual(actionFiles.filter((f) => APP.test(fs.readFileSync(path.join(actionsDir, f), "utf8"))), [], "a composite action can mint the release app's token in whichever job uses it");
    assert.deepEqual(Object.keys(jobs).filter((name) => APP.test(JSON.stringify(jobs[name]))).sort(), ["release"]);
    const { release: _release, ...others } = jobs;
    assert.doesNotMatch(JSON.stringify({ ...doc, jobs: others }), APP, "outside the release job, the workflow names the release app");
    // Every secret every job names, as an exact list, and none outside a job.
    assert.deepEqual(secretsIn({ ...doc, jobs: undefined }), [], "the workflow's own env or defaults name a secret, which every job then holds");
    const held = Object.entries(jobs).flatMap(([name, j]) => [...new Set(secretsIn(j))].map((s) => `${name}: ${s}`)).sort();
    assert.deepEqual(held, [
      "artifacts: STAGE_TAP_TOKEN",
      "release: RELEASE_APP_PRIVATE_KEY",
      "release: RELEASE_SIGNING_KEY",
      "sign: RELEASE_SIGNING_KEY",
    ]);
    // GITHUB_TOKEN's writes, every job's, as an exact list. Only artifacts may write
    // contents (the release itself), and it is the one job here whose `contents: write`
    // a re-run reaches. The list reads each job's permissions as a mapping, so a scalar
    // (`write-all`, `read-all`) would list nothing and pass: every job's is a mapping or
    // absent. The workflow's own is pinned whole, which a scalar already fails.
    assert.deepEqual((doc as { permissions?: unknown }).permissions, { contents: "read" });
    assert.deepEqual(Object.entries(jobs).filter(([, j]) => j.permissions !== undefined && !isRecord(j.permissions)).map(([name, j]) => `${name}: ${JSON.stringify(j.permissions)}`), [], "a job's permissions are a scalar, which grants every scope at once");
    const writes = Object.entries(jobs).flatMap(([name, j]) => Object.entries(j.permissions ?? {}).filter(([, v]) => v === "write").map(([k]) => `${name}: ${k}`)).sort();
    assert.deepEqual(writes, [
      "artifacts: contents",
      "release: statuses",
      "verify-failed: statuses",
    ]);
    // And no checkout leaves a token in git config for a later `git push` to find.
    const kept = Object.entries(jobs).flatMap(([name, j]) => (j.steps ?? []).filter((st) => st.uses?.startsWith("actions/checkout@") && st.with?.["persist-credentials"] !== false).map(() => name));
    assert.deepEqual(kept, []);
  });

  it("signs both zips again on a re-run: the sign job is downstream of both builds and fetches every architecture", () => {
    assert.deepEqual(needsOf(jobs["sign"]).sort(), ["archives", "helper", "helper-fallback", "release"]);
    const fetch = jobs["sign"].steps?.find((st) => st.name === "Fetch the Mac output helper");
    // By pattern with no if: the zip a job uploaded in the first attempt and the one rebuilt in the re-run both arrive.
    assert.equal(fetch?.with?.["pattern"], "output-helper-*");
    assert.equal(fetch?.if, undefined);
  });
});
