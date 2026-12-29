import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { ARCHIVE_PLATFORMS, expectedAssets, jobsFor, missingAssets, missingLine } from "./release-assets.ts";
import { runJailed } from "./release-tag-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"].map((p) => `stage-utility-1.29.1-beta.5-${p}.tar.gz`);
const EXPECTED = expectedAssets({ version: "1.29.1-beta.5", helper: true, arches: ["arm64", "x86_64"] });
/** What a git install takes in place of a build: the pages, and the line that names them with its signature. */
const PAGES = ["web-build.tar.gz", "web-build.txt", "web-build.txt.sig"];
/** The signed payloads every release carries: the launcher's signature, the manifest a git install checks with its own, and the pages. */
const SIGNED = ["kiosk-windows.ps1.sig", "release-commit.txt", "release-commit.txt.sig", ...PAGES];
// v1.29.1-beta.5's assets, with the manifest and pages it predates: the x86_64 build never got a runner, and arm64's zip was dropped with it.
const BETA_5 = [...ARCHIVES, ...SIGNED];
const HELPER = ["StageUtilityOutput-arm64.zip", "StageUtilityOutput-arm64.zip.sig", "StageUtilityOutput-x86_64.zip", "StageUtilityOutput-x86_64.zip.sig"];

describe("expectedAssets", () => {
  it("is the archives, the launcher's signature, the release manifest with its signature, the pages with theirs, and each architecture's zip with its signature", () => {
    assert.deepEqual(EXPECTED, [...HELPER, ...SIGNED, ...ARCHIVES].sort());
  });

  it("leaves the helper out of a tree that does not build it", () => {
    assert.deepEqual(expectedAssets({ version: "1.29.1-beta.5", helper: false, arches: ["arm64", "x86_64"] }), [...ARCHIVES, ...SIGNED].sort());
  });

  it("names an archive for every platform build-artifacts.sh builds, exactly", () => {
    // The script's own PLATFORMS array, evaluated by bash rather than matched as text.
    const script = fs.readFileSync(path.join(HERE, "build-artifacts.sh"), "utf8");
    const block = /^PLATFORMS=\([^]*?^\)$/m.exec(script)?.[0];
    assert.ok(block, "no PLATFORMS=( ... ) block in build-artifacts.sh");
    const r = spawnSync("bash", ["-c", `NODE_VERSION=0\n${block}\nfor e in "\${PLATFORMS[@]}"; do echo "\${e%%:*}"; done`], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ARCHIVE_PLATFORMS, r.stdout.split("\n").filter(Boolean).sort());
  });

  it("is told the architectures the helper job builds", () => {
    const wf = parse(fs.readFileSync(path.join(HERE, "..", ".github", "workflows", "release.yml"), "utf8")) as {
      jobs: Record<string, { env?: Record<string, string>; steps?: { uses?: string; with?: Record<string, string>; env?: Record<string, string> }[] }>;
    };
    const built = wf.jobs["helper"]?.steps?.filter((s) => s.uses?.startsWith("./.github/actions/helper-arch")).map((s) => s.with?.["arch"]).join(" ");
    assert.equal(built, "arm64 x86_64");
    // Once per job: the completeness check reads it, and the fallback looks for it.
    for (const job of ["artifacts", "helper-fallback"]) {
      assert.deepEqual(wf.jobs[job]?.steps?.map((s) => s.env?.["ARCHES"]).filter(Boolean), [], `${job} sets ARCHES on a step`);
      assert.equal(wf.jobs[job]?.env?.["ARCHES"], built, `${job}'s ARCHES is not what the helper job builds`);
    }
  });
});

describe("missingAssets", () => {
  it("finds the four helper assets v1.29.1-beta.5 went out without", () => {
    assert.deepEqual(missingAssets(EXPECTED, BETA_5), HELPER);
  });

  it("finds only the architecture that did not build", () => {
    assert.deepEqual(missingAssets(EXPECTED, [...BETA_5, ...HELPER.slice(0, 2)]), HELPER.slice(2));
  });

  it("finds a signature missing beside its zip", () => {
    assert.deepEqual(missingAssets(EXPECTED, [...BETA_5, ...HELPER.filter((n) => !n.endsWith(".sig"))]), HELPER.filter((n) => n.endsWith(".sig")));
  });

  it("finds nothing missing on a complete release, whatever else it carries", () => {
    assert.deepEqual(missingAssets(EXPECTED, [...EXPECTED, "SHA256SUMS"]), []);
  });
});

