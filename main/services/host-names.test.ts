// The host-name check: what is answered with no list, what is recorded, what is
// refused, and what turning refusal on accepts. Driven through a real HostNames
// over real stores in a temporary data directory, with a clock.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-host-names-", { home: true });

const { HostNames, hostNamesConfigStore, hostNamesSeenStore, MAX_SEEN } = await import("./host-names.js");
const { alwaysAnswered, listableName, HOST_NAMES_CHANNEL } = await import("./host-name-rules.js");
const { hostnameOf } = await import("./http-origin.js");
const { addBroadcastListener } = await import("./broadcaster.js");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
let clock = Date.parse("2026-10-20T12:00:00Z");
let names: InstanceType<typeof HostNames>;
let said: ReturnType<typeof recordConsole>;
/** What the code under test has written at warn, and at log, so far. */
const warned = () => said.text("warn");
const logged = () => said.text("log");
let broadcasts: unknown[] = [];

addBroadcastListener((channel, payload) => {
  if (channel === HOST_NAMES_CHANNEL) broadcasts.push(payload);
});

const req = (pathname = "/api/state") => ({ method: "GET", path: pathname, from: "192.168.1.23", userAgent: "Mozilla/5.0 Chrome/141.0" });
/** A name in use: seen now and again two days on. */
const established = (name: string) => {
  names.check(name, req());
  clock += 2 * DAY;
  names.check(name, req());
};
const settle = () => new Promise((r) => setTimeout(r, 5));
const refusals = () => warned().filter((l) => l.includes("refused host name")).length;

function make() {
  const n = new HostNames(hostNamesConfigStore, hostNamesSeenStore, { now: () => clock, machineName: () => "stage-utility", changeDelayMs: 0 });
  n.setPublicUrlSource(() => "http://stageutility.prod.example.org");
  return n;
}

beforeEach(async (t) => {
  said = recordConsole(t);
  broadcasts = [];
  await hostNamesConfigStore.save({ accepted: [], dismissed: [] });
  await hostNamesSeenStore.save({ names: [] });
  names = make();
  await names.init();
});

afterEach(async () => {
  await names.stop();
});

describe("answered with no list", () => {
  for (const host of [
    "192.168.1.50:8788",
    "[fe80::1]:8788",
    "localhost:3000",
    "display.localhost",
    "stage-display",
    "STAGE-DISPLAY.local",
    "cam.internal",
    "box.home.arpa",
    "2130706433",
  ]) {
    test(host, async () => {
      await names.turnRefusalOn([]);
      assert.equal(names.check(host, req()).answer, true);
    });
  }

  test("a request with no Host at all, which no browser sends", async () => {
    await names.turnRefusalOn([]);
    assert.equal(names.check(undefined, req()).answer, true);
  });

  test("the Public address, in any case and with a trailing dot", async () => {
    await names.turnRefusalOn([]);
    assert.equal(names.check("StageUtility.Prod.Example.org.:8788", req()).answer, true);
  });

  test("a .lan name is NOT: the suffix is not reserved", () => {
    assert.equal(alwaysAnswered(hostnameOf("box.lan")!), false);
  });
});

