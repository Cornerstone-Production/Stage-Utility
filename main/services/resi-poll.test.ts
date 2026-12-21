// The Resi poll, driven through connect() against a fake Resi: which failures
// cost the cached token, what a 200 that is not a list means, and when the
// RESI_DEBUG payload dump goes out. Each test configures its own account, so no
// token cached by one test is reused by the next.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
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

/** A fake Resi. `status` answers the encoder-status call, `events` the broadcast list; returns every path asked for. */
function fakeResi(status: () => Response, events: () => Response = () => answer([])): string[] {
  const paths: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/auth/token")) return answer({ access_token: "t", expires_in: 86_400 });
    if (path.endsWith("/users/me")) return answer({ customerId: "c1" });
    if (path.endsWith("/events")) return events();
    return status();
  }) as typeof fetch;
  return paths;
}

let lines: string[] = [];
const realFetch = globalThis.fetch;
const { log, warn } = console;
let account = 0;

beforeEach(() => {
  lines = [];
  const keep = (...a: unknown[]) => {
    const line = a.map(String).join(" ");
    if (line.startsWith("[resi]")) lines.push(line);
  };
  console.log = keep;
  console.warn = keep;
});

afterEach(() => {
  resiService.stop();
  globalThis.fetch = realFetch;
  console.log = log;
  console.warn = warn;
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

const signIns = (paths: string[]) => paths.filter((p) => p.endsWith("/auth/token")).length;

test("a 5xx keeps the token: a retry does not send the password again", async () => {
  const paths = fakeResi(() => answer({ error: "busy" }, 502));
  await poll(1);
  assert.equal(signIns(paths), 1, "a Resi 502 dropped a good token, so the retry signed in again");
});

test("a network failure keeps the token too", async () => {
  const paths = fakeResi(() => {
    throw new TypeError("fetch failed");
  });
  await poll(1);
  assert.equal(signIns(paths), 1, "a network failure dropped a good token, so the retry signed in again");
});

test("a 401 drops the token: the next attempt signs in again", async () => {
  const paths = fakeResi(() => answer({ error: "unauthorized" }, 401));
  await poll(1);
  assert.equal(signIns(paths), 2, "a token Resi refused was sent again on the retry");
});

test("an encoder status that is not a list is a failed read, not zero encoders", async () => {
  fakeResi(() => answer({ message: "moved" }));
  await poll(0);
  assert.equal(resiService.getLatest().connected, false, "a 200 that is not a list read as Connected with no encoders");
  assert.ok(
    lines.some((l) => l.includes("status unavailable") && l.includes("not a list")),
    `no [resi] line said the encoder status was unreadable:\n${lines.join("\n")}`,
  );
});

test("a broadcast list that is not a list is said once, like any failed join", async () => {
  fakeResi(() => answer([ENCODER]), () => answer({ message: "moved" }));
  await poll(0);
  assert.equal(resiService.getLatest().connected, true, "the join is allowed to fail without taking the readout down");
  assert.ok(
    lines.some((l) => l.includes("broadcast list unavailable") && l.includes("not a list")),
    `no [resi] line said the broadcast list was unreadable:\n${lines.join("\n")}`,
  );
});

test("RESI_DEBUG dumps one encoder once per connection, from the poll", async () => {
  let up = true;
  fakeResi(() => (up ? answer([ENCODER]) : answer({}, 503)));
  const dumps = () => lines.filter((l) => l.includes("encoder payload shape")).length;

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
