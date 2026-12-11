// The Q-SYS routes, driven through the real handler, the real service and watch
// singletons (pointed at the fake Core) and a temporary data directory.
//
// `device` here is "unknown <user agent>": the route harness has no socket, so the
// address half is only exercised against a running server.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, mock, test } from "node:test";

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "stage-qsys-routes-"));
process.env.STAGE_UTILITY_DATA = TMP;
// A hand-broken allowlist on disk before the server first reads it: it names the
// gain, but with min above max, so it must be enforced as no allowlist at all.
await fs.writeFile(
  path.join(TMP, "qsys-allowlist.json"),
  JSON.stringify({ entries: [{ component: "Lobby_Mixer", control: "output.1.gain", label: "x", min: 5, max: 0, confirm: "none" }] }),
);
// Component groups a hand edit broke: two groups with one prefix. Read as none, and kept beside before a save.
await fs.writeFile(path.join(TMP, "qsys-groups.json"), JSON.stringify({ groups: [{ name: "A", prefix: "Foyer_" }, { name: "B", prefix: "foyer_" }] }));
// A write log with one good entry among things no write ever wrote.
await fs.writeFile(
  path.join(TMP, "qsys-write-log.json"),
  JSON.stringify([
    { at: 1, panelId: null, device: "seed", component: "Lobby_Mixer", control: "output.1.gain", from: null, to: -1, result: "ok" },
    { at: "yesterday", panelId: null, device: "junk", component: "c", control: "n", from: null, to: 1, result: "ok" },
    null,
    "a line of text",
    { at: 2, panelId: 7, device: "junk", component: "c", control: "n", from: null, to: 1, result: "ok" },
    [1, 2],
  ]),
);

const { qsysRoutes } = await import("./qsys-routes.js");
const { callRoute } = await import("./route-harness.js");
const { ROUTE_MODULES } = await import("../remote-server.js");
const { setNamedSubscriberCheck, subscriptionsChanged } = await import("../broadcaster.js");
const { FakeQrcServer } = await import("../qsys/fake-qrc-server.js");
const { qsysService } = await import("../qsys/qsys-service.js");
const { qsysWatch, watchChannel } = await import("../qsys/qsys-watch.js");
const { qsysWriteLog } = await import("../qsys/qsys-write-log.js");
const { MAX_WRITE_BODY_BYTES } = await import("./qsys-routes.js");
const { BodyTooLargeError } = await import("./context.js");
const { addBroadcastListener } = await import("../broadcaster.js");
type AllowEntry = import("../qsys/qsys-allowlist-store.js").AllowEntry;

const fake = new FakeQrcServer();
fake.components.set("Lobby_Mixer", [
  { Name: "output.1.gain", Type: "Float", Value: -10, String: "-10dB", Position: 0.5, Direction: "Read/Write", ValueMin: -100, ValueMax: 20 },
  { Name: "output.1.mute", Type: "Boolean", Value: false, String: "false", Position: 0, Direction: "Read/Write" },
]);
const named = new Set<string>();
let port = 0;