describe("a name not on the list", () => {
  test("is answered while refusal is off, recorded once, and logged once", () => {
    assert.equal(names.check("rebind-7f3a.attacker.example", req()).answer, true);
    assert.equal(names.check("rebind-7f3a.attacker.example", req("/api/log")).answer, true);
    const view = names.view();
    assert.deepEqual(view.waiting.map((w) => [w.name, w.count, w.client]), [["rebind-7f3a.attacker.example", 2, "Chrome"]]);
    assert.equal(warned().filter((l) => l.includes("is not on the list")).length, 1, warned().join("\n"));
  });

  test("is refused while refusal is on, reads and writes alike", async () => {
    await names.turnRefusalOn([]);
    assert.deepEqual(names.check("rebind-7f3a.attacker.example:8788", req()), { answer: false, name: "rebind-7f3a.attacker.example" });
    assert.equal(names.check("rebind-7f3a.attacker.example", { ...req(), method: "POST" }).answer, false);
  });

  test("is answered once accepted, and refused again once removed", async () => {
    await names.turnRefusalOn([]);
    names.check("ha.example.org", req());
    assert.deepEqual(await names.add("ha.example.org", "accepted"), { ok: true });
    assert.equal(names.check("ha.example.org", req()).answer, true);
    assert.deepEqual(names.view().waiting, []);
    await names.remove("ha.example.org");
    assert.equal(names.check("ha.example.org", req()).answer, false);
  });

  test("keeps every name when several are added or dismissed at once", async () => {
    names.check("seen.example.org", req());
    await Promise.all([
      names.add("a.example.org", "added"),
      names.add("b.example.org", "added"),
      names.dismiss("seen.example.org"),
      names.turnRefusalOn(["a.example.org", "b.example.org"]),
    ]);
    const held = (await hostNamesConfigStore.load()) as { accepted: { name: string }[]; dismissed: string[]; enforce?: boolean };
    for (const view of [names.view(), { accepted: held.accepted, dismissed: held.dismissed.map((name) => ({ name })), enforce: held.enforce === true }]) {
      assert.deepEqual(view.accepted.map((a) => a.name).sort(), ["a.example.org", "b.example.org"]);
      assert.deepEqual(view.dismissed.map((d) => d.name), ["seen.example.org"]);
      assert.equal(view.enforce, true);
    }
  });

  test("tells the card, once per new name, not once per request", async () => {
    names.check("ha.example.org", req());
    await settle();
    assert.deepEqual(broadcasts, [{ waiting: 1, enforce: false }]);
    for (let i = 0; i < 5; i++) names.check("ha.example.org", req());
    await settle();
    assert.equal(broadcasts.length, 1);
  });
});

describe("the refusal log", () => {
  test("a refused name: one line, then one an hour with the count", async () => {
    await names.turnRefusalOn([]);
    for (let i = 0; i < 5; i++) names.check("rebind-3.attacker.example", req());
    assert.equal(refusals(), 1, warned().join("\n"));
    clock += 61 * 60 * 1000;
    await names.tick();
    assert.equal(refusals(), 2, warned().join("\n"));
    assert.match(warned().at(-1)!, /4 more request/);
    await names.tick();
    assert.equal(refusals(), 2, "a quiet hour logs nothing");
  });

  test("a name seen and dismissed before refusal turned on still logs its first refusal", async () => {
    names.check("rebind-4.attacker.example", req());
    assert.deepEqual(await names.dismiss("rebind-4.attacker.example"), { ok: true });
    await names.turnRefusalOn([]);
    names.check("rebind-4.attacker.example", req());
    assert.equal(refusals(), 1, warned().join("\n"));
  });

  test("a Host that is not a name is refused on a line too", async () => {
    await names.turnRefusalOn([]);
    assert.equal(names.check("a b", req()).answer, false);
    assert.equal(refusals(), 1, warned().join("\n"));
  });

  for (const enforce of [false, true]) {
    test(`a burst of names is logged a few at a time, then counted, with refusal ${enforce ? "on" : "off"}`, async () => {
      await (enforce ? names.turnRefusalOn([]) : names.turnRefusalOff());
      // Past the seen list's cap, so the lines about forgotten names count too.
      for (let i = 0; i < 2 * MAX_SEEN; i++) names.check(`burst-${i}.attacker.example`, req());
      const lines = warned().filter((l) => l.includes(".attacker.example")).length;
      assert.equal(lines, 5, warned().join("\n"));
      await names.tick();
      assert.match(warned().at(-1)!, /more line\(s\) about names not on the list/);
    });
  }
});

