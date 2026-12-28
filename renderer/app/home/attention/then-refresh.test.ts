import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { recordConsole } from "../../../../main/services/fixtures/console-record.js";
import { thenRefresh } from "./use-home-snoozes.js";

describe("thenRefresh", () => {
  it("a failed re-read does not make a saved snooze read as failed; it is warned", async (t) => {
    const said = recordConsole(t);
    await thenRefresh(Promise.resolve("saved"), async () => {
      throw new Error("network");
    });
    assert.equal(said.text("warn").length, 1);
    assert.match(said.text("warn")[0], /^\[home\] saved, but re-reading/);
  });

  it("the action's own failure still rejects, and the re-read is not attempted", async () => {
    let read = false;
    await assert.rejects(
      thenRefresh(Promise.reject(new Error("disk full")), async () => void (read = true)),
      /disk full/,
    );
    assert.equal(read, false);
  });

  it("refreshes after a success", async () => {
    let read = false;
    await thenRefresh(Promise.resolve(), async () => void (read = true));
    assert.equal(read, true);
  });
});
