// The release signs every payload a machine updates itself from, and refuses to
// publish unsigned.
//
// scripts/sign-release-assets.sh is run for real, with a key pair made for this
// run standing in for the RELEASE_SIGNING_KEY secret and the committed public key,
// and its signatures are checked with openssl and with Node. The workflow is
// parsed, not searched: the signing steps' own shell is run on a temporary tree,
// and the release-create step's shell with `gh` stood in for, so a step that stops
// signing, stops attaching the signatures, or publishes without them goes red.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { scratchDir } from "../main/services/fixtures/scratch-dir.js";
import { testSigningKey } from "../main/services/fixtures/test-signing-key.js";
import { FIRST_SIGNED } from "../main/services/release-tags.ts";
import { readWebBuild } from "./fetch-web-build.ts";
import { evaluate, git, pushedTag, runJailed, StepJail } from "./release-tag-test-helpers.ts";
import { lineFor, packedPages, pages } from "./web-build-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const SCRIPT = path.join(HERE, "sign-release-assets.sh");
/** Where the script finds its public key, relative to the script's own folder. */
const PUB_BESIDE_SCRIPT = path.join("kiosk", "release-signing.pub.pem");
const WORKFLOW = path.join(REPO, ".github", "workflows", "release.yml");
const MANIFEST = path.join(HERE, "release-manifest.sh");
const DRY_RUN = path.join(HERE, "release-signing-dry-run.sh");

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  steps?: Step[];
}
const doc = parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, Job> };
const jobs = doc.jobs;
/** A step as the allowlists name it: its name, the action it uses (without the
 *  pinned version, which Dependabot moves), or both. */
const stepId = (s: Step): string => {
  const action = s.uses ? `uses ${s.uses.split("@")[0]}` : "";
  return s.name ? (action ? `${s.name} (${action})` : s.name) : action;
};
const needsOf = (j: Job): string[] => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);

const KEY = testSigningKey();
const OTHER_KEY = testSigningKey(3072, "other");