describe("turning refusal on", () => {
  test("takes exactly the names kept: a name left out, however long it was in use, is refused", async () => {
    established("ha.example.org");
    established("rebind-1.attacker.example");
    names.check("burst.attacker.example", req());
    assert.deepEqual(await names.turnRefusalOn(["ha.example.org"]), { ok: true });
    assert.deepEqual(names.view().accepted.map((a) => [a.name, a.source]), [["ha.example.org", "accepted"]]);
    assert.equal(names.enforcing, true);
    assert.equal(names.check("ha.example.org", req()).answer, true);
    for (const refused of ["rebind-1.attacker.example", "burst.attacker.example"]) {
      assert.equal(names.check(refused, req()).answer, false, refused);
    }
  });

  test("accepts nothing by itself, whatever was seen over however many days", async () => {
    established("ha.example.org");
    await names.turnRefusalOn([]);
    assert.deepEqual(names.view().accepted, []);
    assert.equal(names.check("ha.example.org", req()).answer, false);
  });

  test("a listed name left out comes off the list; one kept keeps its source", async () => {
    await names.add("keep.example.org", "added");
    await names.add("drop.example.org", "added");
    await names.turnRefusalOn(["keep.example.org"]);
    assert.deepEqual(names.view().accepted.map((a) => [a.name, a.source]), [["keep.example.org", "added"]]);
  });

  test("refuses, changing nothing, a name that never reached the server", async () => {
    names.check("seen.example.org", req());
    const r = await names.turnRefusalOn(["seen.example.org", "invented.example.org"]);
    assert.equal(r.ok, false);
    assert.equal(names.enforcing, false);
    assert.deepEqual(names.view().accepted, []);
  });

  test("refuses, changing nothing, when the name in use would stop being answered", async () => {
    await names.add("ha.example.org", "added");
    const r = await names.turnRefusalOn([], "ha.example.org");
    assert.deepEqual(r, { ok: false, lockout: true, error: 'You are using this server as "ha.example.org": keep it on the list, or turning refusal on would lock you out.' });
    assert.equal(names.enforcing, false);
    assert.deepEqual(names.view().accepted.map((a) => a.name), ["ha.example.org"]);
    assert.deepEqual(await names.turnRefusalOn(["ha.example.org"], "ha.example.org"), { ok: true });
  });

  test("an IP address, or the machine's own name, in use needs no entry", async () => {
    assert.deepEqual(await names.turnRefusalOn([], "192.168.1.9"), { ok: true });
  });

  test("a dismissed name that is kept comes off the dismissed list", async () => {
    names.check("ha.example.org", req());
    await names.dismiss("ha.example.org");
    await names.turnRefusalOn(["ha.example.org"]);
    assert.deepEqual(names.view().dismissed, []);
    assert.equal(names.check("ha.example.org", req()).answer, true);
  });

  test("logs one [security] line saying how many names were kept and how many left out", async () => {
    await names.add("drop.example.org", "added");
    names.check("a.example.org", req());
    names.check("b.example.org", req());
    said.lines.length = 0;
    await names.turnRefusalOn(["a.example.org"]);
    assert.ok(
      logged().includes("[security] host names: refusing names not on the list; kept 1 name(s), left out 2"),
      logged().join("\n"),
    );
  });

  test("a second turn-on while refusal is on is refused with a sentence, and changes nothing", async () => {
    await names.turnRefusalOn([]);
    names.check("late.example.org", req());
    const r = await names.turnRefusalOn(["late.example.org"]);
    assert.deepEqual(r, { ok: false, error: "Refusal is already on. Turn it off to choose the names again." });
    assert.deepEqual(names.view().accepted, []);
  });

  test("names that are always answered in the list are skipped, not refused", async () => {
    names.check("ha.example.org", req());
    const r = await names.turnRefusalOn(["192.168.1.9", "localhost", "stage-display", "panel.local", "HA.example.org"]);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(names.view().accepted.map((a) => a.name), ["ha.example.org"]);
  });

  test("junk in the list is still refused", async () => {
    assert.equal((await names.turnRefusalOn(["not a name!"])).ok, false);
    assert.equal(names.enforcing, false);
  });

  test("more than 200 names is refused with a sentence, changing nothing", async () => {
    const many = Array.from({ length: 201 }, (_, i) => `n${i}.example.org`);
    await hostNamesConfigStore.save({ accepted: many.map((name) => ({ name, source: "added", at: "" })), dismissed: [] });
    await names.stop();
    names = make();
    await names.init();
    const r = await names.turnRefusalOn(many);
    assert.deepEqual(r, { ok: false, error: "The list holds at most 200 names; untick some." });
    assert.equal(names.enforcing, false);
    assert.equal((await names.turnRefusalOn(many.slice(0, 200))).ok, true);
  });

  test("a listed name the Public address now answers for stays listed and is not logged as removed", async () => {
    await hostNamesConfigStore.save({ accepted: [{ name: "stageutility.prod.example.org", source: "added", at: "" }], dismissed: [] });
    await names.stop();
    names = make();
    await names.init();
    said.lines.length = 0;
    assert.deepEqual(await names.turnRefusalOn([]), { ok: true });
    assert.deepEqual(names.view().accepted.map((a) => a.name), ["stageutility.prod.example.org"]);
    // Not said at any level, not only at log.
    assert.ok(!said.text().some((l) => l.includes("taken off the list")), said.text().join("\n"));
  });

  test("the machine's own dotted name, in use, needs no entry", async () => {
    const box = new HostNames(hostNamesConfigStore, hostNamesSeenStore, { now: () => clock, machineName: () => "box.prod.example.org", changeDelayMs: 0 });
    await box.init();
    assert.deepEqual(box.view().automatic.map((a) => a.name), ["box.prod.example.org"]);
    assert.deepEqual(await box.turnRefusalOn([], "box.prod.example.org"), { ok: true });
    await box.stop();
  });

  test("survives a restart: the switch and the list are config", async () => {
    established("ha.example.org");
    await names.turnRefusalOn(["ha.example.org"]);
    await names.stop();
    const again = make();
    await again.init();
    assert.equal(again.enforcing, true);
    assert.equal(again.check("ha.example.org", req()).answer, true);
    assert.equal(again.check("rebind-2.attacker.example", req()).answer, false);
    await again.stop();
  });
});

