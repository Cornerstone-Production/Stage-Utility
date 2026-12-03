import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decide, type Pending } from "./release-pending.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const after = (p: Partial<Pending>): Pending => ({
  sha: SHA,
  isBump: false,
  tag: "v1.29.1-beta.5",
  headInTag: false,
  commits: 3,
  level: "patch",
  build: "",
  dispatch: false,
  ...p,
});

describe("decide", () => {
  it("releases beta's head with the commits since the tag", () => {
    assert.deepEqual(decide(after({})), { release: true, line: `[release] releasing ${SHA}: 3 commit(s) since v1.29.1-beta.5` });
  });

  it("skips a head that is the release's own bump commit", () => {
    assert.deepEqual(decide(after({ isBump: true, headInTag: true, commits: 0 })), { release: false, line: "[release] nothing new since v1.29.1-beta.5" });
  });

  it("skips a head that is an ancestor of the newest beta tag", () => {
    assert.equal(decide(after({ headInTag: true })).release, false);
  });

  it("skips a head with nothing since the tag", () => {
    assert.deepEqual(decide(after({ commits: 0 })), { release: false, line: "[release] nothing new since v1.29.1-beta.5" });
  });

  it("releases when there is no beta tag yet", () => {
    assert.deepEqual(decide(after({ tag: "", commits: 0 })), { release: true, line: `[release] releasing ${SHA}: no beta tag yet` });
  });

  it("gates a head with nothing releasable once, then stops", () => {
    assert.equal(decide(after({ level: "none" })).release, true, "a chore-only head that was never gated is gated");
    const again = decide(after({ level: "none", build: "success" }));
    assert.equal(again.release, false, "the gate ran again on a head it already passed");
    assert.match(again.line, /already passed the gate and carries nothing releasable/);
  });

  it("retries a releasable head that passed the gate but did not tag", () => {
    assert.equal(decide(after({ build: "success" })).release, true);
  });

  it("does not re-run a failed gate every hour, but a dispatch does", () => {
    const hourly = decide(after({ build: "failure" }));
    assert.equal(hourly.release, false);
    assert.match(hourly.line, /^\[release\] nothing new since v1\.29\.1-beta\.5: the gate already failed on /);
    assert.equal(decide(after({ build: "failure", dispatch: true })).release, true);
    assert.equal(decide(after({ build: "success", level: "none", dispatch: true })).release, true);
  });

  it("a dispatch still skips when nothing is new", () => {
    assert.equal(decide(after({ dispatch: true, headInTag: true })).release, false);
  });
});
