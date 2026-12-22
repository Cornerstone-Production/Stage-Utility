import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { ARCHIVE_PLATFORMS, expectedAssets, missingAssets, missingLine } from "./release-assets.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"].map((p) => `stage-utility-1.29.1-beta.5-${p}.tar.gz`);
const EXPECTED = expectedAssets({ version: "1.29.1-beta.5", helper: true, arches: ["arm64", "x86_64"] });
// v1.29.1-beta.5 as published: the x86_64 build never got a runner, and arm64's zip was dropped with it.
const BETA_5 = [...ARCHIVES, "kiosk-windows.ps1.sig"];
const HELPER = ["StageUtilityOutput-arm64.zip", "StageUtilityOutput-arm64.zip.sig", "StageUtilityOutput-x86_64.zip", "StageUtilityOutput-x86_64.zip.sig"];

describe("expectedAssets", () => {
  it("is the archives, the launcher's signature, and each architecture's zip with its signature", () => {
    assert.deepEqual(EXPECTED, [...HELPER, "kiosk-windows.ps1.sig", ...ARCHIVES].sort());
    assert.equal(EXPECTED.length, 10);
  });

  it("leaves the helper out of a tree that does not build it", () => {
    assert.deepEqual(expectedAssets({ version: "1.29.1-beta.5", helper: false, arches: ["arm64", "x86_64"] }), [...ARCHIVES, "kiosk-windows.ps1.sig"].sort());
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
    // Once per job: the helper check and this step read the same list, and the fallback looks for it.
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

describe("the release workflow's missing-assets step", () => {
  const wf = parse(fs.readFileSync(path.join(HERE, "..", ".github", "workflows", "release.yml"), "utf8")) as {
    jobs: Record<string, { steps?: { name?: string; run?: string; env?: Record<string, string> }[] }>;
  };
  const step = wf.jobs["artifacts"]?.steps?.find((s) => s.name === "Name what the release is missing");

  /** The step's shell, with the archives the build left in dist/ and the assets `gh` reports. */
  function runStep(built: string[], present: string[]) {
    assert.ok(step?.run, "no missing-assets step");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-assets-"));
    try {
      fs.mkdirSync(path.join(dir, "dist"));
      for (const a of built) fs.writeFileSync(path.join(dir, "dist", a), "");
      fs.symlinkSync(HERE, path.join(dir, "scripts"));
      fs.mkdirSync(path.join(dir, "bin"));
      fs.writeFileSync(path.join(dir, "present"), present.join("\n"));
      fs.writeFileSync(path.join(dir, "bin", "gh"), `#!/bin/sh\ncat "${path.join(dir, "present")}"\n`, { mode: 0o755 });
      const output = path.join(dir, "output");
      const r = spawnSync("bash", ["-c", step.run], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH ?? ""}`, V: "1.29.1-beta.5", HELPER: "false", ARCHES: step.env?.["ARCHES"] ?? "", GITHUB_OUTPUT: output },
      });
      return { status: r.status, out: r.stdout + r.stderr, missing: fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "" };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("names a platform whose archive was never built, though dist/ and the release agree", () => {
    const linuxArm = "stage-utility-1.29.1-beta.5-linux-arm64.tar.gz";
    const built = ARCHIVES.filter((a) => a !== linuxArm);
    const r = runStep(built, [...built, "kiosk-windows.ps1.sig"]);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.missing, `missing=${linuxArm}\n`, r.out);
  });

  it("finds nothing missing on a complete release", () => {
    const r = runStep(ARCHIVES, [...ARCHIVES, "kiosk-windows.ps1.sig"]);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.missing, "missing=\n", r.out);
    assert.match(r.out, /\[release\] v1\.29\.1-beta\.5 has all 6 assets/);
  });
});