describe("a save that fails", () => {
  test("changes nothing: the switch stays off, the name is not answered", async () => {
    const save = hostNamesConfigStore.save.bind(hostNamesConfigStore);
    hostNamesConfigStore.save = () => Promise.reject(new Error("disk full"));
    try {
      await assert.rejects(names.turnRefusalOn([]), /disk full/);
      assert.equal(names.enforcing, false);
      await assert.rejects(names.add("new.example.org", "added"), /disk full/);
      assert.deepEqual(names.view().accepted, []);
    } finally {
      hostNamesConfigStore.save = save;
    }
  });
});

test("counts reach disk when the server stops", async () => {
  names.check("ha.example.org", req());
  await settle();
  names.check("ha.example.org", req());
  await names.stop();
  const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "host-names-seen.json"), "utf8"));
  assert.equal(onDisk.names.find((s: { name: string }) => s.name === "ha.example.org")?.count, 2);
});

test(`remembers at most ${MAX_SEEN} names, forgetting the least established`, () => {
  for (let i = 0; i < MAX_SEEN + 5; i++) {
    clock += 1000;
    names.check(`n${i}.example.org`, req());
  }
  const waiting = names.view().waiting.map((w) => w.name);
  assert.equal(waiting.length, MAX_SEEN);
  assert.ok(!waiting.includes("n0.example.org"));
  assert.ok(waiting.includes(`n${MAX_SEEN + 4}.example.org`));
});

describe("what may go on the list", () => {
  test("a pasted address keeps its host", () => {
    assert.deepEqual(listableName("http://Stage.Example.org:8788/display-1"), { ok: true, name: "stage.example.org" });
    assert.deepEqual(listableName("stage.example.org/display-1"), { ok: true, name: "stage.example.org" });
  });
  test("an underscore, which browsers send, is a name", () => {
    assert.deepEqual(listableName("panel_2.example.org"), { ok: true, name: "panel_2.example.org" });
  });
  test("an IP, a no-dot name and a junk string are refused with a reason", () => {
    for (const v of ["10.0.0.5", "stage-display", "cam.local", "bad name.example.org", ""]) assert.equal(listableName(v).ok, false, v);
  });
  test("a name with a character no name takes is refused in words that list what is taken, underscores included", () => {
    // The refusal said "letters, digits, dots and hyphens" while the rule took
    // underscores too, so the card told an operator their working name was wrong.
    // One that does not parse as a host, and one that parses but is not a name.
    for (const v of ["bad name.example.org", "a*b.example.org"]) {
      assert.deepEqual(listableName(v), { ok: false, error: "Use letters, digits, dots, hyphens and underscores only." }, v);
    }
  });
  test("the service refuses the same", async () => {
    assert.equal((await names.add("10.0.0.5", "added")).ok, false);
    assert.deepEqual(names.view().accepted, []);
  });
  test("only a waiting name can be dismissed: not an unseen one, not a listed one", async () => {
    assert.equal((await names.dismiss("never-seen.example.org")).ok, false);
    await names.add("ha.example.org", "added");
    assert.equal((await names.dismiss("ha.example.org")).ok, false);
    assert.deepEqual(names.view().dismissed, []);
  });
});

