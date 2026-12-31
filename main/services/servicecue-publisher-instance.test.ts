// The heartbeat's version, as the app wires it: the version this process booted with, which
// package.json does not change under a running server. Read from disk on every heartbeat, it was a
// blocking read every 30 s, and after an in-place update it named the files on disk, not the build running.

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-servicecue-instance-", { home: true });

const { deployerDeps, servicecuePublisher } = await import("./servicecue-publisher-instance.js");

describe("the app's publisher", () => {
  it("sends each heartbeat the version it booted with, without reading package.json again", (t) => {
    const booted = deployerDeps.version();
    // An in-place update has written a new package.json under the running server.
    const reads = t.mock.method(fs, "readFileSync", () => JSON.stringify({ version: "99.0.0" }));
    syncBuiltinESMExports();
    try {
      const { version } = (servicecuePublisher as unknown as { deps: { version(): string } }).deps;
      assert.equal(version(), booted, "the heartbeat named the version on disk, not the one running");
      assert.equal(reads.mock.callCount(), 0, "the heartbeat read the disk");
      assert.equal(deployerDeps.version(), booted);
      assert.equal(deployerDeps.installedVersion(), "99.0.0", "the page deploy cannot tell that an update moved the files");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});
