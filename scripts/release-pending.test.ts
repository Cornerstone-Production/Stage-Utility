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
});