describe("a saved seen list with rows that are not names", () => {
  const good = { name: "good.example.org", firstSeen: "2026-10-01T12:00:00.000Z", lastSeen: "2026-10-19T12:00:00.000Z", count: 3, lastFrom: "192.168.1.9", client: "Chrome" };

  test("init() still completes, keeps the good rows and names the others on /log", async () => {
    // Two waiting rows with no lastSeen: sorting them threw inside init(), which
    // the server start awaits, so the server never came up.
    const bad = [
      { name: "nolast-a.example.org", firstSeen: good.firstSeen, count: 1 },
      { name: "nolast-b.example.org", firstSeen: good.firstSeen, count: 1 },
      { name: "baddate.example.org", firstSeen: "yesterday", lastSeen: "soon", count: 1 },
      { name: "nocount.example.org", firstSeen: good.firstSeen, lastSeen: good.lastSeen, count: "many" },
      { firstSeen: good.firstSeen, lastSeen: good.lastSeen, count: 1 },
      null,
    ];
    await hostNamesSeenStore.save({ names: [...bad, good] } as never);
    await names.stop();
    names = make();
    await names.init();
    assert.deepEqual(names.view().waiting.map((w) => w.name), ["good.example.org"]);
    const lines = warned().filter((l) => l.includes("skipped 6 saved seen names"));
    assert.equal(lines.length, 1, warned().join("\n"));
    for (const n of ["nolast-a.example.org", "nolast-b.example.org", "baddate.example.org", "nocount.example.org"]) {
      assert.ok(lines[0]!.includes(n), `${n} not named: ${lines[0]}`);
    }
  });

  test("a row with no address or client reads as blank, not as a bad row", async () => {
    const { lastFrom: _f, client: _c, ...bare } = good;
    await hostNamesSeenStore.save({ names: [bare] } as never);
    await names.stop();
    names = make();
    await names.init();
    assert.deepEqual(names.view().waiting.map((w) => [w.name, w.lastFrom, w.client]), [["good.example.org", "", ""]]);
    assert.equal(warned().filter((l) => l.includes("skipped")).length, 0);
  });
});

describe("a restored list", () => {
  const check = async (raw: unknown) => {
    const { restoreCheckFor } = await import("./stores.js");
    const run = restoreCheckFor("host-names.json");
    assert.ok(run, "the host names file has no restore check");
    return run(raw);
  };
  const entry = (name: string) => ({ name, source: "added", at: "2026-10-20T12:00:00.000Z" });

  test("with the same accepted name twice is refused, however it is cased", async () => {
    const result = await check({ accepted: [entry("ha.example.org"), entry("HA.example.org")], dismissed: [] });
    assert.equal(result.ok, false);
    assert.match(String((result as { reason?: string }).reason), /accepted host name "ha.example.org" is listed twice/);
  });
  test("with the same dismissed name twice is refused", async () => {
    const result = await check({ accepted: [], dismissed: ["a.example.org", "a.example.org"] });
    assert.equal(result.ok, false);
    assert.match(String((result as { reason?: string }).reason), /dismissed host name "a.example.org" is listed twice/);
  });
  test("keeps distinct names, and a name on both lists is each list's own", async () => {
    const result = await check({ accepted: [entry("a.example.org"), entry("b.example.org")], dismissed: ["a.example.org"] });
    assert.equal(result.ok, true);
  });
});
