import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { releaseCommitAsset, releaseCommitFrom } from "./release-commit-asset.js";

const C = "0123456789abcdef0123456789abcdef01234567";

describe("releaseCommitFrom, the commit a release pins", () => {
  it("reads the commit out of the asset's name", () => {
    assert.equal(releaseCommitAsset(C), `release-commit-${C}.txt`);
    assert.equal(releaseCommitFrom(["stage-utility-1.0.0-linux-x64.tar.gz", releaseCommitAsset(C), "kiosk-windows.ps1.sig"]), C);
  });

  it("is null for a release from before the asset existed", () => {
    assert.equal(releaseCommitFrom(["stage-utility-1.0.0-linux-x64.tar.gz", "kiosk-windows.ps1.sig"]), null);
    assert.equal(releaseCommitFrom([]), null);
  });

  for (const [label, names] of [
    ["two assets naming different commits", [releaseCommitAsset(C), releaseCommitAsset("f".repeat(40))]],
    ["a short commit", ["release-commit-0123456.txt"]],
    ["an upper-case commit", [releaseCommitAsset(C.toUpperCase())]],
    ["the commit without the .txt", [`release-commit-${C}`]],
    ["the pinned one beside a malformed one", [releaseCommitAsset(C), "release-commit-.txt"]],
  ] as const) {
    it(`throws for ${label}: a release the workflow made carries exactly one`, () => {
      assert.throws(() => releaseCommitFrom(names), /release-commit-\* asset\(s\) that do not name one commit/);
    });
  }
});
