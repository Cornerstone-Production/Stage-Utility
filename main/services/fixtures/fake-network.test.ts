// The shared stand-in for the network, held to what fake-network.ts says it does.
//
// Whether a refusal fails a TEST can only be seen from outside one, so those cases
// write a small test file, run it through `node --test`, and read the verdict.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { fakeNetwork, ok, reply } from "./fake-network.js";

const real = globalThis.fetch;

const dir = mkdtempSync(path.join(tmpdir(), "su-fake-network-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Run `body` as a test file of its own, with the way the app reads: a failure is caught. */
function runFile(body: string): { failed: boolean; output: string } {
  const file = path.join(dir, "child.test.mjs");
  const base = fileURLToPath(new URL("./fake-network.ts", import.meta.url));
  writeFileSync(
    file,
    `import { after, afterEach, describe, test } from "node:test";
import { fakeNetwork } from ${JSON.stringify(base)};
const appRead = (url, init) => fetch(url, init).then((r) => r.json()).catch(() => null);
${body}`,
  );
  // Without this the inner runner reports to the outer one instead of printing.
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const out = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { encoding: "utf8", env });
  return { failed: out.status !== 0, output: out.stdout + out.stderr };
}

describe("a request no route answers", () => {
  it("fails the test it was sent in, though the app swallowed the rejection", () => {
    const { failed, output } = runFile(`
      test("reads a route nobody declared", async (t) => {
        fakeNetwork({ "GET /api/state": {} }, t);
        await appRead("/api/state");
        await appRead("/api/patch?rack=1", { method: "PUT" });
      });
      test("the next one", async (t) => {
        fakeNetwork({ "GET /api/state": {} }, t);
        await appRead("/api/state");
      });`);
    assert.ok(failed, output);
    assert.match(output, /not ok \d+ - reads a route nobody declared/);
    assert.match(output, /\bok \d+ - the next one/, "the refusal was charged to a test that did nothing wrong");
    assert.match(output, /the test made 1 request\(s\) no route answers:\\?n?\s*PUT \/api\/patch\?rack=1/);
    assert.match(output, /GET \/api\/state/, "the message does not name the routes there are");
  });

  it("fails it when the table was installed for the whole file, nested or not", () => {
    const { failed, output } = runFile(`
      fakeNetwork({ "GET /api/state": {} });
      test("a good one", () => appRead("/api/state"));
      describe("a group", () => {
        test("a bad one", () => appRead("/api/patch"));
      });
      test("another good one", () => appRead("/api/state"));`);
    assert.ok(failed, output);
    assert.match(output, /\bok \d+ - a good one/);
    assert.match(output, /not ok \d+ - a bad one/);
    assert.match(output, /\bok \d+ - another good one/);
    assert.match(output, /unexpected GET \/api\/patch/);
  });

  it("fails the file when it is sent after the last test, from the file's own teardown", () => {
    const { failed, output } = runFile(`
      fakeNetwork({ "GET /api/state": {} });
      test("a good one", () => appRead("/api/state"));
      after(() => appRead("/api/late"));`);
    assert.ok(failed, output);
    assert.match(output, /unexpected GET \/api\/late/);
  });

  it("fails the file when a test's own table gets it after the test has ended", () => {
    const { failed, output } = runFile(`
      test("leaves a timer running", (t) => {
        fakeNetwork({ "GET /api/state": {} }, t);
        const held = globalThis.fetch;
        setTimeout(() => { appRead("https://real.invalid/late"); held("/api/held").catch(() => {}); }, 20);
      });
      test("has no table", () => new Promise((r) => setTimeout(r, 60)));`);
    assert.ok(failed, output);
    assert.match(output, /unexpected GET https:\/\/real\.invalid\/late/);
    assert.match(output, /unexpected GET \/api\/held/);
  });

  it("does not answer the next test from the last one's table", () => {
    const { failed, output } = runFile(`
      test("has a table", async (t) => { fakeNetwork({ "GET /x": { from: "a" } }, t); await appRead("/x"); });
      test("has none", async () => { console.log("GOT " + JSON.stringify(await appRead("/x"))); });`);
    assert.ok(failed, output);
    assert.match(output, /GOT null/);
    assert.match(output, /unexpected GET \/x/);
  });

  it("fails it for an answer JSON cannot carry, a mistake in the test", () => {
    const { failed, output } = runFile(`
      test("x", async (t) => { fakeNetwork({ "GET /x": { n: 1n } }, t); await appRead("/x"); });`);
    assert.ok(failed, output);
    assert.match(output, /unexpected answer, which no server can send: .*BigInt/);
  });

  it("fails it for what fetch is not handed here, or could not send", () => {
    for (const [call, said] of [
      ['new Request("https://h.invalid/x")', /unexpected Request for https:\/\/h\.invalid\/x/],
      ['"http://"', /unexpected GET http:\/\/, which fetch cannot send/],
      ['"/api/state", { headers: { "bad name": "1" } }', /unexpected GET \/api\/state, which fetch cannot send/],
    ] as const) {
      const { failed, output } = runFile(`test("x", async (t) => { fakeNetwork({ "GET /api/state": {} }, t); await appRead(${call}); });`);
      assert.ok(failed, `${call} passed:\n${output}`);
      assert.match(output, said);
    }
  });

  it("names the request even when the test failed first on an assertion", () => {
    const { output } = runFile(`
      test("both", async (t) => {
        fakeNetwork({}, t);
        await appRead("/api/patch");
        throw new Error("the assertion");
      });`);
    assert.match(output, /the assertion/);
    assert.match(output, /unexpected GET \/api\/patch/);
  });

  it("passes a file whose every request is declared, one declared to fail included", () => {
    const { failed, output } = runFile(`
      fakeNetwork({ "GET /api/down": () => { throw new TypeError("fetch failed"); } });
      test("down", () => appRead("/api/down"));`);
    assert.ok(!failed, output);
  });
});

describe("matching", () => {
  it("goes by method and path, and hands the query to the function", async (t) => {
    const net = fakeNetwork({ "GET /api/plans?serviceTypeId": (req) => ({ type: req.query.get("serviceTypeId") }), "POST /api/plans": { posted: true } }, t);
    assert.deepEqual(await (await fetch("/api/plans?serviceTypeId=st-1")).json(), { type: "st-1" });
    assert.deepEqual(await (await fetch("/api/plans", { method: "post" })).json(), { posted: true });
    assert.deepEqual(net.requests.map((r) => `${r.method} ${r.url}`), ["GET /api/plans?serviceTypeId=st-1", "POST /api/plans"]);
  });

  it("takes one segment for a :name, and a path written out first", async (t) => {
    const net = fakeNetwork({ "GET /api/boards/:id/slots": (req) => req.path, "GET /api/boards/main/slots": "main" }, t);
    const read = async (url: string) => (await fetch(url)).json();
    assert.equal(await read("/api/boards/b%2F1/slots"), "/api/boards/b%2F1/slots");
    assert.equal(await read("/api/boards/main/slots"), "main");
    assert.equal(net.sent("GET /api/boards/:id/slots").length, 1);
  });

  it("goes by the names of the parameters too, in any order, and not by their values", async (t) => {
    const net = fakeNetwork({ "GET /api/spl": "all", "GET /api/spl?metric&bucketSec": (req) => req.query.get("metric"), "GET /api/spl?day": "one day" }, t);
    const read = async (url: string) => (await fetch(url)).json();
    assert.equal(await read("/api/spl"), "all");
    assert.equal(await read("/api/spl?bucketSec=60&metric=a%26b"), "a&b");
    assert.equal(await read("/api/spl?day=1&day=2"), "one day");
    assert.equal(net.sent("GET /api/spl?metric&bucketSec").length, 1);
  });

  it("refuses a request fetch would send wrongly: no leading slash, patch in lower case, an object for a body, a GET with one", () => {
    const { failed, output } = runFile(`
      const routes = { "GET /api/x": {}, "PATCH /api/x": {}, "DELETE /api/x": {} };
      const send = (url, init) => fetch(url, init).catch(() => {});
      test("no slash", (t) => { fakeNetwork(routes, t); return send("api/x"); });
      test("patch", (t) => { fakeNetwork(routes, t); return send("/api/x", { method: "patch", body: "{}" }); });
      test("an object", (t) => { fakeNetwork(routes, t); return send("/api/x", { method: "PATCH", body: { a: 1 } }); });
      test("a list", (t) => { fakeNetwork(routes, t); return send("/api/x", { method: "PATCH", body: [1] }); });
      test("a GET with a body", (t) => { fakeNetwork(routes, t); return send("/api/x", { body: "{}" }); });
      test("delete, which fetch puts in capitals", (t) => { fakeNetwork(routes, t); return send("/api/x", { method: "delete" }); });
      test("a form", (t) => { fakeNetwork(routes, t); return send("/api/x", { method: "PATCH", body: new URLSearchParams("a=1") }); });`);
    assert.ok(failed);
    assert.deepEqual([...output.matchAll(/^(not ok|ok) \d+ - (.*)$/gm)].map((m) => `${m[1]}: ${m[2]}`), [
      "not ok: no slash",
      "not ok: patch",
      "not ok: an object",
      "not ok: a list",
      "not ok: a GET with a body",
      "ok: delete, which fetch puts in capitals",
      "ok: a form",
    ]);
    for (const why of [/GET api\/x, which has no leading "\/"/, /patch \/api\/x, a method fetch leaves in lower case/, /PATCH \/api\/x, whose body is an object and not JSON/, /GET \/api\/x, which fetch cannot send/]) assert.match(output, why);
  });

  it("refuses a request with a parameter missing, or one too many, and names the routes there are", () => {
    const { failed, output } = runFile(`
      test("missing", (t) => { fakeNetwork({ "GET /api/lane?serviceKey": {} }, t); return appRead("/api/lane"); });
      test("one too many", (t) => { fakeNetwork({ "GET /api/lane?serviceKey": {} }, t); return appRead("/api/lane?serviceKey=1&all=1"); });
      test("one where none was named", (t) => { fakeNetwork({ "GET /api/lane": {} }, t); return appRead("/api/lane?all=1"); });`);
    assert.ok(failed);
    assert.equal([...output.matchAll(/^not ok/gm)].length, 3, output);
    assert.match(output, /unexpected GET \/api\/lane, whose parameters are not those of "GET \/api\/lane\?serviceKey"/);
  });

  it("keeps a host apart from a path with none, and another host's path", () => {
    const { failed, output } = runFile(`
      const routes = { "GET https://api.example.com/v1/teams?limit": {}, "GET /v2/teams": {} };
      test("its host", (t) => { fakeNetwork(routes, t); return appRead(new URL("https://api.example.com/v1/teams?limit=9")); });
      test("no host", (t) => { fakeNetwork(routes, t); return appRead("/v1/teams"); });
      test("a host where none was named", (t) => { fakeNetwork(routes, t); return appRead("https://api.example.com/v2/teams"); });
      test("a longer path", (t) => { fakeNetwork(routes, t); return appRead("/v2/teams/7"); });
      test("a shorter path", (t) => { fakeNetwork(routes, t); return appRead("/v2"); });
      test("nothing where a :name goes", (t) => { fakeNetwork({ "GET /v2/:team/games": {} }, t); return appRead("/v2//games"); });`);
    assert.ok(failed);
    assert.deepEqual([...output.matchAll(/^(not ok|ok) \d+ - (.*)$/gm)].map((m) => `${m[1]}: ${m[2]}`), [
      "ok: its host",
      "not ok: no host",
      "not ok: a host where none was named",
      "not ok: a longer path",
      "not ok: a shorter path",
      "not ok: nothing where a :name goes",
    ]);
  });

  it("answers a path written out from its own routes alone, and records what it refuses", () => {
    const { failed, output } = runFile(`
      test("the pattern has those parameters", async (t) => {
        const net = fakeNetwork({ "GET /b/main": 1, "GET /b/:id?x": 2 }, t);
        await appRead("/b/main?x=1");
        await appRead("b/main");
        console.log("recorded " + net.requests.map((r) => r.url + " " + r.route).join(", "));
      });`);
    assert.ok(failed);
    assert.match(output, /unexpected GET \/b\/main\?x=1, whose parameters are not those of "GET \/b\/main"/);
    assert.match(output, /recorded \/b\/main\?x=1 null, b\/main null/);
  });

  it("refuses a route written twice, its parameters in another order", (t) => {
    assert.throws(() => fakeNetwork({ "GET /x?a&b": 1, "GET /x?b&a": 2 }, t), /"GET \/x\?b&a" is in the table twice/);
  });

  it("refuses a key that is not a route", (t) => {
    for (const key of ["/api/state", "GET api/state", "GET /api/plans?serviceTypeId=1", "get /api/state"]) {
      assert.throws(() => fakeNetwork({ [key]: {} }, t), /is not a route/, key);
    }
  });
});

describe("what a route answers", () => {
  it("a value is a 200, a reply and a Response are themselves, a throw is a dead network", async (t) => {
    const response = new Response("raw", { status: 418 });
    fakeNetwork(
      {
        "GET /value": [1, 2],
        "GET /reply": () => reply(409, { error: "taken" }),
        "GET /later": async () => ok("later"),
        "GET /response": () => response,
        "GET /down": () => {
          throw new TypeError("fetch failed");
        },
      },
      t,
    );
    const value = await fetch("/value");
    assert.deepEqual([value.ok, value.status, await value.json()], [true, 200, [1, 2]]);
    const refused = await fetch("/reply");
    assert.deepEqual([refused.ok, refused.status, await refused.text()], [false, 409, '{"error":"taken"}']);
    assert.equal(await (await fetch("/later")).json(), "later");
    assert.equal(await fetch("/response"), response);
    await assert.rejects(fetch("/down"), { name: "TypeError", message: "fetch failed" });
  });

  it("is a copy of its own at every read, and only what JSON carries", async (t) => {
    const body = { rows: [1], at: new Date(0), gone: undefined };
    const read = reply(200, body);
    fakeNetwork({ "GET /value": body, "GET /reply": () => read, "GET /nothing": () => undefined }, t);
    for (const path of ["/value", "/reply"]) {
      const first = (await (await fetch(path)).json()) as { rows: number[] };
      first.rows.push(2);
      assert.deepEqual(await (await fetch(path)).json(), { rows: [1], at: "1970-01-01T00:00:00.000Z" }, path);
    }
    const nothing = await fetch("/nothing");
    assert.deepEqual([await nothing.text(), nothing.body], ["", null]);
  });

  it("has what a real response has beside its JSON", async (t) => {
    fakeNetwork({ "GET /value": { a: 1 } }, t);
    const res = await fetch("/value");
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), '{"a":1}');
    assert.equal((await res.blob()).size, 7);
    assert.equal(await new Response(res.body).text(), '{"a":1}');
  });

  it("the function sees the whole request", async (t) => {
    const net = fakeNetwork({ "PUT /api/views/v1": null }, t);
    const signal = new AbortController().signal;
    await fetch("/api/views/v1", { method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"name":"Booth"}', signal, keepalive: true });
    const [req] = net.sent("PUT /api/views/v1");
    assert.deepEqual(req.body, { name: "Booth" });
    assert.equal(req.headers.get("content-type"), "application/json");
    assert.equal(req.signal, signal);
    assert.equal(req.init?.keepalive, true);
  });

  it("a promise holds the answer until the test settles it, and an abort ends the wait", async (t) => {
    const holds: ((v: unknown) => void)[] = [];
    fakeNetwork({ "GET /api/pco/live": () => new Promise((resolve) => holds.push(resolve)) }, t);
    const order: string[] = [];
    const first = fetch("/api/pco/live").then((r) => r.json()).then((v) => order.push(v as string));
    const second = fetch("/api/pco/live").then((r) => r.json()).then((v) => order.push(v as string));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, []);
    holds[1]!("second");
    await second;
    holds[0]!("first");
    await first;
    assert.deepEqual(order, ["second", "first"]);

    const stop = new AbortController();
    const cut = fetch("/api/pco/live", { signal: stop.signal });
    stop.abort();
    await assert.rejects(cut, { name: "AbortError" });
    await assert.rejects(fetch("/api/pco/live", { signal: stop.signal }), { name: "AbortError" });
    assert.equal(holds.length, 3, "a request already aborted reached its route");
  });

  it("lands in the turn a plain async stub's answer lands in", async (t) => {
    const turnsUntil = async (p: Promise<unknown>): Promise<number> => {
      let done = false;
      void p.then(() => (done = true));
      let turns = 0;
      for (; !done; turns++) await null;
      return turns;
    };
    let letGo!: (v: unknown) => void;
    const held = new Promise((resolve) => (letGo = resolve));
    fakeNetwork({ "GET /now": 1, "GET /held": () => held }, t);
    const byHand = async (wait?: Promise<unknown>) => (wait ? ok(await wait) : ok(1));

    assert.equal(await turnsUntil(fetch("/now")), await turnsUntil(byHand()));
    const [mine, theirs] = [turnsUntil(fetch("/held")), turnsUntil(byHand(held))];
    letGo(1);
    assert.equal(await mine, await theirs);
  });
});

