// A server started while an update's restart waits ends that wait, once it has the port.
//
// Through the real server.ts: until it has the port, the one that does may be the old
// build, and its page must go on offering the restart.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { it } from "node:test";
import { bootServer } from "./fixtures/boot-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dir = tempDataDir("restart-pending-boot-", { home: true });
const SAID = "this start ends the wait";

it("a start with a restart waiting ends the wait after it listens", async () => {
  const marker = path.join(dir, "update-restart-pending");
  fs.writeFileSync(marker, "now");
  const { ended, output } = await bootServer(dir, 60_000, (out) => out.includes(SAID));
  assert.equal(ended, "listening", output);
  assert.equal(fs.existsSync(marker), false, "the restart that started this server is still waited for");
  const listened = output.indexOf("[remote-server] listening");
  assert.ok(listened !== -1 && listened < output.indexOf(SAID), "the wait was ended before the server had its port");
});
