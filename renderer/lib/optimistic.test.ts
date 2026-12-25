// writeOptimistic's failure toast: the server's message, without the "Error: "
// that String(err) puts in front of a real Error. Every toast in the operator app
// that names a failed write goes through errorMessage() for the same reason.

import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";

import { QueryClient } from "@tanstack/react-query";

import { fakeNetwork } from "../../main/services/fixtures/fake-network.js";
import { toast } from "../components/ui/toast.js";
import { writeOptimistic, writeTo } from "./optimistic.js";

afterEach(() => mock.restoreAll());

// A write's failure is logged to the server's client-log route (`net.logs`): the browser never
// reads /log, so a refused write that only toasted leaves nothing to find the next morning.
// Nothing else is asked of the server, so no route is declared.

describe("writeOptimistic failure toast", () => {
  test("names the failure by its message alone, after the caller's prefix", async (t) => {
    const errorSpy = mock.method(toast, "error", () => {});
    const net = fakeNetwork({}, t);
    const queryClient = new QueryClient();
    queryClient.setQueryData(["k"], { n: 1 });

    const result = await writeOptimistic<{ n: number }>(
      queryClient,
      ["k"],
      () => ({ n: 2 }),
      () => Promise.reject(new Error("the server said no")),
      { tag: "settings", fail: "Failed to save" },
    );

    assert.equal(result, null);
    assert.deepEqual(queryClient.getQueryData(["k"]), { n: 1 }, "the refused write is rolled back");
    assert.deepEqual(errorSpy.mock.calls.map((c) => c.arguments[0]), ["Failed to save: the server said no"]);
    assert.deepEqual(net.logs, [{ tag: "settings", message: "Failed to save: the server said no" }], "the refusal reached /log");
  });

  test("with no prefix, the log line still says which write was refused", async (t) => {
    mock.method(toast, "error", () => {});
    const net = fakeNetwork({}, t);
    const queryClient = new QueryClient();

    await writeOptimistic<number>(queryClient, ["stage:getState"], (n) => n, () => Promise.reject(new Error("no")), { tag: "screens" });

    assert.deepEqual(net.logs, [{ tag: "screens", message: "write to stage:getState refused: no" }]);
  });
});

describe("writeTo failure", () => {
  test("toasts the prefixed message and logs it on the caller's tag", async (t) => {
    const errorSpy = mock.method(toast, "error", () => {});
    const net = fakeNetwork({}, t);

    const result = await writeTo(new QueryClient(), ["k"], () => Promise.reject(new Error("read-only")), { tag: "branding", fail: "Failed to update branding" });

    assert.equal(result, null);
    assert.deepEqual(errorSpy.mock.calls.map((c) => c.arguments[0]), ["Failed to update branding: read-only"]);
    assert.deepEqual(net.logs, [{ tag: "branding", message: "Failed to update branding: read-only" }]);
  });
});

describe("a failed write puts back a field named after an Object.prototype member", () => {
  test("a field the write added is removed, not replaced by the prototype's", async (t) => {
    mock.method(toast, "error", () => {});
    fakeNetwork({}, t);
    const queryClient = new QueryClient();
    queryClient.setQueryData(["k"], { n: 1 });
    await writeOptimistic<Record<string, unknown>>(
      queryClient,
      ["k"],
      (cur) => ({ ...cur, constructor: "x" }),
      () => Promise.reject(new Error("no")),
      { tag: "settings" },
    );
    const now = queryClient.getQueryData<Record<string, unknown>>(["k"])!;
    assert.deepEqual(Object.keys(now), ["n"], "the added field survived the revert");
  });
});
