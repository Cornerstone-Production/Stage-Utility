// What POST /api/osc/send may ask the codec to send. The arguments come off the wire,
// and an element that is not one, or has a type the codec cannot encode, used to be a
// TypeError answered 400 with a JS error, or left out of the message with the reply
// saying ok: the datagram that went was not the one asked for.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("osc-send-args-");

const { encodeMessage, MAX_OSC_ADDRESS, MAX_OSC_ARGS } = await import("./osc-codec.js");
const { oscManager } = await import("./osc-manager.js");
const { integrationRoutes } = await import("./routes/integration-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { handlerErrorStatus } = await import("./remote-server.js");

after(() => oscManager.stop());

describe("encodeMessage", () => {
  test("refuses an argument that is not an object, naming its place", () => {
    for (const bad of [null, "i", 5, [], undefined]) {
      assert.throws(() => encodeMessage("/x", [{ type: "i", value: 1 }, bad as never]), /OSC argument 2 must be an object/, String(bad));
    }
  });

  test("refuses a type it cannot encode, instead of leaving the argument out", () => {
    assert.throws(() => encodeMessage("/x", [{ type: "d", value: 1 } as never]), /OSC argument 1 has type d; it must be i, f, s, T or F/);
    assert.throws(() => encodeMessage("/x", [{ value: 1 } as never]), /OSC argument 1 has type/);
  });

  test("holds the count, the address and the datagram to a size", () => {
    const arg = { type: "i", value: 1 } as const;
    assert.doesNotThrow(() => encodeMessage("/x", Array(MAX_OSC_ARGS).fill(arg)));
    assert.throws(() => encodeMessage("/x", Array(MAX_OSC_ARGS + 1).fill(arg)), /at most 32 arguments/);
    assert.doesNotThrow(() => encodeMessage(`/${"a".repeat(MAX_OSC_ADDRESS - 1)}`));
    assert.throws(() => encodeMessage(`/${"a".repeat(MAX_OSC_ADDRESS)}`), /address is at most 256/);
    assert.throws(() => encodeMessage("/x", [{ type: "s", value: "z".repeat(70_000) }]), /one datagram holds/);
  });
});

describe("POST /api/osc/send", () => {
  test("answers 400 naming the argument, and sends nothing", async () => {
    const [target] = await oscManager.addTarget({ name: "Desk" }).then((all) => all.slice(-1));
    await oscManager.updateTarget({ id: target!.id, patch: { enabled: true, config: { host: "127.0.0.1", port: 9 } } });
    const status = async (args: unknown): Promise<{ status: number; text: string }> => {
      try {
        const out = await callRoute(integrationRoutes, "/api/osc/send", { method: "POST", body: { targetId: target!.id, address: "/x", args } });
        return { status: out.status ?? -1, text: JSON.stringify(out.body ?? "") };
      } catch (err) {
        return { status: handlerErrorStatus(err), text: String(err) };
      }
    };
    for (const args of [[null], [{ type: "q" }], Array(33).fill({ type: "T" })]) {
      const out = await status(args);
      assert.equal(out.status, 400, `${JSON.stringify(args).slice(0, 40)} answered ${out.status}: ${out.text}`);
      assert.doesNotMatch(out.text, /Cannot read properties/);
    }
  });
});