describe("missingLine", () => {
  it("names every missing asset", () => {
    assert.equal(
      missingLine("1.29.1-beta.5", HELPER),
      "[release] v1.29.1-beta.5 published without: StageUtilityOutput-arm64.zip, StageUtilityOutput-arm64.zip.sig, StageUtilityOutput-x86_64.zip, StageUtilityOutput-x86_64.zip.sig; a published release cannot be added to, so the next release carries them",
    );
    assert.equal(missingLine("1.0.0", []), null);
  });
});

describe("jobsFor", () => {
  it("names the job that makes each missing file, once, in run order", () => {
    assert.deepEqual(jobsFor(["kiosk-windows.ps1.sig", "StageUtilityOutput-arm64.zip", ARCHIVES[0]!]), ["archives", "helper", "sign"]);
    assert.deepEqual(jobsFor(HELPER), ["helper", "sign"]);
    assert.deepEqual(jobsFor(["release-commit.txt", "release-commit.txt.sig"]), ["sign"], "the manifest is attached with the signatures, so the sign job makes it");
    assert.deepEqual(jobsFor(PAGES), ["archives"], "the sign job runs again after it, and signs a line for the pages it makes");
    assert.deepEqual(jobsFor(PAGES.slice(1)), ["sign"], "the pages are there, so only their line is missing");
    assert.deepEqual(jobsFor([]), []);
  });
});

describe("the release workflow's completeness check, on a release published already", () => {
  const wf = parse(fs.readFileSync(path.join(HERE, "..", ".github", "workflows", "release.yml"), "utf8")) as {
    jobs: Record<string, { env?: Record<string, string>; steps?: { name?: string; run?: string; env?: Record<string, string> }[] }>;
  };
  const step = wf.jobs["artifacts"]?.steps?.find((s) => s.name === "Check the release is complete");

  /** The step's shell, on a tree without the helper, for a release whose assets `gh` reports. */
  function runStep(present: string[], pre: string) {
    assert.ok(step?.run, "no completeness check");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-assets-"));
    try {
      fs.symlinkSync(HERE, path.join(dir, "scripts"));
      fs.writeFileSync(path.join(dir, "present"), present.join("\n"));
      // In a jail: gh answers with the release's assets, node runs scripts/release-assets.ts for real.
      const r = runJailed(step.run, {
        cwd: dir,
        env: { V: "1.29.1-beta.5", ARCHES: wf.jobs["artifacts"]?.env?.["ARCHES"] ?? "", PRE: pre, PUBLISHED: "true", RELEASE_RESULT: "success", RUNNER_TEMP: dir },
        name: step.name!,
        noBuild: true,
        linked: ["node"],
        stubs: { gh: `cat ${JSON.stringify(path.join(dir, "present"))}` },
      });
      return { status: r.status, out: r.out };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("names what the published release lacks, read from GitHub, and stops nothing, since nothing can be added", () => {
    const linuxArm = "stage-utility-1.29.1-beta.5-linux-arm64.tar.gz";
    for (const pre of ["true", "false"]) {
      const r = runStep([...ARCHIVES.filter((a) => a !== linuxArm), ...SIGNED], pre);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, new RegExp(`::error title=Release assets::\\[release\\] v1\\.29\\.1-beta\\.5 published without: ${linuxArm.replace(/\./g, "\\.")};`));
    }
  });

  it("finds nothing missing on a complete release", () => {
    const r = runStep([...ARCHIVES, ...SIGNED], "false");
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /\[release\] v1\.29\.1-beta\.5 has all 11 assets/);
    assert.doesNotMatch(r.out, /::error/);
  });
});