before(async () => {
  port = await fake.start();
  setNamedSubscriberCheck((ch) => named.has(ch));
});
after(async () => {
  qsysService.stop();
  setNamedSubscriberCheck(() => false);
  await fake.stop();
  await qsysWriteLog.whenIdle();
  await fs.rm(TMP, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function connect(): Promise<void> {
  qsysService.configure({ host: "127.0.0.1", port, user: "", enabled: true, volunteerMeterHz: 10, staffMeterHz: 20 }, null);
  await until(() => qsysService.transport !== null, "connected");
  await qsysWatch.recompute();
}

/** Quiet the [qsys] lines a refusal is meant to write. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const warn = mock.method(console, "warn", () => {});
  const log = mock.method(console, "log", () => {});
  try {
    return await fn();
  } finally {
    warn.mock.restore();
    log.mock.restore();
  }
}

const GAIN: AllowEntry = { component: "Lobby_Mixer", control: "output.1.gain", label: "Lobby gain", min: -100, max: 0, confirm: "none" };
const MUTE: AllowEntry = { component: "Lobby_Mixer", control: "output.1.mute", label: "Lobby mute", min: null, max: null, confirm: "hold" };

const put = (entries: unknown) => callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries } });
const listed = async () => ((await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { entries: AllowEntry[] }).entries;
const write = (body: unknown, headers: Record<string, string> = {}) =>
  callRoute(qsysRoutes, "/api/qsys/write", { method: "POST", body, headers });

describe("/api/qsys", () => {
  test("is dispatched by the server", () => {
    assert.ok(ROUTE_MODULES.includes(qsysRoutes));
  });

  test("an allowlist file the validator would refuse is enforced as empty, said, and never silently overwritten", async () => {
    const file = path.join(TMP, "qsys-allowlist.json");
    const warn = mock.method(console, "warn", () => {});
    try {
      const got = (await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { entries: AllowEntry[]; invalid: string | null };
      assert.deepEqual(got.entries, []);
      assert.match(got.invalid ?? "", /not valid \(entry 1: min must not be above max\)/, "GET did not say the stored file is invalid");
      const r = await write({ component: "Lobby_Mixer", control: "output.1.gain", value: -5 });
      assert.equal((r.json as { reason: string }).reason, "not-allowed");
      assert.ok(
        warn.mock.calls.some((c) => String(c.arguments[0]).startsWith("[qsys] qsys-allowlist.json is not a valid allowlist (entry 1: min must not be above max)")),
        "the broken file was not logged",
      );
    } finally {
      warn.mock.restore();
    }
    assert.match(await fs.readFile(file, "utf8"), /"min":5/, "the file was rewritten on read");

    // A save or an import that does not say it replaces the invalid file is refused, and the file kept.
    const plain = await quietly(() => put([MUTE]));
    assert.equal(plain.status, 409, "a save overwrote the invalid file without being told to");
    assert.match((plain.json as { error: string }).error, /replaceInvalid/);
    const exported = { format: "stage-utility-qsys-allowlist", version: 1, entries: [MUTE] };
    const imported = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/import", { method: "POST", body: exported }));
    assert.equal(imported.status, 409, "an import overwrote the invalid file without being told to");
    assert.match(await fs.readFile(file, "utf8"), /"min":5/, "a refused save changed the file");
    assert.deepEqual(await listed(), [], "a refused save made something writable");
    assert.equal((await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries: [MUTE], replaceInvalid: "yes" } }))).status, 400);

    // Saying so replaces it, and the invalid file is kept beside it, never deleted.
    const replaced = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries: [MUTE], replaceInvalid: true } }));
    assert.equal(replaced.status, 200);
    const kept = (await fs.readdir(TMP)).filter((f) => f.startsWith("qsys-allowlist.json.invalid-"));
    assert.equal(kept.length, 1, `the invalid file was not kept beside: ${kept.join(", ")}`);
    assert.match(await fs.readFile(path.join(TMP, kept[0]), "utf8"), /"min":5/);
    const after = (await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { entries: AllowEntry[]; invalid: string | null };
    assert.deepEqual({ entries: after.entries, invalid: after.invalid }, { entries: [MUTE], invalid: null });
  });

  test("with no Core: status is not writable, the catalog is 503, and a write is refused offline", async () => {
    const status = (await callRoute(qsysRoutes, "/api/qsys/status")).json as { state: string; writable: boolean };
    assert.equal(status.state, "offline");
    assert.equal(status.writable, false);
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/catalog")).status, 503);
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" })).status, 503);
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/bindings")).status, 503, "an empty list here would read as all clear");
    await quietly(() => put([GAIN]));
    const r = await quietly(() => write({ component: "Lobby_Mixer", control: "output.1.gain", value: -5 }));
    assert.equal(r.status, 200);
    assert.deepEqual((r.json as { ok: boolean; reason: string }).reason, "offline");
  });

  test("the staff PIN: set over PUT, checked over POST, never answered as a hash; a bad body is refused", async () => {
    const pin = (body: unknown) => callRoute(qsysRoutes, "/api/qsys/pin", { method: "PUT", body });
    const check = (p: unknown) => callRoute(qsysRoutes, "/api/qsys/pin/check", { method: "POST", body: { pin: p } });
    assert.deepEqual((await callRoute(qsysRoutes, "/api/qsys/pin")).json, { set: false });
    assert.deepEqual((await check("1234")).json, { ok: false, lockedForMs: 0, notSet: true }, "no PIN set opened the app");
    for (const bad of ["123", "12345", 1234, "abcd", undefined]) assert.equal((await pin({ pin: bad })).status, 400, `set ${String(bad)}`);
    const set = await quietly(() => pin({ pin: "2468" }));
    assert.equal(set.status, 200);
    assert.deepEqual(set.json, { set: true }, "the PUT answered more than whether a PIN is set");
    assert.deepEqual((await callRoute(qsysRoutes, "/api/qsys/pin")).json, { set: true });
    assert.deepEqual((await check("2468")).json, { ok: true });
    assert.deepEqual((await check("1357")).json, { ok: false, lockedForMs: 0 });
    assert.equal((await check(2468)).status, 400);
    assert.deepEqual((await quietly(() => pin({ pin: null }))).json, { set: false }, "the PIN could not be removed");
    assert.deepEqual((await check("2468")).json, { ok: false, lockedForMs: 0, notSet: true });
  });

  test("PUT /api/qsys/allowlist saves a good list and refuses a bad one whole, naming the entry", async () => {
    const ok = await quietly(() => put([GAIN, MUTE]));
    assert.equal(ok.status, 200);
    assert.deepEqual(await listed(), [GAIN, MUTE]);
    const bad = await quietly(() => put([GAIN, { ...MUTE, confirm: "maybe" }]));
    assert.equal(bad.status, 400);
    assert.match((bad.json as { error: string }).error, /entry 2: confirm/);
    assert.deepEqual(await listed(), [GAIN, MUTE], "a refused save changed the list");
    assert.equal((await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", raw: "[" }))).status, 400);
  });

  test("allowlist import rejects malformed entries and keeps the old list", async () => {
    await quietly(() => put([GAIN]));
    const exported = (await callRoute(qsysRoutes, "/api/qsys/allowlist/export", { method: "POST" })).json as Record<string, unknown>;
    assert.deepEqual(exported, { format: "stage-utility-qsys-allowlist", version: 1, entries: [GAIN] });

    const malformed: [string, unknown, RegExp][] = [
      ["no format marker", { entries: [MUTE] }, /not a Q-SYS allowlist file/],
      ["a later version", { ...exported, version: 2, entries: [MUTE] }, /version 2/],
      ["entries not a list", { ...exported, entries: { MUTE } }, /entries must be a list/],
      ["min above max", { ...exported, entries: [MUTE, { ...GAIN, min: 5, max: -5 }] }, /entry 2: min must not be above max/],
      ["half a range", { ...exported, entries: [{ ...GAIN, max: null }] }, /both be set or both be null/],
      ["a non-finite limit", { ...exported, entries: [{ ...GAIN, min: "-100" }] }, /entry 1: min must be a number/],
      ["a control character in an address", { ...exported, entries: [{ ...GAIN, component: "Lobby\u0000Mixer" }] }, /entry 1: component/],
      ["a duplicate address", { ...exported, entries: [GAIN, { ...GAIN, label: "again" }] }, /listed twice/],
      ["a missing label", { ...exported, entries: [{ ...GAIN, label: undefined }] }, /label/],
    ];
    for (const [what, file, says] of malformed) {
      const r = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/import", { method: "POST", body: file }));
      assert.equal(r.status, 400, `${what} was not refused`);
      assert.match((r.json as { error: string }).error, says, what);
      assert.deepEqual(await listed(), [GAIN], `${what} changed the list`);
    }

    const good = await quietly(() =>
      callRoute(qsysRoutes, "/api/qsys/allowlist/import", { method: "POST", body: { ...exported, entries: [MUTE, GAIN] } }),
    );
    assert.equal(good.status, 200);
    assert.deepEqual(await listed(), [MUTE, GAIN]);
  });

  test("POST /api/qsys/write validates the body and returns WriteResult", async () => {
    await quietly(() => put([GAIN, MUTE]));
    const refusals: [string, unknown][] = [
      ["component not text", { component: 5, control: "output.1.gain", value: 1 }],
      ["no control", { component: "Lobby_Mixer", value: 1 }],
      ["value an object", { component: "Lobby_Mixer", control: "output.1.gain", value: { v: 1 } }],
      ["value missing", { component: "Lobby_Mixer", control: "output.1.gain" }],
      ["panelId a number", { component: "Lobby_Mixer", control: "output.1.gain", value: 1, panelId: 7 }],
      ["panelId with a newline", { component: "Lobby_Mixer", control: "output.1.gain", value: 1, panelId: "a\nb" }],
      ["a list", [1]],
    ];
    for (const [what, body] of refusals) {
      const r = await quietly(() => write(body));
      assert.equal(r.status, 400, `${what} was not a 400`);
    }
    assert.equal(fake.received.filter((r) => r.method === "Component.Set").length, 0);

    await quietly(connect);
    const ok = await quietly(() =>
      write({ component: "Lobby_Mixer", control: "output.1.gain", value: 12, panelId: "panel-a" }, { "user-agent": "Pad\r\n[qsys] forged" }),
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { ok: true, value: 0, string: "0dB", position: 100 / 120, clamped: true });
    const { entries } = (await callRoute(qsysRoutes, "/api/qsys/write-log")).json as { entries: { device: string; panelId: string; result: string }[] };
    assert.equal(entries[0].device, "unknown Pad  [qsys] forged", "the user agent reached the write log with its line breaks");
    assert.equal(entries[0].panelId, "panel-a");
    assert.equal((entries[0] as { remote?: string }).remote, "unknown", "the remote address was not recorded apart from the user agent");
    assert.equal(entries[0].result, "clamped");

    const notAllowed = await quietly(() => write({ component: "Lobby_Mixer", control: "other", value: 1 }));
    assert.deepEqual((notAllowed.json as { reason: string }).reason, "not-allowed");
    // 1e999 is valid JSON and parses to Infinity: the writer, not JSON, refuses it.
    const inf = await quietly(() =>
      callRoute(qsysRoutes, "/api/qsys/write", { method: "POST", raw: '{"component":"Lobby_Mixer","control":"output.1.gain","value":1e999}' }),
    );
    assert.deepEqual((inf.json as { reason: string }).reason, "bad-value");
  });

  test("final must be true or false; a body past 16 KB is refused 413", async () => {
    const bad = await quietly(() => write({ component: "Lobby_Mixer", control: "output.1.gain", value: -5, final: "no" }));
    assert.equal(bad.status, 400);
    assert.match((bad.json as { error: string }).error, /final/);
    const ok = await quietly(() => write({ component: "Lobby_Mixer", control: "output.1.gain", value: -5, final: false }));
    assert.equal(ok.status, 200);
    assert.equal(MAX_WRITE_BODY_BYTES, 16 * 1024);
    const big = { component: "Lobby_Mixer", control: "output.1.gain", value: "x".repeat(MAX_WRITE_BODY_BYTES) };
    await assert.rejects(write(big), (err: unknown) => err instanceof BodyTooLargeError);
  });

  test("a momentary press over the route takes a lease, read from the saved views; renewals over /api/qsys/lease hold it", async () => {
    const { qsysWriter } = await import("../qsys/qsys-write.js");
    const { viewsStore } = await import("../views-store.js");
    // The views as the server reads them (the real store): panel-m has a momentary button on the mute.
    await viewsStore.save([
      {
        id: "panel-m",
        name: "M",
        kind: "custom",
        createdAt: "2026-01-01",
        layout: { version: 1, canvas: {}, objects: [{ id: "b1", x: 0, y: 0, w: 0.1, h: 0.1, z: 0, config: { type: "qsys-button", binding: { component: "Lobby_Mixer", control: "output.1.mute" }, label: "Talk", hold: false, press: "momentary" } }] },
      },
    ] as never);
    for (const [what, body] of [
      ["lease not boolean", { component: "Lobby_Mixer", control: "output.1.mute", value: true, lease: "yes" }],
      ["cid a number", { component: "Lobby_Mixer", control: "output.1.mute", value: true, lease: true, cid: 5 }],
    ] as const) {
      assert.equal((await quietly(() => write(body))).status, 400, `${what} was not a 400`);
    }
    const MUTE_ADDR = { component: "Lobby_Mixer", control: "output.1.mute" };
    const mute = () => fake.received.filter((r) => r.method === "Component.Set" && (r.params as { Controls: { Name: string }[] }).Controls[0].Name === "output.1.mute").length;
    try {
      const press = await quietly(() => write({ component: "Lobby_Mixer", control: "output.1.mute", value: true, lease: true, cid: "page-9", panelId: "panel-m" }));
      assert.equal((press.json as { ok: boolean }).ok, true);
      assert.equal(qsysWriter.leases.has(MUTE_ADDR), true, "the press took no lease");
      const latency = ((await callRoute(qsysRoutes, "/api/qsys/status")).json as { latency: { write: { count: number; p95: number | null } } }).latency;
      assert.ok(latency.write.count >= 1 && latency.write.p95 !== null, "the status reports no write latency after a write");
      assert.equal("broadcast" in latency, false, "the status reports a broadcast figure that times a synchronous loop");
      const stranger = await callRoute(qsysRoutes, "/api/qsys/lease", { method: "POST", body: { component: "Lobby_Mixer", control: "output.1.mute", cid: "page-8" } });
      assert.deepEqual(stranger.json, { held: false }, "another page's stream renewed it");
      const renew = await callRoute(qsysRoutes, "/api/qsys/lease", { method: "POST", body: { component: "Lobby_Mixer", control: "output.1.mute", cid: "page-9" } });
      assert.deepEqual(renew.json, { held: true });
      const other = await callRoute(qsysRoutes, "/api/qsys/lease", { method: "POST", body: { component: "Lobby_Mixer", control: "output.1.mute" } });
      assert.deepEqual(other.json, { held: false });
      await quietly(() => write({ component: "Lobby_Mixer", control: "output.1.mute", value: false }));
      assert.equal(qsysWriter.leases.has(MUTE_ADDR), false, "the page's release did not end the lease");
      // A panel with no momentary button on the control: refused, nothing sent.
      const before = mute();
      const refused = await quietly(() => write({ component: "Lobby_Mixer", control: "output.1.mute", value: true, lease: true, cid: "page-9", panelId: "panel-x" }));
      assert.equal((refused.json as { reason?: string }).reason, "no-lease");
      assert.equal(mute(), before, "a press the server will not hold was sent");
    } finally {
      qsysWriter.leases.clear();
    }
  });

  test("the write log serves only entries with the shape one is written with", async () => {
    const { entries } = (await callRoute(qsysRoutes, "/api/qsys/write-log")).json as { entries: { device: string }[] };
    assert.equal(entries.filter((e) => e.device === "seed").length, 1);
    assert.ok(!entries.some((e) => !e || e.device === "junk"), "an entry of the wrong shape was served");
  });

  test("a failed catalog refresh tells the page a fixed phrase and /log the reason", async () => {
    await quietly(connect);
    fake.failNext("StatusGet", 7);
    const warn = mock.method(console, "warn", () => {});
    let r;
    try {
      r = await callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" });
      assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("forced failure of StatusGet")), "the reason did not reach /log");
    } finally {
      warn.mock.restore();
    }
    assert.equal(r.status, 502);
    assert.deepEqual(r.json, { error: "the catalog could not be read from the Core; see /log" });
  });

  test("status, catalog and refresh answer from the live connection", async () => {
    await quietly(connect);
    const status = (await callRoute(qsysRoutes, "/api/qsys/status")).json as { state: string; writable: boolean };
    assert.equal(status.state, "connected");
    assert.equal(status.writable, true);
    const catalog = (await callRoute(qsysRoutes, "/api/qsys/catalog")).json as { components: { name: string }[] };
    assert.deepEqual(catalog.components.map((c) => c.name), ["Lobby_Mixer"]);
    const refreshed = await quietly(() => callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" }));
    assert.equal(refreshed.status, 200);
  });

  test("GET /api/qsys/values hydrates a registered panel from the watch, and 404s an unknown one", async () => {
    await quietly(connect);
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/values")).status, 400);
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/values?panel=nope")).status, 404);
    qsysWatch.setPanels([
      { id: "panel-v", kind: "staff", addresses: [{ component: "Lobby_Mixer", control: "output.1.mute" }, { component: "Lobby_Mixer", control: "output.1.mute" }] },
    ]);
    named.add(watchChannel("panel-v"));
    subscriptionsChanged();
    await quietly(() => qsysWatch.recompute());
    await until(() => qsysWatch.current([{ component: "Lobby_Mixer", control: "output.1.mute" }]).size === 1, "mute read");
    const r = (await callRoute(qsysRoutes, "/api/qsys/values?panel=panel-v")).json as { ready: boolean; values: unknown[] };
    assert.equal(r.ready, true);
    // A change group carries a Boolean as a number, as a Core does; pages read it with isOn.
    assert.deepEqual(r.values, [{ component: "Lobby_Mixer", control: "output.1.mute", value: 0, string: "false", position: 0 }]);
  });
  test("GET /api/qsys/bindings reports the views' broken bindings against the live catalog and allowlist", async () => {
    await quietly(connect);
    const { viewsStore } = await import("../views-store.js");
    const object = (id: string, control: string) => ({
      id,
      x: 0,
      y: 0,
      w: 0.1,
      h: 0.1,
      z: 0,
      config: { type: "qsys-mute", binding: { component: "Lobby_Mixer", control } },
    });
    await viewsStore.save([
      { id: "v1", name: "V", kind: "custom", createdAt: "2026-01-01", layout: { version: 1, canvas: {}, objects: [object("ok", "output.1.mute"), object("bad", "nope")] } },
    ] as never);
    assert.equal((await put([MUTE])).status, 200);
    // The GET changes nothing: it answers what the subscriptions to the views, the allowlist and the catalog computed.
    const { qsysBindings } = await import("../qsys/qsys-bindings.js");
    await quietly(async () => {
      qsysBindings.start();
      await qsysBindings.refresh();
    });
    const r = await quietly(() => callRoute(qsysRoutes, "/api/qsys/bindings"));
    assert.equal(r.status, 200);
    const setPanels = mock.method(qsysWatch, "setPanels");
    try {
      await quietly(() => callRoute(qsysRoutes, "/api/qsys/bindings"));
      assert.equal(setPanels.mock.callCount(), 0, "a GET reset the watch's panels");
    } finally {
      setPanels.mock.restore();
    }
    assert.deepEqual(r.json, [{ panelId: "v1", objectId: "bad", address: { component: "Lobby_Mixer", control: "nope" }, problem: "missing-control" }]);
  });

  test("GET /api/qsys/bindings answers 503 with the reason while the check cannot read the views, never an empty list", async () => {
    await quietly(connect);
    const { viewsStore } = await import("../views-store.js");
    const { qsysBindings } = await import("../qsys/qsys-bindings.js");
    const failing = mock.method(viewsStore, "loadStrict", async () => {
      throw new Error("views.json: permission denied");
    });
    try {
      await quietly(() => qsysBindings.refresh());
      const r = await callRoute(qsysRoutes, "/api/qsys/bindings");
      assert.equal(r.status, 503, `a check that could not run answered ${r.status} ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, /could not run/);
      assert.equal((r.json as { code?: string }).code, "check-failed", "a page could not tell this 503 from no Core");
    } finally {
      failing.mock.restore();
    }
    await quietly(() => qsysBindings.refresh());
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/bindings")).status, 200, "a good run did not bring the report back");
  });

  test("POST /api/qsys/allowlist/add-panel adds every control the panel writes at the Core's range, and touches no existing entry", async () => {
    await quietly(connect);
    // Writable by direction, but one is a meter and one a number the Core gives no range: neither may be added.
    const rw = (Name: string, extra: object = {}) => ({ Name, Type: "Float", Value: 0, String: "0", Position: 0, Direction: "Read/Write", ...extra });
    fake.components.set("Aux", [rw("meter.1", { ValueMin: -100, ValueMax: 20 }), rw("trim")]);
    fake.componentTypes.set("Aux", "mixer");
    await quietly(() => callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" }));
    const { viewsStore } = await import("../views-store.js");
    const o = (id: string, config: unknown) => ({ id, x: 0, y: 0, w: 0.1, h: 0.1, z: 0, config });
    await viewsStore.save([
      {
        id: "p1",
        name: "Lobby",
        kind: "custom",
        surface: "console",
        createdAt: "2026-01-01",
        layout: {
          version: 1,
          canvas: {},
          objects: [
            o("f", { type: "qsys-fader", binding: { component: "Lobby_Mixer", control: "output.1.gain" }, orientation: "vertical", showDb: true, steps: false, stepDb: 1 }),
            o("m", { type: "qsys-mute", binding: { component: "Lobby_Mixer", control: "output.1.mute" } }),
            o("x", { type: "qsys-mute", binding: { component: "Lobby_Mixer", control: "nope" } }),
            // Read only: a meter is never added.
            o("r", { type: "qsys-meter", binding: { component: "Lobby_Mixer", control: "output.1.gain" }, form: "bar" }),
            o("am", { type: "qsys-fader", binding: { component: "Aux", control: "meter.1" }, orientation: "vertical", showDb: true, steps: false, stepDb: 1 }),
            o("at", { type: "qsys-fader", binding: { component: "Aux", control: "trim" }, orientation: "vertical", showDb: true, steps: false, stepDb: 1 }),
          ],
        },
      },
    ] as never);
    const { stageController } = await import("../stage-controller.js");
    await stageController.reloadViews();
    const tight = { ...MUTE, label: "set by hand" };
    assert.equal((await quietly(() => put([tight]))).status, 200);
    const r = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/add-panel", { method: "POST", body: { panelId: "p1" } }));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const body = r.json as { entries: AllowEntry[]; added: AllowEntry[]; skipped: unknown[] };
    assert.deepEqual(body.added, [{ component: "Lobby_Mixer", control: "output.1.gain", label: "Lobby_Mixer output.1.gain", min: -100, max: 20, confirm: "none" }]);
    assert.deepEqual(body.skipped, [
      { component: "Lobby_Mixer", control: "nope", reason: "not-in-design" },
      { component: "Aux", control: "meter.1", reason: "meter" },
      { component: "Aux", control: "trim", reason: "no-range" },
    ]);
    assert.deepEqual(await listed(), [tight, body.added[0]], "the hand-set entry changed, or the list was not saved");
    // Again: nothing more to add.
    const again = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/add-panel", { method: "POST", body: { panelId: "p1" } }));
    assert.deepEqual((again.json as { added: unknown[] }).added, []);
    // A panel that is not there is the dispatcher's answer, as on every view route: 404, view-not-found.
    const { handlerErrorStatus, handlerErrorCode } = await import("../remote-server.js");
    const gone = await callRoute(qsysRoutes, "/api/qsys/allowlist/add-panel", { method: "POST", body: { panelId: "gone" } }).then(
      (r) => assert.fail(`the route answered ${r.status} itself instead of throwing`),
      (e: unknown) => e,
    );
    assert.deepEqual([handlerErrorStatus(gone), handlerErrorCode(gone, handlerErrorStatus(gone))], [404, "view-not-found"]);
    assert.equal((await callRoute(qsysRoutes, "/api/qsys/allowlist/add-panel", { method: "POST", body: { panelId: 7 } })).status, 400);
    fake.components.delete("Aux");
    await quietly(() => callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" }));
  });
  test("POST /api/qsys/allowlist/allow adds only what the writer would accept, at the Core's range, under the revision check, and says so on /log", async () => {
    await quietly(connect);
    const ctl = (Name: string, Type: string, extra: object = {}) => ({ Name, Type, Value: 0, String: "0", Position: 0, Direction: "Read/Write", ...extra });
    fake.components.set("Zone_Amp", [
      ctl("gain", "Float", { ValueMin: -60, ValueMax: 0 }),
      ctl("mute", "Boolean"),
      ctl("level", "Float", { Direction: "Read Only", ValueMin: -60, ValueMax: 0 }),
      ctl("trim", "Float"),
    ]);
    fake.componentTypes.set("Zone_Amp", "amplifier");
    fake.components.set("Meters", [ctl("meter.1", "Float", { Direction: "Read Only", ValueMin: -100, ValueMax: 20 }), ctl("hold.time", "Float", { ValueMin: 0, ValueMax: 5 })]);
    fake.componentTypes.set("Meters", "meter2");
    try {
      assert.equal((await quietly(() => callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" }))).status, 200);
      await quietly(() => put([]));
      const read = (await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { rev: string };
      const allow = (body: Record<string, unknown>) => quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/allow", { method: "POST", body }));
      const names = async () => (await listed()).map((e) => `${e.component}/${e.control}`);
      // The count a confirmation shows: the writable controls on the Core, nothing saved.
      const dry = await allow({ scope: "all", dryRun: true });
      assert.deepEqual(dry.json, { count: 4, components: 2, room: 5000 }, "the preview counted a read-only, a meter, a meter component's setting or an unranged number");
      assert.deepEqual(await listed(), [], "a preview saved");
      // A control the writer would refuse is refused by name, never added.
      for (const [component, control] of [["Zone_Amp", "level"], ["Zone_Amp", "trim"], ["Meters", "meter.1"], ["Meters", "hold.time"]]) {
        assert.equal((await allow({ scope: "control", component, control })).status, 400, `${component}/${control} was allowed`);
      }
      assert.equal((await allow({ scope: "control", component: "Zone_Amp", control: "nope" })).status, 404);
      assert.equal((await allow({ scope: "component", component: "Nope" })).status, 404);
      assert.equal((await allow({ scope: "sideways" })).status, 400);
      assert.equal((await allow({ scope: "component", component: 7 })).status, 400);
      // A stale revision saves nothing.
      const stale = await allow({ scope: "all", rev: "0000000000000000" });
      assert.equal(stale.status, 409);
      assert.equal((stale.json as { code?: string }).code, "rev-changed");
      assert.deepEqual(await listed(), [], "a stale allow went through");
      // One control, at the Core's own range.
      const log = mock.method(console, "log", () => {});
      try {
        const one = await callRoute(qsysRoutes, "/api/qsys/allowlist/allow", { method: "POST", body: { scope: "control", component: "Zone_Amp", control: "gain", rev: read.rev } });
        assert.equal(one.status, 200, JSON.stringify(one.json));
        assert.deepEqual((one.json as { entries: AllowEntry[] }).entries.map((e) => [e.control, e.min, e.max]), [["gain", -60, 0]]);
        assert.ok(log.mock.calls.some((c) => String(c.arguments[0]) === "[qsys] allowlist: added 1 control(s) named Zone_Amp/gain, at the Core's own ranges"), "no [qsys] line named it");
        // A component adds what it lacks and leaves the entry it has.
        const comp = await callRoute(qsysRoutes, "/api/qsys/allowlist/allow", { method: "POST", body: { scope: "component", component: "Zone_Amp" } });
        assert.deepEqual((comp.json as { added: AllowEntry[] }).added.map((e) => e.control), ["mute"]);
        assert.ok(log.mock.calls.some((c) => String(c.arguments[0]) === "[qsys] allowlist: added 1 control(s) writable on Zone_Amp, at the Core's own ranges"));
        const all = await callRoute(qsysRoutes, "/api/qsys/allowlist/allow", { method: "POST", body: { scope: "all" } });
        assert.deepEqual((all.json as { added: AllowEntry[] }).added.map((e) => e.control), ["output.1.gain", "output.1.mute"]);
        assert.ok(log.mock.calls.some((c) => String(c.arguments[0]) === "[qsys] allowlist: added 2 control(s) writable on the Core, at the Core's own ranges"));
      } finally {
        log.mock.restore();
      }
      assert.deepEqual((await names()).sort(), ["Lobby_Mixer/output.1.gain", "Lobby_Mixer/output.1.mute", "Zone_Amp/gain", "Zone_Amp/mute"]);
      // More than the list can hold: the preview says how much room there is, and the save is refused whole.
      fake.components.set("Big", Array.from({ length: 5001 }, (_, i) => ctl(`b.${i}`, "Boolean")));
      assert.equal((await quietly(() => callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" }))).status, 200);
      const before = await listed();
      const over = await allow({ scope: "all", dryRun: true });
      assert.deepEqual(over.json, { count: 5001, components: 1, room: 4996 });
      const refused = await allow({ scope: "component", component: "Big" });
      assert.equal(refused.status, 400);
      assert.match((refused.json as { error: string }).error, /at most 5000 entries/);
      assert.deepEqual(await listed(), before, "a save over the cap changed the list");
    } finally {
      fake.components.delete("Zone_Amp");
      fake.components.delete("Meters");
      fake.components.delete("Big");
      await quietly(() => callRoute(qsysRoutes, "/api/qsys/catalog/refresh", { method: "POST" }));
    }
  });

  test("PUT /api/qsys/allowlist with the revision it read saves; over a revision since moved it is refused 409 and saves nothing", async () => {
    await quietly(() => put([GAIN]));
    const read = (await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { rev: string };
    assert.equal(typeof read.rev, "string");
    const ok = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries: [GAIN, MUTE], rev: read.rev } }));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const after = ok.json as { rev: string };
    assert.notEqual(after.rev, read.rev, "the revision did not move with the list");
    assert.equal(((await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { rev: string }).rev, after.rev, "the save answered a revision GET does not");
    // A page still holding the first revision.
    const stale = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries: [], rev: read.rev } }));
    assert.equal(stale.status, 409);
    assert.equal((stale.json as { code?: string }).code, "rev-changed");
    assert.deepEqual((await listed()).map((e) => e.control), ["output.1.gain", "output.1.mute"], "a stale save went through");
    // Two pages that read the same revision save at once: one lands, the other is refused.
    const both = await quietly(() =>
      Promise.all([
        callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries: [GAIN], rev: after.rev } }),
        callRoute(qsysRoutes, "/api/qsys/allowlist", { method: "PUT", body: { entries: [MUTE], rev: after.rev } }),
      ]),
    );
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], "both saves over one revision landed");
  });

  test("POST /api/qsys/allowlist/import with the revision it read imports; over a revision since moved it is refused 409 and imports nothing", async () => {
    await quietly(() => put([GAIN]));
    const read = (await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { rev: string };
    const file = (await callRoute(qsysRoutes, "/api/qsys/allowlist/export", { method: "POST" })).json as Record<string, unknown>;
    const ok = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/import", { method: "POST", body: { ...file, entries: [GAIN, MUTE], rev: read.rev } }));
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const after = ok.json as { rev: string; entries: AllowEntry[] };
    assert.deepEqual(after.entries, [GAIN, MUTE]);
    assert.equal(((await callRoute(qsysRoutes, "/api/qsys/allowlist")).json as { rev: string }).rev, after.rev, "the import answered a revision GET does not");
    const stale = await quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/import", { method: "POST", body: { ...file, entries: [], rev: read.rev } }));
    assert.equal(stale.status, 409);
    assert.equal((stale.json as { code?: string }).code, "rev-changed");
    assert.deepEqual(await listed(), [GAIN, MUTE], "a stale import went through");
    const bad = await callRoute(qsysRoutes, "/api/qsys/allowlist/import", { method: "POST", body: { ...file, rev: 7 } });
    assert.equal(bad.status, 400, "a rev that is not text was taken");
  });

  test("POST /api/qsys/allowlist/remove takes one entry off, says so on /log, and refuses an unlisted address and a bad body", async () => {
    await quietly(connect);
    await quietly(() => put([GAIN, MUTE]));
    const remove = (body: unknown) => quietly(() => callRoute(qsysRoutes, "/api/qsys/allowlist/remove", { method: "POST", body }));
    const unlisted = await remove({ component: "Lobby_Mixer", control: "nope" });
    assert.equal(unlisted.status, 404);
    const bad = await remove({ component: "Lobby_Mixer", control: 7 });
    assert.equal(bad.status, 400);
    assert.deepEqual(await listed(), [GAIN, MUTE], "a refused removal changed the list");
    const rev = qsysService.getStatus().rev ?? 0;
    const log = mock.method(console, "log", () => {});
    try {
      const ok = await callRoute(qsysRoutes, "/api/qsys/allowlist/remove", { method: "POST", body: { component: GAIN.component, control: GAIN.control } });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.deepEqual((ok.json as { entries: AllowEntry[] }).entries, [MUTE]);
      assert.ok(
        log.mock.calls.some((c) => String(c.arguments[0]) === "[qsys] allowlist: removed Lobby_Mixer/output.1.gain; 1 entries left"),
        "no [qsys] line named the removed entry",
      );
    } finally {
      log.mock.restore();
    }
    assert.deepEqual(await listed(), [MUTE]);
    // Open panels read the allowlist again on a connected status push, so a removal pushes one.
    await until(() => (qsysService.getStatus().rev ?? 0) > rev, "a status push after the removal");
    const again = await remove({ component: GAIN.component, control: GAIN.control });
    assert.equal(again.status, 404, "a second removal of the same entry was taken");
  });

  test("PUT /api/qsys/pin answers a save that failed as its own 500, says so on /log, and leaves the PIN as it was", async () => {
    const pin = (body: unknown) => callRoute(qsysRoutes, "/api/qsys/pin", { method: "PUT", body });
    await quietly(() => pin({ pin: "1357" }));
    // The file's place taken by a directory: the store's rename over it fails.
    const file = path.join(TMP, "qsys-pin.json");
    await fs.rm(file, { force: true });
    await fs.mkdir(path.join(file, "blocker"), { recursive: true });
    const warned: string[] = [];
    const warn = mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    let r;
    try {
      r = await pin({ pin: "2468" });
    } finally {
      warn.mock.restore();
      await fs.rm(file, { recursive: true, force: true });
    }
    assert.equal(r.status, 500, JSON.stringify(r.json));
    assert.equal((r.json as { error: string }).error, "the staff PIN could not be saved, so it is unchanged; see /log");
    assert.ok(warned.some((w) => w.startsWith("[qsys] the staff PIN could not be saved: ")), warned.join("\n"));
    assert.deepEqual((await callRoute(qsysRoutes, "/api/qsys/pin/check", { method: "POST", body: { pin: "1357" } })).json, { ok: true }, "the old PIN stopped opening");
    await quietly(() => pin({ pin: null }));
  });

  describe("component groups", () => {
    const groupsPut = (body: unknown) => quietly(() => callRoute(qsysRoutes, "/api/qsys/groups", { method: "PUT", body }));
    const read = async () => (await callRoute(qsysRoutes, "/api/qsys/groups")).json as { groups: { name: string; prefix: string }[]; rev: string };
    const FOYER = { name: "Foyer", prefix: "Foyer_" };
    const MA = { name: "MA Distribution", prefix: "MA_Dist_" };

    test("a stored list that breaks a rule reads as none, and the first save keeps it beside", async () => {
      assert.deepEqual((await read()).groups, []);
      const r = await groupsPut({ groups: [FOYER] });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const kept = (await fs.readdir(TMP)).filter((f) => f.startsWith("qsys-groups.json.invalid-"));
      assert.equal(kept.length, 1, "the invalid file was not kept beside");
      assert.match(await fs.readFile(path.join(TMP, kept[0]!), "utf8"), /"foyer_"/);
    });

    test("PUT saves a good list, trimmed, answers it with a new revision, and pushes it on qsys:groups", async () => {
      const pushed: unknown[] = [];
      addBroadcastListener((channel, payload) => {
        if (channel === "qsys:groups") pushed.push(payload);
      });
      const before = await read();
      const r = await groupsPut({ groups: [FOYER, { name: " MA Distribution ", prefix: " MA_Dist_ " }], rev: before.rev });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const saved = r.json as { groups: unknown[]; rev: string };
      assert.deepEqual(saved.groups, [FOYER, MA]);
      assert.notEqual(saved.rev, before.rev, "the revision did not move with the list");
      assert.deepEqual(await read(), saved, "GET does not answer what the save did");
      assert.deepEqual(pushed, [saved], "the save was not pushed once on qsys:groups");
    });

    test("PUT refuses a broken list whole with 400 naming the group, and saves nothing", async () => {
      const kept = await read();
      const bad: [unknown, RegExp][] = [
        [{ groups: [FOYER, { name: "foyer", prefix: "Lobby_" }] }, /group 2: another group already has the name foyer/],
        [{ groups: [FOYER, { name: "Lobby", prefix: "FOYER_" }] }, /group 2: another group already has the prefix FOYER_/],
        [{ groups: [{ name: "x".repeat(65), prefix: "A_" }] }, /group 1: name must be 1 to 64 characters/],
        [{ groups: [{ name: "A", prefix: "A\nB" }] }, /group 1: prefix must be 1 to 256 characters on one line/],
        [{ groups: Array.from({ length: 201 }, (_, i) => ({ name: `G${i}`, prefix: `P${i}_` })) }, /at most 200 groups/],
        [{ groups: "Foyer_" }, /groups must be a list/],
        [{}, /groups must be a list/],
        [{ groups: [], rev: 5 }, /rev must be the revision/],
      ];
      for (const [body, says] of bad) {
        const r = await groupsPut(body);
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
        assert.match((r.json as { error: string }).error, says);
      }
      assert.equal((await quietly(() => callRoute(qsysRoutes, "/api/qsys/groups", { method: "PUT", raw: "[" }))).status, 400);
      assert.deepEqual(await read(), kept, "a refused save changed the list");
    });

    test("PUT over a revision since moved is refused 409 rev-changed and saves nothing; of two saves over one revision, one lands", async () => {
      const first = await read();
      const moved = await groupsPut({ groups: [FOYER], rev: first.rev });
      assert.equal(moved.status, 200);
      const stale = await groupsPut({ groups: [], rev: first.rev });
      assert.equal(stale.status, 409);
      assert.equal((stale.json as { code?: string }).code, "rev-changed");
      assert.deepEqual((await read()).groups, [FOYER], "a stale save went through");
      const now = (await read()).rev;
      const both = await Promise.all([groupsPut({ groups: [MA], rev: now }), groupsPut({ groups: [], rev: now })]);
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], "both saves over one revision landed");
    });

    test("a refused save says so on /log as [qsys]", async () => {
      const warn = mock.method(console, "warn", () => {});
      try {
        await callRoute(qsysRoutes, "/api/qsys/groups", { method: "PUT", body: { groups: [FOYER, FOYER] } });
        assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).startsWith("[qsys] component groups save refused: group 2: another group already has the name")));
      } finally {
        warn.mock.restore();
      }
    });
  });
});
