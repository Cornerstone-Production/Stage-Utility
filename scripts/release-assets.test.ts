import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { expectedAssets, missingAssets, missingLine } from "./release-assets.ts";
import { releaseCommitAsset, releaseCommitFrom } from "../main/services/update/release-commit-asset.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-x64"].map((p) => `stage-utility-1.29.1-beta.5-${p}.tar.gz`);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PIN = releaseCommitAsset(COMMIT);
const EXPECTED = expectedAssets({ archives: ARCHIVES, helper: true, arches: ["arm64", "x86_64"], commit: COMMIT });
// v1.29.1-beta.5 as published (the x86_64 build never got a runner, and arm64's zip was dropped
// with it), had it carried the release-commit asset.
const BETA_5 = [...ARCHIVES, "kiosk-windows.ps1.sig", PIN];
const HELPER = ["StageUtilityOutput-arm64.zip", "StageUtilityOutput-arm64.zip.sig", "StageUtilityOutput-x86_64.zip", "StageUtilityOutput-x86_64.zip.sig"];

describe("expectedAssets", () => {
  it("is the archives, the launcher's signature, the release-commit asset, and each architecture's zip with its signature", () => {
    assert.deepEqual(EXPECTED, [...HELPER, "kiosk-windows.ps1.sig", PIN, ...ARCHIVES].sort());
    assert.equal(EXPECTED.length, 11);
  });

  it("leaves the helper out of a tree that does not build it", () => {
    assert.deepEqual(expectedAssets({ archives: ARCHIVES, helper: false, arches: ["arm64", "x86_64"], commit: COMMIT }), [...ARCHIVES, "kiosk-windows.ps1.sig", PIN].sort());
  });

  // The workflow names the asset, the updater reads it: one definition of the name.
  it("names the release-commit asset the updater reads the commit from", () => {
    assert.equal(releaseCommitFrom(EXPECTED), COMMIT);
  });

  it("is told the architectures the helper job builds", () => {
    const wf = parse(fs.readFileSync(path.join(HERE, "..", ".github", "workflows", "release.yml"), "utf8")) as {
      jobs: Record<string, { strategy?: { matrix?: { arch?: string[] } }; steps?: { env?: Record<string, string> }[] }>;
    };
    const told = wf.jobs["artifacts"]?.steps?.map((s) => s.env?.["ARCHES"]).filter(Boolean);
    assert.deepEqual(told, [wf.jobs["helper"]?.strategy?.matrix?.arch?.join(" ")]);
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

  it("finds a release that went out without its release-commit asset", () => {
    assert.deepEqual(missingAssets(EXPECTED, [...EXPECTED.filter((n) => n !== PIN)]), [PIN]);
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