describe("what it records", () => {
  it("is every request, in full and in order, the page's own traffic and a refused one included", async () => {
    const { output } = runFile(`
      const net = fakeNetwork({ "GET /api/state": {} });
      test("x", async () => {
        await appRead("/api/log/client", { method: "POST", body: '{"tag":"patch","message":"could not read"}' });
        await appRead("/api/state");
        await appRead("/api/events/subscribe", { method: "POST", body: '{"channels":["pco:live"]}' });
        await appRead("/api/patch");
        console.log("SEEN " + JSON.stringify(net.requests.map((r) => [r.method, r.url, r.body ?? null, r.route])));
      });`);
    assert.deepEqual(JSON.parse(/SEEN (\[.*\])/.exec(output)?.[1] ?? "null"), [
      ["POST", "/api/log/client", { tag: "patch", message: "could not read" }, "POST /api/log/client"],
      ["GET", "/api/state", null, "GET /api/state"],
      ["POST", "/api/events/subscribe", { channels: ["pco:live"] }, "POST /api/events/subscribe"],
      ["GET", "/api/patch", null, null],
    ]);
  });

  it("reads back by route, and as the lines sent to /log, until it is emptied", async (t) => {
    const net = fakeNetwork({ "GET /api/state": {} }, t);
    await fetch("/api/log/client", { method: "POST", body: '{"tag":"a","message":"b"}' });
    await fetch("/api/events/subscribe", { method: "POST", body: '{"channels":[]}' });
    await fetch("/api/state");
    assert.deepEqual(net.logs, [{ tag: "a", message: "b" }]);
    assert.deepEqual(net.sent("POST /api/events/subscribe").map((r) => r.body), [{ channels: [] }]);
    assert.equal(net.sent("GET /api/state").length, 1);
    net.requests.length = 0;
    assert.deepEqual([net.logs, net.sent("GET /api/state")], [[], []]);
  });

  it("a test can answer the page's own traffic itself", async (t) => {
    const net = fakeNetwork({ "POST /api/log/client": () => reply(500, {}) }, t);
    const res = await fetch("/api/log/client", { method: "POST", body: '{"tag":"a","message":"b"}' });
    assert.equal(res.status, 500);
    assert.equal(net.logs.length, 1);
  });

  it("refuses to count a route the test never declared", (t) => {
    const net = fakeNetwork({ "GET /api/state": {} }, t);
    assert.throws(() => net.sent("GET /api/stat"), /not one of this test's routes/);
  });
});

describe("the real fetch", () => {
  it("does not come back between tests, and a second table in one test is an error", async (t) => {
    await t.test("one", (inner) => {
      fakeNetwork({}, inner);
      assert.throws(() => fakeNetwork({}, inner), /already installed/);
    });
    assert.notEqual(globalThis.fetch, real);
    await t.test("two", (inner) => void fakeNetwork({}, inner));
  });

  it("comes back at the end of a file, after its teardown", () => {
    for (const install of [
      'fakeNetwork({ "GET /api/state": {} }); test("x", () => {});',
      'for (const n of [1, 2]) test("x" + n, (t) => void fakeNetwork({ "GET /api/state": {} }, t));',
    ]) {
      const { failed, output } = runFile(`
        const real = globalThis.fetch;
        ${install}
        after(() => {
          if (globalThis.fetch === real) throw new Error("gone before the teardown");
          process.on("exit", () => { console.log("restored: " + (globalThis.fetch === real)); });
        });`);
      assert.ok(!failed, output);
      assert.match(output, /restored: true/);
    }
  });
});
