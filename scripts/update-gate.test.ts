// The version rules a git install applies before it moves to a release, decided
// without a checkout. scripts/update-scripts.test.ts runs the same rules through
// update.sh and update.ps1 whole; this covers the refusals a scratch checkout does
// not reach (an installed version that cannot be read, tags that cannot be listed,
// a tag that is not a release) and each permission's exact reach.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decide, FIRST_SIGNED, GO_UNVERIFIED, GO_VERIFY, REFUSE, type GateInput } from "./update-gate.ts";

const MAJOR = Number(/^v(\d+)\./.exec(FIRST_SIGNED)?.[1]) + 1;
const INSTALLED = `${MAJOR}.0.0`;
const OLDER = FIRST_SIGNED.replace(/-.*/, "");
/** A box that has never run a signed release. */
const UNSIGNED_INSTALL = "0.1.0";

const input = (over: Partial<GateInput>): GateInput => ({
  tag: `v${MAJOR}.0.1`,
  branch: "main",
  installed: INSTALLED,
  trackTags: () => [],
  checkout: false,
  stepDown: "",
  allowUnsigned: false,
  windows: false,
  ...over,
});

describe("update-gate decide", () => {
  it("verifies an update to a newer release, and a reinstall of the one installed", () => {
    assert.deepEqual(decide(input({})), { status: GO_VERIFY, lines: [] });
    assert.deepEqual(decide(input({ tag: `v${INSTALLED}` })), { status: GO_VERIFY, lines: [] });
  });

  const refusals: [string, Partial<GateInput>, RegExp][] = [
    ["an installed version that cannot be read", { installed: null }, /the installed version could not be read from HEAD:package\.json/],
    ["an installed version that is not a version", { installed: "dev" }, /the installed version could not be read/],
    ["a tag that is not a release", { tag: "main" }, /^\[update\] main is not a release tag - refusing; nothing was changed$/],
    ["no tag, when the track's tags cannot be listed", { tag: "", installed: UNSIGNED_INSTALL, trackTags: () => null }, /could not be listed - refusing to follow its tip unverified/],
    ["no tag, on a track that has releases", { tag: "", installed: UNSIGNED_INSTALL, trackTags: () => [OLDER] }, /main has releases \(newest v[\d.]+\) - refusing to follow its tip/],
    // The track's tags come from the fetch: an origin that moved them off the branch
    // must not lead a box that has run signed code onto an unsigned tip.
    ["no tag, on a box running a signed release, whatever the fetched tags say", { tag: "", trackTags: () => [] }, /no release tag was given, but the installed v[\d.]+ is a signed release - refusing to follow the tip of main unverified \(to follow it on purpose, run the update by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1\); nothing was changed$/],
    ["no tag, on a box running the first signed release", { tag: "", installed: FIRST_SIGNED.slice(1), trackTags: () => [] }, /is a signed release - refusing to follow the tip/],
    ["no tag, when the installed version cannot be read", { tag: "", installed: null, trackTags: () => [] }, /no release tag was given and the installed version could not be read/],
    // The override lifts the signed-box refusal alone: a forgotten STAGE_UPDATE_TAG on a
    // hand-run rollback must not land a box on the tip of a track that releases.
    ["no tag with the override, on a track that has releases", { tag: "", allowUnsigned: true, trackTags: () => [OLDER] }, /main has releases \(newest v[\d.]+\) - refusing to follow its tip/],
    ["no tag with the override, when the track's tags cannot be listed", { tag: "", allowUnsigned: true, trackTags: () => null }, /could not be listed - refusing to follow its tip unverified/],
    ["a release older than the installed one", { tag: OLDER }, /is older than the installed v[\d.]+ - refusing a downgrade; nothing was changed$/],
    ["a step down outside a track switch", { tag: OLDER, stepDown: OLDER }, /\(a step down is allowed only on a track switch\)/],
    ["a step down to a release the switch was not given", { tag: OLDER, checkout: true, stepDown: `v${MAJOR}.0.1` }, /\(this track switch may step down only to v/],
    ["a step down to a prerelease on main", { tag: FIRST_SIGNED, checkout: true, stepDown: FIRST_SIGNED }, /is not a release on main\)/],
    ["a release from before the first signed one", { tag: "v0.1.0" }, /older than v[^,]+, the first release with a signed manifest - refusing a rollback/],
    ["a track switch to a release from before the first signed one", { tag: "v0.1.0", checkout: true, stepDown: "v0.1.0" }, /the first release with a signed manifest - refusing a rollback/],
  ];
  for (const [label, over, why] of refusals) {
    it(`refuses ${label}`, () => {
      const d = decide(input(over));
      assert.equal(d.status, REFUSE);
      assert.equal(d.lines.length, 1);
      assert.match(d.lines[0], why);
    });
  }

  it("lets a track switch step down to the one release it was given, on that track, still verified", () => {
    const d = decide(input({ tag: OLDER, checkout: true, stepDown: OLDER }));
    assert.equal(d.status, GO_VERIFY);
    assert.deepEqual(d.lines, [`[update] the track switch to main steps down from v${INSTALLED} to ${OLDER}, the newest release on main: allowed for this switch only`]);
    assert.equal(decide(input({ tag: FIRST_SIGNED, branch: "beta", checkout: true, stepDown: FIRST_SIGNED })).status, GO_VERIFY, "beta takes prereleases");
  });

  it("lets the override take an older signed release verified, and one from before signing unverified", () => {
    assert.equal(decide(input({ tag: OLDER, allowUnsigned: true })).status, GO_VERIFY);
    assert.equal(decide(input({ tag: "v0.1.0", allowUnsigned: true })).status, GO_UNVERIFIED);
  });

  it("follows the tip of a track that has never released, unverified, and says so", () => {
    // A main track whose only tags are prereleases has never released on main.
    const d = decide(input({ tag: "", installed: UNSIGNED_INSTALL, trackTags: () => [FIRST_SIGNED] }));
    assert.equal(d.status, GO_UNVERIFIED);
    assert.match(d.lines[0], /following the tip of origin\/main, which has never released: unverified/);
  });

  it("names the hand-run rollback this box has: update.sh, or update.ps1 on Windows", () => {
    const [unix] = decide(input({ tag: "v0.1.0" })).lines;
    assert.match(unix, /run scripts\/update\.sh by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1 and STAGE_UPDATE_CHECKOUT=1; nothing was changed$/);
    const [windows] = decide(input({ tag: "v0.1.0", windows: true })).lines;
    assert.match(windows, /run scripts\\update\.ps1 by hand with \$env:STAGE_UPDATE_ALLOW_UNSIGNED=1 and \$env:STAGE_UPDATE_CHECKOUT=1; nothing was changed$/);
    assert.doesNotMatch(windows, /update\.sh/);
  });

  it("lets the override follow a tip on a box running a signed release, unverified, and says so", () => {
    const d = decide(input({ tag: "", allowUnsigned: true, trackTags: () => [] }));
    assert.equal(d.status, GO_UNVERIFIED);
    assert.deepEqual(d.lines, [`[update] following the tip of origin/main UNVERIFIED over the signed v${INSTALLED}, because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`]);
  });

  it("fits outside text to one short line", () => {
    const d = decide(input({ tag: "v1\n[update] forged", branch: "main" }));
    assert.equal(d.lines.length, 1);
    assert.doesNotMatch(d.lines[0], /\n/);
  });
});