let tree: string;
let tmp: string;
beforeEach(() => {
  tree = fs.mkdtempSync(path.join(os.tmpdir(), "su-sign-"));
  // The script's own temporary folder goes here, so a test can see it is gone.
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "su-sign-tmp-"));
});
afterEach(() => {
  fs.rmSync(tree, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The signing script as a checkout has it, in `tree`, with `publicPem` as the committed public key. Returns the script's path. */
function installSigner(publicPem: string | Buffer = KEY.publicPem): string {
  const scripts = path.join(tree, "scripts");
  fs.mkdirSync(path.join(scripts, "kiosk"), { recursive: true });
  const installed = path.join(scripts, "sign-release-assets.sh");
  fs.copyFileSync(SCRIPT, installed);
  fs.chmodSync(installed, 0o755);
  fs.writeFileSync(path.join(scripts, PUB_BESIDE_SCRIPT), publicPem);
  return installed;
}

/** Run `script` (a file or a step's shell) in `cwd` (the tree, by default), as a runner would. */
function run(args: string[], env: Record<string, string>, cmd = "bash", cwd = tree) {
  return spawnSync(cmd, args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", TMPDIR: tmp, ...env } });
}
const sign = (args: string[], env: Record<string, string> = { RELEASE_SIGNING_KEY: KEY.privatePem }) => run([installSigner(), ...args], env);

function payload(name: string, bytes: Buffer | string): string {
  const file = path.join(tree, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

describe("sign-release-assets.sh", () => {
  it("writes <name>.sig for each file, which the public key verifies with openssl and with Node", () => {
    const zip = payload("helper-dist/StageUtilityOutput-arm64.zip", crypto.randomBytes(50_000));
    const ps1 = payload("scripts/kiosk/kiosk-windows.ps1", "Write-Output 'launcher'\r\n");
    const r = sign(["sig-dist", zip, ps1]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(fs.readdirSync(path.join(tree, "sig-dist")).sort(), ["StageUtilityOutput-arm64.zip.sig", "kiosk-windows.ps1.sig"]);
    for (const file of [zip, ps1]) {
      const sig = path.join(tree, "sig-dist", `${path.basename(file)}.sig`);
      assert.equal(fs.statSync(sig).size, 384, "an RSA-3072 signature");
      assert.equal(crypto.verify("sha256", fs.readFileSync(file), KEY.publicPem, fs.readFileSync(sig)), true);
      const v = spawnSync("openssl", ["dgst", "-sha256", "-verify", KEY.publicFile(), "-signature", sig, file], { encoding: "utf8" });
      assert.equal(v.status, 0, v.stdout + v.stderr);
    }
    assert.deepEqual(fs.readdirSync(tmp), [], "the key's temporary copy is removed");
  });

  it("with the macOS openssl too, which is what the Mac updater verifies with", { skip: !fs.existsSync("/usr/bin/openssl") && "no /usr/bin/openssl" }, () => {
    const zip = payload("StageUtilityOutput-x86_64.zip", crypto.randomBytes(10_000));
    assert.equal(sign(["sig-dist", zip]).status, 0);
    const v = spawnSync("/usr/bin/openssl", ["dgst", "-sha256", "-verify", KEY.publicFile(), "-signature", path.join(tree, "sig-dist", "StageUtilityOutput-x86_64.zip.sig"), zip], { encoding: "utf8" });
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /Verified OK/);
  });

  it("fails loudly, and signs nothing, when the secret is not set", () => {
    const zip = payload("StageUtilityOutput-arm64.zip", "zip");
    const unset: Record<string, string>[] = [{}, { RELEASE_SIGNING_KEY: "" }];
    for (const env of unset) {
      const r = sign(["sig-dist", zip], env);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^::error title=Release signing::the RELEASE_SIGNING_KEY secret is not set, so this release cannot be signed\./m);
      assert.ok(!fs.existsSync(path.join(tree, "sig-dist")));
    }
  });

  it("fails when the secret is not the private half of the committed public key", () => {
    const zip = payload("StageUtilityOutput-arm64.zip", "zip");
    const r = sign(["sig-dist", zip], { RELEASE_SIGNING_KEY: OTHER_KEY.privatePem });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not verify against .*: RELEASE_SIGNING_KEY is not the private half of the committed public key/);
  });

  it("fails when the secret is not a private key", () => {
    const r = sign(["--check"], { RELEASE_SIGNING_KEY: KEY.publicPem });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /RELEASE_SIGNING_KEY is not a PEM private key/);
  });

  it("fails when the committed public key is the placeholder", () => {
    const installed = installSigner("PLACEHOLDER: the production release signing public key goes here.\n");
    const r = run([installed, "--check"], { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is not a public key openssl can read \(is it still the placeholder\?\)/);
  });

  it("reads the public key beside the script, not one relative to where it is run from", () => {
    const installed = installSigner();
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "su-sign-cwd-"));
    try {
      const r = run([installed, "--check"], { RELEASE_SIGNING_KEY: KEY.privatePem }, "bash", elsewhere);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("cannot be pointed at another public key from the environment", () => {
    // A secret that is the private half of a key the job chose, not the committed one,
    // must not pass the check. SIGN_TEST_PUBLIC_KEY used to be exactly that lever.
    const installed = installSigner();
    const theirs = OTHER_KEY.publicFile();
    for (const name of ["SIGN_TEST_PUBLIC_KEY", "PUB"]) {
      const r = run([installed, "--check"], { RELEASE_SIGNING_KEY: OTHER_KEY.privatePem, [name]: theirs });
      assert.equal(r.status, 1, `${name} steered the check: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /RELEASE_SIGNING_KEY is not the private half of the committed public key/);
    }
  });

  it("--check proves the key and writes nothing", () => {
    const r = sign(["--check"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(fs.readdirSync(tree), ["scripts"], "only the installed script, no probe or signature");
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  it("refuses a payload that is not there, and two payloads with one name", () => {
    assert.match(sign(["sig-dist", path.join(tree, "missing.zip")]).stderr, /missing\.zip is not a file/);
    const a = payload("a/x.zip", "a");
    const b = payload("b/x.zip", "b");
    const r = sign(["sig-dist", a, b]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /x\.zip\.sig exists already/);
  });
});

describe("release-manifest.sh", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  it("writes one line, the tag and the full commit, and refuses anything else", () => {
    const r = spawnSync("bash", [MANIFEST, "write", "1.2.3-beta.4", SHA], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `v1.2.3-beta.4 ${SHA}\n`);
    for (const [version, commit] of [["v1.2.3", SHA], ["1.2.3 x", SHA], ["1.2.3", SHA.slice(0, 12)], ["1.2.3", SHA.toUpperCase()]]) {
      assert.equal(spawnSync("bash", [MANIFEST, "write", version, commit], { encoding: "utf8" }).status, 1, `${version} ${commit}`);
    }
  });

  // The check a git install runs is scripts/verify-release.ts, tested in
  // scripts/verify-release.test.ts; the dry run below runs it on a signed manifest.
});

describe("release.yml", () => {
  const release = jobs["release"].steps ?? [];
  const sign = jobs["sign"]?.steps ?? [];
  const artifacts = jobs["artifacts"].steps ?? [];
  const SECRET = "secrets.RELEASE_SIGNING_KEY";

  /** Every place in the workflow, at any level, whose text names the secret. */
  function secretHolders(node: unknown, at: string[] = []): string[] {
    if (typeof node === "string") return node.includes(SECRET) ? [at.join(".")] : [];
    if (Array.isArray(node)) return node.flatMap((v, i) => secretHolders(v, [...at, (v as Step)?.name ?? String(i)]));
    if (node && typeof node === "object") return Object.entries(node).flatMap(([k, v]) => secretHolders(v, [...at, k]));
    return [];
  }

  it("hands the secret to two steps' env and to nothing else: no workflow, job or other step env, no input, no script", () => {
    assert.deepEqual(secretHolders(doc).sort(), [
      "jobs.release.steps.Check the release signing key.env.RELEASE_SIGNING_KEY",
      "jobs.sign.steps.Sign the update payloads.env.RELEASE_SIGNING_KEY",
    ]);
  });

  it("proves the signing key before it tags, on every run that releases, with only the listed steps before it", () => {
    const check = release.find((s) => s.run?.trim() === "scripts/sign-release-assets.sh --check");
    assert.ok(check, "no step runs sign-release-assets.sh --check");
    assert.equal(check.if, "steps.version.outputs.skip == 'false'", "the same condition as the push: a run that releases checks the key");
    const at = release.indexOf(check);
    assert.ok(at < release.findIndex((s) => s.id === "push"), "the key is checked before anything is pushed");
    // An allowlist, not a search for npm: any step added before the check, by
    // whatever means it installs or runs code, has to be added here on purpose.
    assert.deepEqual(release.slice(0, at + 1).map(stepId), [
      "uses actions/checkout",
      "Set up Node (uses actions/setup-node)",
      "Mark the verified commit",
      "Decide the version",
      "Check the release signing key",
    ]);
    // Its shell, for real: a missing secret stops it, and the right one passes.
    const missing = runStep(check, {});
    assert.equal(missing.status, 1);
    assert.match(missing.out, /::error title=Release signing::the RELEASE_SIGNING_KEY secret is not set/);
    const good = runStep(check, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(good.status, 0, good.out);
  });

  it("signs in a job of its own that installs and runs nothing it does not list", () => {
    assert.ok(jobs["sign"], "no sign job");
    assert.deepEqual(needsOf(jobs["sign"]).sort(), ["archives", "helper", "helper-fallback", "release"]);
    // What the `if` decides, not what it contains: whatever the jobs it waits for did (it
    // reads none of their results but the helper's), and only for a published tag.
    assert.doesNotMatch(jobs["sign"].if ?? "", /archives/);
    for (const helperResult of ["success", "failure", "cancelled", "skipped"]) {
      assert.equal(evaluate(jobs["sign"].if ?? "", { published: "true", present: "true", helperResult }), true, `the helper job's ${helperResult} skips signing`);
      assert.equal(evaluate(jobs["sign"].if ?? "", { published: "false", present: "true", helperResult }), false, "signs without a published tag");
    }
    // Exactly these steps, and the signing step runs exactly these commands.
    assert.deepEqual(sign.map(stepId), [
      "uses actions/checkout",
      "Fetch the Mac output helper (uses actions/download-artifact)",
      "Fetch the built pages (uses actions/download-artifact)",
      "Sign the update payloads",
      "uses actions/upload-artifact",
    ]);
    // The signing step's own shell, in a jail: git for real on the tagged tree, the two
    // scripts it calls stood in for (they are run for real below), and nothing else on PATH.
    // So what it runs is what it invokes, in order, with these arguments: not the words its
    // lines start with, which a `; cmd` or a `$(cmd)` mid-line, or a dead branch, gets past.
    assert.ok(signStep?.run, "no signing step");
    tagged(LAUNCHER);
    payload("helper-dist/StageUtilityOutput-arm64.zip", "arm");
    payload("helper-dist/StageUtilityOutput-x86_64.zip", "x86");
    payload("web-dist/web-build.tar.gz", "pages");
    const jail = new StepJail({ real: ["git"], recordPlumbing: true });
    try {
      jail.file(tree, "scripts/release-manifest.sh", 'printf "v%s %s\\n" "$2" "$3"');
      jail.file(tree, "scripts/sign-release-assets.sh");
      const commit = taggedCommit();
      const r = jail.run(signStep.run, { cwd: tree, env: { RELEASE_SIGNING_KEY: "a key", V: "1.2.3", COMMIT: commit }, name: signStep.name!, noBuild: true });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(jail.calls(), [
        ["mkdir", "-p", "payloads"],
        ["git", "show", "v1.2.3:scripts/kiosk/kiosk-windows.ps1"],
        ["git", "rev-parse", "v1.2.3^{commit}"],
        ["mkdir", "-p", "sig-dist"],
        ["scripts/release-manifest.sh", "write", "1.2.3", commit],
        // Hashed, and nothing else: no tar, no gzip.
        ["scripts/release-manifest.sh", "web-build", "1.2.3", commit, "web-dist/web-build.tar.gz"],
        ["scripts/sign-release-assets.sh", "sig-dist", "payloads/kiosk-windows.ps1", "sig-dist/release-commit.txt", "helper-dist/StageUtilityOutput-arm64.zip", "helper-dist/StageUtilityOutput-x86_64.zip", "sig-dist/web-build.txt"],
      ]);
    } finally {
      jail.dispose();
    }
    assert.equal(signStep?.env?.["COMMIT"], "${{ needs.release.outputs.commit }}", "the manifest names the commit the release job tagged");
    const checkout = sign.find((s) => s.uses?.startsWith("actions/checkout@"));
    assert.equal(checkout?.with?.["ref"], "v${{ needs.release.outputs.version }}");
    assert.equal(checkout?.with?.["persist-credentials"], false);
  });

  /** The version the tree is tagged at: 1.2.3, but for a test that cuts another. */
  let cutting = "1.2.3";

  /** A tree that is a git repository with the launcher tagged v<cutting>, and the scripts the steps call. */
  function tagged(launcher: Buffer): void {
    payload("scripts/kiosk/kiosk-windows.ps1", launcher);
    fs.copyFileSync(KEY.publicFile(), path.join(tree, "scripts", "kiosk", "release-signing.pub.pem"));
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "v"], ["tag", `v${cutting}`]]) git(tree, args);
  }

  /** The commit v<cutting> is at in `tree`. */
  const taggedCommit = () => git(tree, ["rev-parse", `v${cutting}^{commit}`]);

  /** A step's shell, run in `tree` in a jail (git and openssl for real) with the signing script where the checkout has it. */
  function runStep(step: Step, env: Record<string, string>) {
    installSigner();
    return runJailed(step.run!, { cwd: tree, env: { V: "1.2.3", RUNNER_TEMP: tmp, TMPDIR: tmp, ...env }, name: step.name ?? stepId(step), noBuild: true, linked: ["git", "openssl"] });
  }

  /** The manifest script where the checkout has it. */
  function installManifest(): void {
    fs.mkdirSync(path.join(tree, "scripts"), { recursive: true });
    fs.copyFileSync(MANIFEST, path.join(tree, "scripts", "release-manifest.sh"));
    fs.chmodSync(path.join(tree, "scripts", "release-manifest.sh"), 0o755);
  }

  /** The signing step, which also runs the manifest script and is told the tagged commit. */
  function runSign(step: Step, env: Record<string, string>) {
    installManifest();
    return runStep(step, { COMMIT: taggedCommit(), ...env });
  }

  const signStep = sign.find((s) => s.name === "Sign the update payloads");
  const create = artifacts.find((s) => s.name === "Create the release with its assets");
  const choose = artifacts.find((s) => s.name === "Choose the release's assets");
  const LAUNCHER = Buffer.from("Write-Output 'launcher'\n");

  // A manifest that could not be written is not signed: the step fails before the signing
  // script, and the upload after it (no status function) does not hand anything on.
  it("fails, signing nothing, when the release manifest cannot be written, and uploads nothing after it", () => {
    assert.ok(signStep?.run, "no signing step");
    tagged(LAUNCHER);
    const jail = new StepJail({ real: ["git"] });
    try {
      jail.file(tree, "scripts/release-manifest.sh", 'echo "release-manifest.sh: refused" >&2; exit 1');
      jail.file(tree, "scripts/sign-release-assets.sh");
      const r = jail.run(signStep.run, { cwd: tree, env: { RELEASE_SIGNING_KEY: "a key", V: "1.2.3", COMMIT: taggedCommit() }, name: signStep.name!, noBuild: true });
      assert.notEqual(r.status, 0, `a manifest that was not written was signed: ${r.out}`);
      assert.deepEqual(jail.calls().filter((c) => c[0].startsWith("scripts/")).map((c) => c[0]), ["scripts/release-manifest.sh"]);
    } finally {
      jail.dispose();
    }
    const later = sign.slice(sign.indexOf(signStep) + 1);
    assert.deepEqual(later.map(stepId), ["uses actions/upload-artifact"]);
    for (const st of later) assert.doesNotMatch(st.if ?? "", /\b(always|failure|cancelled|success)\s*\(/, `${stepId(st)} runs after a failed signing step`);
  });

  it("signs the tagged launcher, not the workspace's, and the helper's zips after they are fetched", () => {
    assert.ok(signStep?.run);
    const download = sign.findIndex((s) => s.uses?.startsWith("actions/download-artifact@"));
    assert.ok(download >= 0 && sign.indexOf(signStep) > download, "signed after the helper's zips are downloaded");
    assert.equal(sign[download].if, undefined, "signs every architecture that built, whether or not the other did");
    tagged(LAUNCHER);
    // The workspace differs from the tag: what is signed must be the tag's.
    fs.writeFileSync(path.join(tree, "scripts", "kiosk", "kiosk-windows.ps1"), "Write-Output 'changed after the tag'\r\n");
    payload("helper-dist/StageUtilityOutput-arm64.zip", "arm");
    payload("helper-dist/StageUtilityOutput-x86_64.zip", "x86");
    const r = runSign(signStep, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(fs.readdirSync(path.join(tree, "sig-dist")).sort(), ["StageUtilityOutput-arm64.zip.sig", "StageUtilityOutput-x86_64.zip.sig", "kiosk-windows.ps1.sig", "release-commit.txt", "release-commit.txt.sig"]);
    assert.ok(crypto.verify("sha256", LAUNCHER, KEY.publicPem, fs.readFileSync(path.join(tree, "sig-dist", "kiosk-windows.ps1.sig"))), "the tagged launcher's signature");
    assert.ok(crypto.verify("sha256", Buffer.from("arm"), KEY.publicPem, fs.readFileSync(path.join(tree, "sig-dist", "StageUtilityOutput-arm64.zip.sig"))));
  });

  it("signs the launcher alone when no helper was built, and fails without the secret", () => {
    tagged(LAUNCHER);
    const r = runSign(signStep!, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(fs.readdirSync(path.join(tree, "sig-dist")).sort(), ["kiosk-windows.ps1.sig", "release-commit.txt", "release-commit.txt.sig"]);
    fs.rmSync(path.join(tree, "sig-dist"), { recursive: true });
    const missing = runSign(signStep!, {});
    assert.equal(missing.status, 1);
    assert.match(missing.out, /the RELEASE_SIGNING_KEY secret is not set/);
  });

  // The manifest goes into the release-signatures artifact beside its signature, so a
  // release published by hand from the run's artifacts attaches the bytes that were signed.
  it("signs a manifest naming the tag and the commit the release job tagged, which a git install checks byte for byte, and hands it on beside its signature", () => {
    tagged(LAUNCHER);
    const r = runSign(signStep!, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(r.status, 0, r.out);
    const manifest = fs.readFileSync(path.join(tree, "sig-dist", "release-commit.txt"), "utf8");
    assert.equal(manifest, `v1.2.3 ${taggedCommit()}\n`);
    const sig = path.join(tree, "sig-dist", "release-commit.txt.sig");
    assert.ok(crypto.verify("sha256", Buffer.from(manifest), KEY.publicPem, fs.readFileSync(sig)));
    // The check update.sh and update.ps1 run on it, with the installed key.
    const check = spawnSync(process.execPath, ["--no-warnings", path.join(HERE, "verify-release.ts"), "check", path.join(tree, "sig-dist", "release-commit.txt"), sig, KEY.publicFile(), "v1.2.3", taggedCommit()], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stdout + check.stderr);
  });

  it("signs the line naming the page archive's hash, which a git install checks, and hands it on beside its signature", (t) => {
    tagged(LAUNCHER);
    const archive = packedPages(scratchDir(t), pages("new"));
    payload("web-dist/web-build.tar.gz", archive);
    const r = runSign(signStep!, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(fs.readdirSync(path.join(tree, "sig-dist")).sort(), ["kiosk-windows.ps1.sig", "release-commit.txt", "release-commit.txt.sig", "web-build.txt", "web-build.txt.sig"]);
    const at = (name: string) => path.join(tree, "sig-dist", name);
    assert.equal(fs.readFileSync(at("web-build.txt"), "utf8"), lineFor("v1.2.3", taggedCommit(), archive));
    // Installed servers compare the manifest byte for byte: the pages add nothing to it.
    assert.equal(fs.readFileSync(at("release-commit.txt"), "utf8"), `v1.2.3 ${taggedCommit()}\n`);
    const check = spawnSync(process.execPath, ["--no-warnings", path.join(HERE, "fetch-web-build.ts"), "check", at("web-build.txt"), at("web-build.txt.sig"), KEY.publicFile(), "v1.2.3", taggedCommit(), path.join(tree, "web-dist", "web-build.tar.gz")], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stdout + check.stderr);
  });

  it("signs the rest, and says so, when the archives job left no pages", () => {
    tagged(LAUNCHER);
    payload("helper-dist/StageUtilityOutput-arm64.zip", "arm");
    const r = runSign(signStep!, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(fs.readdirSync(path.join(tree, "sig-dist")).sort(), ["StageUtilityOutput-arm64.zip.sig", "kiosk-windows.ps1.sig", "release-commit.txt", "release-commit.txt.sig"]);
    assert.match(r.out, /^\[release\] the archives job left no web-build\.tar\.gz, so v1\.2\.3 gets no web-build\.txt; signing the rest$/m);
  });

  it("hands the sign and artifacts jobs the page archive alone, or nothing when it was not packed", () => {
    const archives = jobs["archives"].steps ?? [];
    const upload = archives.find((s) => s.uses?.startsWith("actions/upload-artifact@") && s.with?.["path"] === "web-dist/");
    assert.equal(upload?.with?.["name"], "web-build");
    assert.equal(archives.find((s) => s.with?.["name"] === "archives")?.with?.["path"], "dist/", "the platform archives' artifact holds dist/ alone");
    for (const steps of [sign, artifacts]) {
      const step = steps.find((s) => s.name === "Fetch the built pages");
      // By pattern: a name that is not there fails the step, and with it the job.
      assert.deepEqual([step?.if, step?.with], [undefined, { pattern: "web-build", "merge-multiple": true, path: "web-dist" }]);
    }
  });

  // The case by name: the archives job is red, with its platform archives already on the run.
  it("a pack that fails after the platform archives are uploaded leaves sign and artifacts running, with the archives to publish", () => {
    const archives = jobs["archives"].steps ?? [];
    const uploaded = (name: string) => archives.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@") && s.with?.["name"] === name);
    const packing = archives.findIndex((s) => s.name === "Pack the pages for git installs");
    assert.ok(uploaded("archives") >= 0 && uploaded("archives") < packing, "a pack that fails would keep the platform archives off the run");
    assert.ok(packing < uploaded("web-build"));
    for (const st of archives.slice(uploaded("archives"))) assert.equal(st.if, undefined);

    // What waits for that red job runs all the same: neither `if` reads its result.
    for (const name of ["sign", "artifacts"]) {
      assert.ok(needsOf(jobs[name]).includes("archives"), name);
      assert.equal(evaluate(jobs[name].if!, { published: "true", present: "true" }), true, name);
    }
    // sign: the page archive it asks for by pattern is not there, and it signs the rest.
    tagged(LAUNCHER);
    const signing = runSign(signStep!, { RELEASE_SIGNING_KEY: KEY.privatePem });
    assert.equal(signing.status, 0, signing.out);
    // artifacts: the archives it asks for by name are there, and no step before the create
    // looks at the archives job's result.
    const before = artifacts.slice(0, artifacts.findIndex((s) => s.name === "Create the release with its assets"));
    assert.equal(before.find((s) => s.name === "Fetch the archives")?.with?.["name"], "archives");
    for (const st of artifacts) assert.doesNotMatch(JSON.stringify([st.if, st.env]), /needs\.archives/, st.name);
  });

  // The step's own shell, and the reader that takes what it made.
  it("packs the pages after the archives are assembled, in a form a git install reads, from the two folders alone", () => {
    const archives = jobs["archives"].steps ?? [];
    const at = (run: RegExp) => archives.findIndex((s) => run.test(s.run?.trim() ?? ""));
    const packing = at(/^scripts\/pack-web-build\.sh /);
    // build-artifacts.sh stops the job when the ServiceCue page is missing or the build is stale.
    assert.ok(packing > at(/^scripts\/build-artifacts\.sh "\$V" dist$/), "the pages are packed before their build is checked");
    assert.equal(archives[packing]!.if, undefined);
    const files = pages("new");
    for (const [name, text] of Object.entries({ ...files, "server.mjs": "not a page", "servicecue.failed": "x" })) payload(`build/${name}`, text);
    fs.mkdirSync(path.join(tree, "scripts"), { recursive: true });
    // The packing command reads its archive back with the updater's own reader.
    for (const f of ["scripts/pack-web-build.sh", "scripts/fetch-web-build.ts", "scripts/verify-release.ts", "scripts/update-log-text.ts", "scripts/is-main.ts", "main/services/github-repo.ts"]) {
      fs.mkdirSync(path.dirname(path.join(tree, f)), { recursive: true });
      fs.copyFileSync(path.join(HERE, "..", f), path.join(tree, f));
    }
    fs.chmodSync(path.join(tree, "scripts", "pack-web-build.sh"), 0o755);
    const r = runJailed(archives[packing]!.run!, { cwd: tree, name: archives[packing]!.name!, noBuild: true, linked: ["tar", "gzip", "node"] });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(fs.readdirSync(path.join(tree, "web-dist")), ["web-build.tar.gz"]);
    assert.ok(!fs.existsSync(path.join(tree, "dist")), "nothing is added to the platform archives");
    const got = readWebBuild(fs.readFileSync(path.join(tree, "web-dist", "web-build.tar.gz")), "v1.2.3");
    assert.deepEqual(Object.fromEntries(got.map((f) => [f.path, f.bytes.toString()]).sort()), files);
  });

  it("signs no manifest for a tag that moved since the release job pushed it", () => {
    tagged(LAUNCHER);
    const r = runSign(signStep!, { RELEASE_SIGNING_KEY: KEY.privatePem, COMMIT: "b".repeat(40) });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /::error title=Release signing::v1\.2\.3 is not at b{40}, the commit the release job tagged, so its manifest is not signed\./);
    assert.ok(!fs.existsSync(path.join(tree, "sig-dist")), "nothing is signed");
  });

  it("runs the signing dry run in the gate, before anything is tagged, and the dry run passes", () => {
    const gate = jobs["verify-checks"]?.steps ?? [];
    const dry = gate.find((s) => s.run?.trim() === "scripts/release-signing-dry-run.sh");
    assert.ok(dry, "the gate does not run scripts/release-signing-dry-run.sh");
    assert.equal(dry.env, undefined, "the dry run is given nothing: no secret, no key");
    // It runs scripts/verify-release.ts with node, which tooling-invocations.test.ts cannot
    // see through the script's own path: Node 24 must be set up before it.
    const node = gate.findIndex((s) => s.uses?.startsWith("actions/setup-node@"));
    assert.ok(node >= 0 && node < gate.indexOf(dry), "actions/setup-node runs before the dry run");
    assert.ok(Number(String(gate[node].with?.["node-version"])) >= 24, "with Node 24 or later");
    const r = spawnSync("bash", [DRY_RUN], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", TMPDIR: tmp } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const refused of ["a manifest changed after signing", "a signature checked against another key", "a manifest for another tag", "a manifest for another commit", "pages other than the ones signed", "a web-build.txt changed after signing to name them", "pages checked against another key", "another tag's pages", "another commit's pages"]) {
      assert.match(r.stdout, new RegExp(`^refused, ${refused}: `, "m"));
    }
    assert.deepEqual(fs.readdirSync(tmp), [], "the throwaway keys are removed");
  });

  it("hands its signatures to the artifacts job, which waits for it and fetches them only from a sign job that succeeded", () => {
    const upload = sign.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    const fetchSigs = artifacts.find((s) => s.name === "Fetch the release signatures");
    assert.ok(upload && fetchSigs);
    assert.equal(fetchSigs.with?.["name"], upload.with?.["name"]);
    assert.equal(fetchSigs.with?.["path"], "sig-dist");
    assert.equal(fetchSigs.if, "${{ needs.sign.result == 'success' }}");
    assert.ok(needsOf(jobs["artifacts"]).includes("sign"));
    assert.ok(artifacts.indexOf(fetchSigs) < artifacts.indexOf(choose!));
    // The choose step writes the manifest it checks the signature over from this; runCreate passes its own.
    assert.equal(choose?.env?.["COMMIT"], "${{ needs.release.outputs.commit }}", "the choose step is not given the commit the release job tagged");
  });

  const check = artifacts.find((s) => s.name === "Check the release is complete");
  const PAGES = "the page archive";

  /**
   * The choose, completeness-check and create steps' shells in the order the job runs them,
   * on one RUNNER_TEMP, with `gh` stood in for. The create is run whatever the check said,
   * so each of the two is held to refusing an unsigned release on its own. A prerelease
   * when the version is one, as FIRST_SIGNED is.
   */
  function runCreate(populate: () => void, version = "1.2.3"): { status: number | null; err: string; attached: string[]; check: { status: number | null; out: string; summary: string } } {
    cutting = version;
    try {
      tagged(LAUNCHER);
      installSigner();
      installManifest();
      // The completeness check runs scripts/release-assets.ts from the checkout.
      for (const f of ["release-assets.ts", "is-main.ts"]) fs.copyFileSync(path.join(HERE, f), path.join(tree, "scripts", f));
      // The workspace differs from the tag: the set must verify against the tag's.
      fs.writeFileSync(path.join(tree, "scripts", "kiosk", "kiosk-windows.ps1"), "Write-Output 'changed after the tag'\r\n");
      for (const p of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"]) payload(`dist/stage-utility-${version}-${p}.tar.gz`, "x");
      payload("web-dist/web-build.tar.gz", PAGES);
      populate();
      // The create step checks the tag on GitHub; here it is where the release job pushed it.
      const { commit } = pushedTag(tree, `v${version}`);
      const script = create!.run!.replaceAll("/tmp/notes.md", path.join(tree, "notes.md"));
      const pre = version.includes("-") ? "true" : "false";
      const env = { GH_TOKEN: "x", V: version, LAST: "v1.2.2", STABLE: "v1.2.0", PRE: pre, LATEST: "true", RUNNER_TEMP: tmp, COMMIT: commit };
      // Each step in a jail: the choose with git and openssl, the check with the real node
      // (scripts/release-assets.ts), the create with gh and node (the notes) stood in for.
      const chosen = runJailed(choose!.run!, { cwd: tree, env, name: choose!.name!, noBuild: true, linked: ["git", "openssl"] });
      assert.equal(chosen.status, 0, chosen.out);
      // The tree has no helper build script.
      const checked = runJailed(check!.run!, {
        cwd: tree,
        env: { V: version, PRE: pre, RELEASE_RESULT: "success", GATE_RESULT: "success", PUBLISHED: "false", RUNNER_TEMP: tmp, ARCHES: "arm64 x86_64" },
        name: check!.name!,
        noBuild: true,
        linked: ["node"],
      });
      const r = runJailed(script, { cwd: tree, env, name: create!.name!, noBuild: true, linked: ["git"], stubs: { gh: "exit 0", node: "exit 0" } });
      const args = r.calls.filter((c) => c[0] === "gh").flatMap((c) => c.slice(1));
      return {
        status: r.status,
        err: chosen.out + r.out,
        attached: args.map((a) => a.replace(`${tmp}/`, "$RUNNER_TEMP/")).filter((a) => /^(dist|helper-dist|sig-dist|web-dist|\$RUNNER_TEMP)\//.test(a)).sort(),
        check: { status: checked.status, out: checked.out, summary: checked.summary },
      };
    } finally {
      cutting = "1.2.3";
    }
  }
  const sigOf = (name: string, bytes: Buffer | string, key = KEY) => payload(`sig-dist/${name}.sig`, key.sign(bytes));
  const UNSIGNED = /::error title=Release signing::v[\w.-]+ is not published: (.+)\. A release is published signed or not at all; re-run `sign` from its own page on this run, which re-runs this job after it\./;
  /** The check's stop for a release without its signatures: the files, why, and the job to re-run. */
  const CHECK_UNSIGNED = /::error title=Release assets::\[release\] v[\w.-]+ is not published: it is missing (.+?), and a release is published signed or not at all, a beta included \((.+?)\)\. Re-run failed jobs on this run: .*`sign` makes these files/;
  /** The manifest the sign job signs for the tree runCreate tags. */
  const manifestOf = () => `v${cutting} ${taggedCommit()}\n`;
  const ARCHIVES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"].map((p) => `dist/stage-utility-1.2.3-${p}.tar.gz`);

  /** The signature of the line that names the page archive runCreate lays out, or of another. */
  const sigOfPages = (line = lineFor(`v${cutting}`, taggedCommit(), Buffer.from(PAGES)), key = KEY) => sigOf("web-build.txt", line, key);

  it("attaches a whole set that verifies to the one release-create call", () => {
    const r = runCreate(() => {
      sigOfPages();
      payload("helper-dist/StageUtilityOutput-arm64.zip", "a");
      sigOf("StageUtilityOutput-arm64.zip", "a");
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOf("release-commit.txt", manifestOf());
    });
    assert.equal(r.status, 0, r.err);
    assert.doesNotMatch(r.err, /title=Release signing/);
    assert.equal(r.check.status, 0, r.check.out);
    assert.doesNotMatch(r.check.out, /::error/);
    assert.deepEqual(r.attached, ["$RUNNER_TEMP/payloads/release-commit.txt", ...ARCHIVES, "helper-dist/StageUtilityOutput-arm64.zip", "sig-dist/StageUtilityOutput-arm64.zip.sig", "sig-dist/kiosk-windows.ps1.sig", "sig-dist/release-commit.txt.sig", "$RUNNER_TEMP/payloads/web-build.txt", "sig-dist/web-build.txt.sig", "web-dist/web-build.tar.gz"].sort());
    assert.equal(fs.readFileSync(path.join(tmp, "payloads", "web-build.txt"), "utf8"), lineFor("v1.2.3", taggedCommit(), Buffer.from(PAGES)), "the line attached is the one the sign job signed");
    assert.equal(fs.readFileSync(path.join(tmp, "payloads", "release-commit.txt"), "utf8"), manifestOf(), "the manifest attached is the line the sign job signed");
  });

  /** A set that is whole but for the pages, which the archives job did not pack. */
  const withoutPages = () => {
      fs.rmSync(path.join(tree, "web-dist"), { recursive: true });
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOf("release-commit.txt", manifestOf());
  };

  it("after a pack that failed once the platform archives were uploaded, publishes a beta, with the warning any missing asset gets naming all three files", () => {
    const beta = runCreate(withoutPages, "1.2.3-beta.4");
    assert.equal(beta.check.status, 0, beta.check.out);
    // The annotation and the summary line, not only a line in the step's log.
    const warning = "[release] v1.2.3-beta.4 published without: web-build.tar.gz, web-build.txt, web-build.txt.sig; a published release cannot be added to, so the next release carries them";
    assert.ok(beta.check.out.split("\n").includes(`::error title=Release assets::${warning}`), beta.check.out);
    assert.equal(beta.check.summary.trim(), warning);
    assert.equal(beta.attached.filter((a) => a.startsWith("dist/")).length, 5, "with its platform archives");
    assert.equal(beta.status, 0, beta.err);
    assert.ok(beta.attached.length > 0 && !beta.attached.some((a) => a.includes("web-build")), beta.attached.join(" "));
  });

  it("after a pack that failed once the platform archives were uploaded, stops a stable release, naming all three files and the one job to re-run", () => {
    const stable = runCreate(withoutPages);
    assert.equal(stable.check.status, 1, stable.check.out);
    assert.match(stable.check.out, /^::error title=Release assets::\[release\] v1\.2\.3 is not published: it is missing web-build\.tar\.gz, web-build\.txt, web-build\.txt\.sig, .*; `archives` makes these files/m);
  });

  for (const [label, populate, why] of [
    ["pages with no signature of their line", () => {
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOf("release-commit.txt", manifestOf());
    }, /left 2 signature\(s\) for 3 payload\(s\)/],
    ...([
      ["another archive", () => sigOfPages(lineFor("v1.2.3-beta.4", taggedCommit(), Buffer.from("another")))],
      ["another commit", () => sigOfPages(lineFor("v1.2.3-beta.4", "c".repeat(40), Buffer.from(PAGES)))],
      ["another version", () => sigOfPages(lineFor("v1.2.3-beta.3", taggedCommit(), Buffer.from(PAGES)))],
      ["these pages, by another key", () => sigOfPages(undefined, OTHER_KEY)],
    ] as const).map(([of, sigPages]) => [`a web-build.txt signed for ${of}`, () => {
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOf("release-commit.txt", manifestOf());
      sigPages();
    }, /sig-dist\/web-build\.txt\.sig is missing or does not verify/] as const),
    ["no signatures, as after a sign job that failed", () => payload("helper-dist/StageUtilityOutput-arm64.zip", "a"), /the sign job left 0 signature\(s\) for 4 payload\(s\)/],
    ["a set missing the helper's", () => {
      payload("helper-dist/StageUtilityOutput-arm64.zip", "a");
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOf("release-commit.txt", manifestOf());
      sigOfPages();
    }, /left 3 signature\(s\) for 4 payload\(s\)/],
    ["a set missing the manifest's", () => {
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOfPages();
    }, /left 2 signature\(s\) for 3 payload\(s\)/],
    ["a signature by another key", () => {
      sigOfPages();
      sigOf("kiosk-windows.ps1", LAUNCHER, OTHER_KEY);
      sigOf("release-commit.txt", manifestOf());
    }, /sig-dist\/kiosk-windows\.ps1\.sig is missing or does not verify/],
    ["a signature of other bytes", () => {
      sigOfPages();
      sigOf("kiosk-windows.ps1", "Write-Output 'not the tagged one'\n");
      sigOf("release-commit.txt", manifestOf());
    }, /does not verify/],
    ["a manifest signature over another commit", () => {
      sigOfPages();
      sigOf("kiosk-windows.ps1", LAUNCHER);
      sigOf("release-commit.txt", `v1.2.3 ${"c".repeat(40)}\n`);
    }, /sig-dist\/release-commit\.txt\.sig is missing or does not verify/],
  ] as const) {
    // Every release the release job lets through is FIRST_SIGNED or later
    // (scripts/release-first-signed.ts), which a git install verifies: one published
    // unsigned is a release no box can take, so it is not published at all.
    // A beta: the check stops it too, and never says it was published without anything.
    it(`publishes nothing, and says why, for ${label}`, () => {
      const r = runCreate(populate, "1.2.3-beta.4");
      // The run page's summary says it: not published, never "published without".
      assert.doesNotMatch(r.check.summary, /published without/);
      assert.match(r.check.summary, /^\[release\] v1\.2\.3-beta\.4 is not published: .+a release is published signed or not at all, a beta included/m);
      assert.equal(r.check.status, 1, r.check.out);
      assert.doesNotMatch(r.check.out, /published without/);
      const stopped = CHECK_UNSIGNED.exec(r.check.out);
      assert.ok(stopped, r.check.out);
      assert.ok(stopped[1]!.split(", ").includes("release-commit.txt.sig"), stopped[1]);
      assert.match(stopped[2]!, why);
      assert.equal(r.status, 1, r.err);
      assert.match(r.err, UNSIGNED);
      assert.match(UNSIGNED.exec(r.err)?.[1] ?? "", why);
      assert.deepEqual(r.attached, [], "gh release create is not run");
    });
  }

  // The choose step writes the manifest from COMMIT, the release job's output. With none it
  // cannot, so nothing of the set is attached and the marker the check and the create stop
  // on is written; a second run in the same RUNNER_TEMP with a whole set clears it.
  it("attaches no signature set and marks the release unsigned when the release job handed over no commit, and clears the mark once one signs", () => {
    tagged(LAUNCHER);
    installSigner();
    installManifest();
    payload("dist/stage-utility-1.2.3-linux-x64.tar.gz", "x");
    sigOf("kiosk-windows.ps1", LAUNCHER);
    sigOf("release-commit.txt", manifestOf());
    const marker = path.join(tmp, "release-unsigned");
    const chose = (commit: string) => {
      const r = runJailed(choose!.run!, { cwd: tree, env: { V: "1.2.3", COMMIT: commit, RUNNER_TEMP: tmp }, name: choose!.name!, noBuild: true, linked: ["git", "openssl"] });
      assert.equal(r.status, 0, r.out);
      return fs.readFileSync(path.join(tmp, "release-assets"), "utf8").split("\n").filter(Boolean);
    };
    assert.deepEqual(chose(""), ["dist/stage-utility-1.2.3-linux-x64.tar.gz"], "a set attached with no commit to check the manifest against");
    assert.match(fs.readFileSync(marker, "utf8"), /^the release manifest could not be written for v1\.2\.3 at ''$/m);
    assert.ok(chose(taggedCommit()).some((a) => a.endsWith("release-commit.txt.sig")), "a whole set is attached once the commit is given");
    assert.ok(!fs.existsSync(marker), "the unsigned mark outlived a run that signed");
  });

  // The release FIRST_SIGNED names is the one every git install starts verifying at, and
  // scripts/release-first-signed.ts stops every later cut while it has no signed manifest.
  // Two layers hold it: the completeness check stops it, and the create refuses it on its own.
  it(`never publishes FIRST_SIGNED (${FIRST_SIGNED}) without its manifest and signature: the check stops it, and the create refuses it`, () => {
    const version = FIRST_SIGNED.slice(1);
    const v = version.replaceAll(".", "\\.");
    const r = runCreate(() => sigOf("kiosk-windows.ps1", LAUNCHER), version);
    assert.equal(r.check.status, 1, `the completeness check let ${FIRST_SIGNED} through unsigned: ${r.check.out}`);
    assert.match(r.check.out, new RegExp(`::error title=Release assets::\\[release\\] v${v} is not published: it is missing kiosk-windows\\.ps1\\.sig, release-commit\\.txt, release-commit\\.txt\\.sig, web-build\\.txt, web-build\\.txt\\.sig, and a release is published signed or not at all`));
    assert.equal(r.status, 1, `the create published ${FIRST_SIGNED} unsigned: ${r.err}`);
    assert.match(r.err, new RegExp(`::error title=Release signing::v${v} is not published: `));
    assert.deepEqual(r.attached, [], "gh release create is not run");
  });
});

// FIRST_SIGNED is a constant in the tree; the release job checks it against the release
// before it tags. The step's own shell is run on a scratch checkout holding the scripts it
// runs and a release-tags.ts whose FIRST_SIGNED is v1.2.3, with GitHub's release
// downloads stood in for (the same two hops verify-release.ts makes for a git install).
describe("release.yml checks FIRST_SIGNED before it tags", () => {
  const release = jobs["release"].steps ?? [];
  const step = release.find((s) => s.name === "Check FIRST_SIGNED against this release");
  const DOWNLOAD = "https://github.com/";
  const ASSET = "https://release-assets.githubusercontent.com/";

  it("runs on every release, after the signing key is proved and before anything is pushed", () => {
    assert.ok(step?.run, "no step checks FIRST_SIGNED");
    assert.equal(step.if, "steps.version.outputs.skip == 'false'");
    assert.equal(step.env?.["V"], "${{ steps.version.outputs.version }}");
    const at = release.indexOf(step);
    assert.ok(at > release.findIndex((s) => s.run?.trim() === "scripts/sign-release-assets.sh --check"), "after the key check");
    assert.ok(at < release.findIndex((s) => s.id === "push"), "before the push");
  });

  /** The step's shell on a checkout with FIRST_SIGNED v1.2.3 and, when `published` is
   *  given, a v1.2.3 tag whose release publishes what it returns for the tagged commit. */
  function cut(version: string, published?: (commit: string) => Record<string, Buffer | string>, { unreachable = false, answers }: { unreachable?: boolean; answers?: { status: number; body: string } } = {}) {
    const g = (args: string[]) => {
      return git(tree, args);
    };
    // A fresh checkout and release each time, so a test can cut more than once.
    for (const d of [tree, path.join(tmp, "assets")]) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(tree);
    for (const f of ["release-first-signed.ts", "verify-release.ts", "is-main.ts", "update-log-text.ts"]) payload(`scripts/${f}`, fs.readFileSync(path.join(HERE, f)));
    for (const f of ["github-repo.ts", "errors.ts"]) payload(`main/services/${f}`, fs.readFileSync(path.join(REPO, "main", "services", f)));
    const tags = fs.readFileSync(path.join(REPO, "main", "services", "release-tags.ts"), "utf8");
    const pinned = tags.replace(/export const FIRST_SIGNED = "[^"]+";/, 'export const FIRST_SIGNED = "v1.2.3";');
    assert.notEqual(pinned, tags, "release-tags.ts declares FIRST_SIGNED as a string constant");
    payload("main/services/release-tags.ts", pinned);
    payload("scripts/kiosk/release-signing.pub.pem", KEY.publicPem);
    g(["init", "-q"]);
    g(["add", "."]);
    g(["commit", "-q", "-m", "v"]);
    const assets = path.join(tmp, "assets");
    if (published) {
      g(["tag", "v1.2.3"]);
      for (const [name, bytes] of Object.entries(published(g(["rev-parse", "HEAD"])))) {
        fs.mkdirSync(path.join(assets, "v1.2.3"), { recursive: true });
        fs.writeFileSync(path.join(assets, "v1.2.3", name), bytes);
      }
    }
    const stub = path.join(tmp, "fetch-stub.mjs");
    fs.writeFileSync(
      stub,
      `import fs from "node:fs";
const assets = ${JSON.stringify(assets)};
globalThis.fetch = async (input) => {
  if (${unreachable}) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
  if (${JSON.stringify(answers ?? null)}) return new Response(${JSON.stringify(answers?.body ?? "")}, { status: ${answers?.status ?? 200} });
  const url = String(input);
  if (url.startsWith(${JSON.stringify(ASSET)})) {
    const file = assets + "/" + url.slice(${ASSET.length});
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response("", { status: 404 });
  }
  const m = /\\/releases\\/download\\/(.+)$/.exec(url);
  if (url.startsWith(${JSON.stringify(DOWNLOAD)}) && m && fs.existsSync(assets + "/" + m[1])) {
    return new Response(null, { status: 302, headers: { location: ${JSON.stringify(ASSET)} + m[1] } });
  }
  return new Response("", { status: 404 });
};
`,
    );
    // node and git for real (release-first-signed.ts asks git for the tag); GitHub through the fetch stub.
    const r = runJailed(step!.run!, { cwd: tree, env: { V: version, TMPDIR: tmp, NODE_OPTIONS: `--import=${stub}` }, name: step!.name!, noBuild: true, linked: ["git", "node"] });
    return { status: r.status, out: r.out };
  }
  const REFUSED = /^::error title=First signed release::(.+)$/m;

  it("lets the first signed release itself through, and any later one before it is tagged", () => {
    for (const version of ["1.2.3", "1.2.4", "2.0.0-beta.1"]) {
      const r = cut(version);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, new RegExp(`^\\[release\\] FIRST_SIGNED is v1\\.2\\.3; v${version.replaceAll(".", "\\.")} is signed$`, "m"));
    }
  });

  it("refuses a cut older than FIRST_SIGNED, which would name a signed release as unsigned", () => {
    for (const version of ["1.2.2", "1.2.3-beta.9"]) {
      const r = cut(version);
      assert.equal(r.status, 1, r.out);
      assert.match(REFUSED.exec(r.out)?.[1] ?? r.out, new RegExp(`^FIRST_SIGNED in main/services/release-tags\\.ts is v1\\.2\\.3, newer than v${version.replaceAll(".", "\\.")}, the signed release this run cuts\\. Set it to v${version.replaceAll(".", "\\.")}$`));
    }
  });

  it("lets a later release through once FIRST_SIGNED is released with its signed manifest", () => {
    const r = cut("1.2.4", (c) => ({ "release-commit.txt": `v1.2.3 ${c}\n`, "release-commit.txt.sig": KEY.sign(`v1.2.3 ${c}\n`) }));
    assert.equal(r.status, 0, r.out);
  });

  // FIRST_SIGNED tagged with no release-commit.txt: a run that stopped before it was signed
  // (signed or not at all leaves the tag with no release), or a release published without
  // one (by an older workflow, or by hand). Either way every later cut stops here, and the
  // error says how out of each.
  it("refuses when FIRST_SIGNED is tagged with no signed manifest on GitHub, naming the sign re-run and the FIRST_SIGNED to set", () => {
    const r = cut("1.2.4", () => ({}));
    assert.equal(r.status, 1, r.out);
    assert.equal(r.out.match(/::error/g)?.length, 1, "one error");
    assert.equal(
      REFUSED.exec(r.out)?.[1],
      "FIRST_SIGNED in main/services/release-tags.ts is v1.2.3, which is tagged but has no signed manifest on GitHub (could not download release-commit.txt for v1.2.3 (HTTP 404)), so this run cuts nothing. If v1.2.3 was tagged and never published, its run having stopped before it was signed, re-run `sign` from its own page on that run within 7 days, which publishes v1.2.3 signed, then rerun this one. If it was published without its manifest, or its run can no longer publish it, set FIRST_SIGNED to v1.2.4, the release this run cuts",
    );
  });

  for (const [label, assets, why] of [
    ["a signed manifest naming another commit", () => ({ "release-commit.txt": `v1.2.3 ${"c".repeat(40)}\n`, "release-commit.txt.sig": KEY.sign(`v1.2.3 ${"c".repeat(40)}\n`) }), /the signed manifest names 'v1\.2\.3 c{40}', not v1\.2\.3 at [0-9a-f]{40}/],
    ["a manifest signed by another key, as after a rotation", (c: string) => ({ "release-commit.txt": `v1.2.3 ${c}\n`, "release-commit.txt.sig": OTHER_KEY.sign(`v1.2.3 ${c}\n`) }), /release-commit\.txt\.sig does not verify against the installed release signing key/],
  ] as const) {
    it(`refuses when FIRST_SIGNED is already released with ${label}, naming the FIRST_SIGNED to set`, () => {
      const r = cut("1.2.4", assets);
      assert.equal(r.status, 1, r.out);
      const said = REFUSED.exec(r.out)?.[1] ?? r.out;
      assert.match(said, /^FIRST_SIGNED in main\/services\/release-tags\.ts is v1\.2\.3, whose signed manifest does not verify against scripts\/kiosk\/release-signing\.pub\.pem in this tree \((.+)\)\. Set FIRST_SIGNED to v1\.2\.4, the release this run cuts$/);
      assert.match(said, why);
    });
  }

  it("refuses, saying to rerun and to set nothing, when GitHub cannot be reached", () => {
    const r = cut("1.2.4", (c) => ({ "release-commit.txt": `v1.2.3 ${c}\n` }), { unreachable: true });
    assert.equal(r.status, 1, r.out);
    assert.equal(
      REFUSED.exec(r.out)?.[1],
      "FIRST_SIGNED in main/services/release-tags.ts is v1.2.3, whose signed manifest could not be checked (could not download release-commit.txt for v1.2.3 (ECONNRESET)). Rerun this job",
    );
  });

  // Only a 404 says the manifest is not there. Any other failure from GitHub is GitHub (or
  // a limit, or a proxy) and says nothing about the release, so the advice is to rerun,
  // never to move FIRST_SIGNED.
  for (const status of [503, 403, 429]) {
    it(`refuses, saying to rerun and to set nothing, when GitHub answers HTTP ${status}`, () => {
      const r = cut("1.2.4", (c) => ({ "release-commit.txt": `v1.2.3 ${c}\n` }), { answers: { status, body: "" } });
      assert.equal(r.status, 1, r.out);
      const said = REFUSED.exec(r.out)?.[1] ?? r.out;
      assert.equal(
        said,
        `FIRST_SIGNED in main/services/release-tags.ts is v1.2.3, whose signed manifest could not be checked (could not download release-commit.txt for v1.2.3 (HTTP ${status})). Rerun this job`,
      );
      assert.doesNotMatch(said, /Set FIRST_SIGNED|set FIRST_SIGNED/);
    });
  }

  // A 200 that is not the manifest (an empty body, a proxy's or an error page's HTML) is
  // GitHub or the network in the way, not a release that was signed wrongly: still
  // refused, with the rerun advice.
  for (const [label, body, came] of [
    ["an empty body", "", "0 bytes"],
    ["an HTML error page", "<html><body>Bad gateway</body></html>", "37 bytes, starts '?html??body?Bad gateway?/body??/html?'"],
  ] as const) {
    it(`refuses, saying to rerun and to set nothing, when GitHub answers 200 with ${label}`, () => {
      const r = cut("1.2.4", (c) => ({ "release-commit.txt": `v1.2.3 ${c}\n` }), { answers: { status: 200, body } });
      assert.equal(r.status, 1, r.out);
      const said = REFUSED.exec(r.out)?.[1] ?? r.out;
      assert.equal(
        said,
        `FIRST_SIGNED in main/services/release-tags.ts is v1.2.3, whose signed manifest could not be checked (release-commit.txt for v1.2.3 came back empty or unreadable (${came})). Rerun this job`,
      );
      assert.doesNotMatch(said, /Set FIRST_SIGNED|set FIRST_SIGNED/);
    });
  }

  // Which advice each manifest gets. The signature is checked first, over the bytes as
  // they came: one signed by the key but not exactly its line is a verdict (set
  // FIRST_SIGNED), however it differs; one whose signature does not verify is a verdict
  // when it has a manifest's shape, and a rerun when it is no manifest at all, or its
  // signature is empty.
  const line = (c: string) => `v1.2.3 ${c}\n`;
  const signed = (bytes: (c: string) => string) => (c: string) => ({ "release-commit.txt": bytes(c), "release-commit.txt.sig": KEY.sign(bytes(c)) });
  const unsigned = (bytes: (c: string) => string) => (c: string) => ({ "release-commit.txt": bytes(c), "release-commit.txt.sig": KEY.sign("other bytes") });
  for (const [label, assets, advice] of [
    ["signed by the key with a second line", signed((c) => `${line(c)}extra\n`), "set"],
    ["signed by the key with a leading newline", signed((c) => `\n${line(c)}`), "set"],
    ["signed by the key with no trailing newline", signed((c) => `v1.2.3 ${c}`), "set"],
    ["signed by the key with CRLF", signed((c) => `v1.2.3 ${c}\r\n`), "set"],
    ["signed by the key with uppercase hex", signed((c) => `v1.2.3 ${c.toUpperCase()}\n`), "set"],
    ["of a manifest's shape with a garbage signature", (c: string) => ({ "release-commit.txt": line(c), "release-commit.txt.sig": crypto.randomBytes(384) }), "set"],
    ["of a manifest's shape signed by another key", (c: string) => ({ "release-commit.txt": line(c), "release-commit.txt.sig": OTHER_KEY.sign(line(c)) }), "set"],
    ["of a manifest's shape with a zero-byte signature", (c: string) => ({ "release-commit.txt": line(c), "release-commit.txt.sig": "" }), "rerun"],
    ["unsigned HTML", unsigned(() => "<!DOCTYPE html><html><body>Bad gateway</body></html>\n"), "rerun"],
    ["unsigned and empty", unsigned(() => ""), "rerun"],
    ["unsigned with a second line", unsigned((c) => `${line(c)}extra\n`), "rerun"],
    ["unsigned with a leading newline", unsigned((c) => `\n${line(c)}`), "rerun"],
  ] as const) {
    it(`a FIRST_SIGNED manifest ${label} stops the cut, saying to ${advice === "set" ? "set FIRST_SIGNED" : "rerun"}`, () => {
      const r = cut("1.2.4", assets);
      assert.equal(r.status, 1, r.out);
      const said = REFUSED.exec(r.out)?.[1] ?? r.out;
      if (advice === "set") {
        assert.match(said, /^FIRST_SIGNED in main\/services\/release-tags\.ts is v1\.2\.3, whose signed manifest does not verify against scripts\/kiosk\/release-signing\.pub\.pem in this tree \(.+\)\. Set FIRST_SIGNED to v1\.2\.4, the release this run cuts$/);
      } else {
        assert.match(said, /^FIRST_SIGNED in main\/services\/release-tags\.ts is v1\.2\.3, whose signed manifest could not be checked \(release-commit\.txt(\.sig)? for v1\.2\.3 came back empty or unreadable \(\d+ bytes?(, starts '.+')?\)\)\. Rerun this job$/);
        assert.doesNotMatch(said, /Set FIRST_SIGNED|set FIRST_SIGNED/);
      }
    });
  }

  // What a body that is no manifest starts with reaches the run's log. It cannot start a
  // workflow command of its own, or reach the terminal.
  for (const [label, body] of [["a newline and a workflow command", "\n::error::x\n"], ["an escape sequence", "\x1b[31m::set-output name=x::y\x1b[0m"]] as const) {
    it(`shows a body that starts with ${label} inert`, () => {
      const r = cut("1.2.4", unsigned(() => body));
      assert.equal(r.status, 1, r.out);
      assert.equal(r.out.match(/::error/g)?.length, 1, r.out);
      assert.doesNotMatch(r.out, /::error::x|::set-output/);
      assert.ok(!r.out.includes("\x1b"), "an escape reached the log");
      assert.match(REFUSED.exec(r.out)?.[1] ?? r.out, /came back empty or unreadable \(\d+ bytes, starts '[^']*'\)\)\. Rerun this job$/);
    });
  }
});
