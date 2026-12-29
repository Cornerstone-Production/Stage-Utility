// The Resi poll, driven through connect() against a fake Resi: which failures
// cost the cached token, what a 200 that is not a list means, and when the
// RESI_DEBUG payload dump goes out. Each test configures its own account, so no
// token cached by one test is reused by the next.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork, type FakeNetwork } from "./fixtures/fake-network.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-utility-resi-poll-");
// Read when the module loads, so it is set before the import.
process.env.RESI_DEBUG = "1";

const { resiService } = await import("./resi-service.js");

const inner = resiService as unknown as { connect(): Promise<void>; clearReconnect(): void };

const ENCODER = { uuid: "enc-1", status: "stopped" };

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const SIGN_IN = "POST https://central.resi.io/api/v3/auth/token";

/** A fake Resi. `status` answers the encoder-status call, `events` the broadcast list. */
function fakeResi(t: TestContext, status: () => Response, events: () => Response = () => answer([])): FakeNetwork {
  return fakeNetwork(
    {
      [SIGN_IN]: () => answer({ access_token: "t", expires_in: 86_400 }),
      "GET https://central.resi.io/api_v2.svc/users/me": () => answer({ customerId: "c1" }),
      "GET https://central.resi.io/api/v3/customers/c1/events": events,
      "GET https://central.resi.io/api/v3/customers/c1/encoders/status?wide": status,
    },
    t,
  );
}

let said: ReturnType<typeof recordConsole>;
/** What the service said at log and warn, tagged [resi]. */
const lines = (): string[] => said.text("log", "warn").filter((l) => l.startsWith("[resi]"));
let account = 0;

beforeEach((t) => {
  said = recordConsole(t);
});

afterEach(() => {
  resiService.stop();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

/** Configure a fresh account (its first poll runs), then poll `more` times by hand. */
async function poll(more: number): Promise<void> {
  resiService.configure(`user${++account}@example.invalid`, "pw");
  await settle();
  for (let i = 0; i < more; i++) {
    inner.clearReconnect();
    await inner.connect();
    await settle();
  }
}

const signIns = (net: FakeNetwork) => net.sent(SIGN_IN).length;

test("a 5xx keeps the token: a retry does not send the password again", async (t) => {
  const net = fakeResi(t, () => answer({ error: "busy" }, 502));
  await poll(1);
  assert.equal(signIns(net), 1, "a Resi 502 dropped a good token, so the retry signed in again");
});

test("a network failure keeps the token too", async (t) => {
  const net = fakeResi(t, () => {
    throw new TypeError("fetch failed");
  });
  await poll(1);
  assert.equal(signIns(net), 1, "a network failure dropped a good token, so the retry signed in again");
});

test("a 401 drops the token: the next attempt signs in again", async (t) => {
  const net = fakeResi(t, () => answer({ error: "unauthorized" }, 401));
  await poll(1);
  assert.equal(signIns(net), 2, "a token Resi refused was sent again on the retry");
});

test("an encoder status that is not a list is a failed read, not zero encoders", async (t) => {
  fakeResi(t, () => answer({ message: "moved" }));
  await poll(0);
  assert.equal(resiService.getLatest().connected, false, "a 200 that is not a list read as Connected with no encoders");
  assert.ok(
    lines().some((l) => l.includes("status unavailable") && l.includes("not a list")),
    `no [resi] line said the encoder status was unreadable:\n${lines().join("\n")}`,
  );
});

test("a broadcast list that is not a list is said once, like any failed join", async (t) => {
  fakeResi(t, () => answer([ENCODER]), () => answer({ message: "moved" }));
  await poll(0);
  assert.equal(resiService.getLatest().connected, true, "the join is allowed to fail without taking the readout down");
  assert.ok(
    lines().some((l) => l.includes("broadcast list unavailable") && l.includes("not a list")),
    `no [resi] line said the broadcast list was unreadable:\n${lines().join("\n")}`,
  );
});

test("RESI_DEBUG dumps one encoder once per connection, from the poll", async (t) => {
  let up = true;
  fakeResi(t, () => (up ? answer([ENCODER]) : answer({}, 503)));
  const dumps = () => lines().filter((l) => l.includes("encoder payload shape")).length;

  await poll(1);
  assert.equal(dumps(), 1, "the poll connected and the payload was not dumped once");

  up = false;
  inner.clearReconnect();
  await inner.connect();
  up = true;
  inner.clearReconnect();
  await inner.connect();
  await settle();
  assert.equal(dumps(), 2, "a new connection after an outage did not dump again");
});
