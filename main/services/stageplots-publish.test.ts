// Publishing a venue's stage plots behind a secret link, end to end: the publisher, the
// app's real store (in a scratch data dir) and the real Worker request handler over HTTP
// (fixtures/publish-receiver.ts), so routing, the token, validation and the limits are
// the Worker's own and not a second reading of the protocol page.
//
// Lists that must stay exact are literal, sorted, one entry to a line.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { captureConsole, captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stageplots-publish-");

const { FakeReceiver, applyThenLose, assertTook, waitFor } = await import("./fixtures/publish-receiver.js");
const { parsePublishUrl } = await import("./servicecue-publish-rules.js");
const { stageplotsStore, checkStagePlotsDoc } = await import("./stageplots-store.js");
const { StagePlotsPublisher, landingList } = await import("./stageplots-publish.js");
const { PUBLISH_MAX_BODY_BYTES, isStagePlotsSecret } = await import("../types/servicecue-publish.js");

import type { FakeReceiver as Receiver, Received } from "./fixtures/publish-receiver.js";
import type { PlotItem, PublishedPlot, PublishedVenue, StagePlotsDoc, Venue } from "../types/stageplots.js";
import type { PatchFile } from "../types/patch.js";
import { until } from "./fixtures/within.js";

const TOKEN = "k".repeat(40);
const SP = /^\/_publish\/v1\/stageplots\/([^/]+)(?:\/(.+))?$/;

/** A WebP the Worker takes: RIFF, a size, WEBP, then `size` bytes in all. */
function webp(size = 2048, fill = 7): Uint8Array {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  bytes.set(new TextEncoder().encode("WEBP"), 8);
  return bytes;
}

const hash = (i: number) => i.toString(16).padStart(16, "0");

function item(id: string, extra: Partial<PlotItem> = {}): PlotItem {
  return { id, type: "box", x: 10, y: 10, w: 40, h: 30, rotation: 0, label: "Wedge", color: null, notes: "", inputs: [], ...extra };
}

/** One venue with `plots` plots, plot i drawn on background i (of `backgrounds`), or none past them. */
function venueDoc(plots = 2, backgrounds = 2, items: (i: number) => PlotItem[] = (i) => [item(`i-${i}`)]): StagePlotsDoc {
  const bgs = Array.from({ length: backgrounds }, (_, i) => ({
    id: `b-${i}`,
    name: `Plan ${i}`,
    original: { hash: hash(1000 + i), mime: "image/png" as const, bytes: 1000 },
    source: { hash: hash(1000 + i), ext: "png" as const },
    converted: { hash: hash(i + 1), width: 2400, height: 1600, bytes: 2048 },
    cleanup: true,
    pdfPage: null,
    pdfPages: null,
  }));
  const ps = Array.from({ length: plots }, (_, i) => ({
    id: `p-${i}`,
    venueId: "v-1",
    name: `Plot ${i}`,
    backgroundId: i < backgrounds ? `b-${i}` : null,
    bgFade: 0.4,
    items: items(i),
    version: 1,
  }));
  return {
    venues: [{ id: "v-1", name: "Main room", slug: null, oldSlugs: [], kind: "home", notes: "Side door.", plotIds: ps.map((p) => p.id), defaultPlotId: "p-0" }],
    backgrounds: bgs,
    plots: ps,
    overrides: [],
    pendingRemovals: [],
  };
}

interface Harness {
  page: Receiver;
  publisher: InstanceType<typeof StagePlotsPublisher>;
  images: Map<string, Uint8Array>;
  saved: StagePlotsDoc[];
  plan: { planId: string | null; planDates: string | null; serviceTypeId: string | null };
  /** The patch the publisher reads; null reads as a patch that cannot be read. */
  patch: { file: PatchFile | null };
  /** How many times the publisher asked where to publish: once per republish that got past its fingerprint. */
  targetCalls: () => number;
  /** Tell the publisher a channel was broadcast, as the app's broadcaster does. */
  hear: (channel: string) => void;
  /** Change the document as a route would, and broadcast it. */
  edit: (fn: (doc: StagePlotsDoc) => StagePlotsDoc) => Promise<void>;
  venue: () => Promise<Venue>;
  /** Stop the publisher and start another on the same store, page and seams: a restart. */
  restart: () => Promise<void>;
}

let open: Harness | null = null;
/** Every fake page a test started, for the standing check after it. */
const pages: { page: Receiver; origin: string }[] = [];

/** A fake page (the Worker's real handler), registered for the standing check. */
async function startPage(): Promise<Receiver> {
  const page = await FakeReceiver.start();
  page.token = TOKEN;
  // The origin read now: a test may close its page before the check runs.
  pages.push({ page, origin: page.origin });
  return page;
}

/**
 * THE STANDING CHECK, after every test: every secret any fake page holds is on a venue or in
 * the store's pending removals, against that page. A secret live on a page that the store does
 * not know of is a link nothing can ever take down.
 */
async function assertNoUnknownLinks(): Promise<void> {
  const doc = await stageplotsStore.get();
  for (const { page, origin: raw } of pages) {
    const origin = parsePublishUrl(raw);
    assert.ok(origin.ok);
    const known = new Set([
      ...doc.venues.flatMap((v) => (v.publish && v.publish.origin === origin.origin ? [v.publish.secret] : [])),
      ...doc.pendingRemovals.filter((e) => e.origin === origin.origin).map((e) => e.secret),
    ]);
    const live = new Set([...page.hub.stageplots.keys()].map((id) => id.slice(0, id.indexOf("/"))));
    for (const secret of live) assert.ok(known.has(secret), `a secret is live on ${raw} and the store does not know it`);
  }
}

async function harness(
  doc: StagePlotsDoc = venueDoc(),
  opts: {
    target?: () => Promise<unknown>;
    client?: (t: { origin: string; token: string }) => unknown;
    patchRetry?: { firstMs: number; maxMs: number };
    landingRetry?: { firstMs: number; maxMs: number };
    republishRetry?: { firstMs: number; maxMs: number };
    /** Hand every write of the publisher's back to it as a stageplots:updated, as the app's broadcaster does. */
    echo?: boolean;
  } = {},
): Promise<Harness> {
  const page = await startPage();
  const parsed = parsePublishUrl(page.origin);
  assert.ok(parsed.ok);
  await stageplotsStore.update(() => checkStagePlotsDoc(structuredClone(doc)));
  const images = new Map<string, Uint8Array>();
  for (const b of doc.backgrounds) images.set(b.converted.hash, webp());
  const saved: StagePlotsDoc[] = [];
  const plan = { planId: null as string | null, planDates: null as string | null, serviceTypeId: null as string | null };
  const patch: { file: PatchFile | null } = { file: { sheets: [], updatedAt: "" } };
  let listener: (channel: string) => void = () => undefined;
  let targetCalls = 0;
  const target = (opts.target as () => Promise<never>) ?? (async () => ({ ok: true, origin: parsed.origin, token: TOKEN }));
  const deps: ConstructorParameters<typeof StagePlotsPublisher>[0] = {
    target: () => {
      targetCalls++;
      return target();
    },
    store: stageplotsStore,
    image: async (h) => images.get(h) ?? null,
    plan: () => plan,
    patch: async () => {
      if (!patch.file) throw new Error("patch.json could not be read (EIO)");
      return structuredClone(patch.file);
    },
    timeZone: () => "America/Chicago",
    onSaved: (d) => {
      saved.push(d);
      if (opts.echo) listener("stageplots:updated");
    },
    listen: (cb) => (listener = cb),
    debounceMs: 30,
    ...(opts.client ? { client: opts.client as never } : {}),
    ...(opts.patchRetry ? { patchRetry: opts.patchRetry } : {}),
    ...(opts.landingRetry ? { landingRetry: opts.landingRetry } : {}),
    ...(opts.republishRetry ? { republishRetry: opts.republishRetry } : {}),
  };
  const publisher = new StagePlotsPublisher(deps);
  publisher.start();
  const h: Harness = {
    page,
    publisher,
    images,
    saved,
    plan,
    patch,
    targetCalls: () => targetCalls,
    hear: (channel) => listener(channel),
    edit: async (fn) => {
      await stageplotsStore.update(fn);
      listener("stageplots:updated");
    },
    venue: async () => (await stageplotsStore.get()).venues.find((v) => v.id === "v-1")!,
    restart: async () => {
      await h.publisher.stop();
      h.publisher = new StagePlotsPublisher(deps);
      h.publisher.start();
    },
  };
  open = h;
  return h;
}

afterEach(async () => {
  await open?.publisher.stop();
  try {
    await assertNoUnknownLinks();
  } finally {
    for (const { page } of pages.splice(0)) await page.close().catch(() => undefined);
    open = null;
  }
});

const pending = async () => (await stageplotsStore.get()).pendingRemovals;

/** The StagePlots requests the page received, as "METHOD secret key". */
function spRequests(page: Receiver): { method: string; secret: string; key: string | null; r: Received }[] {
  return page.requests.flatMap((r) => {
    const m = SP.exec(r.path);
    return m ? [{ method: r.method, secret: m[1]!, key: m[2] ?? null, r }] : [];
  });
}

/** What a visitor gets for a key, through the real handler. */
async function visit(page: Receiver, secret: string, key: string): Promise<{ status: number; body: string }> {
  const a = await page.worker({ method: "GET", path: `/stageplots/${secret}/${key}`, headers: {}, body: "", bytes: Buffer.alloc(0), at: 0 });
  return { status: a.status, body: a.body ?? "" };
}

const host = (page: Receiver) => new URL(page.origin).host;

describe("the landing list", () => {
  test("is each venue published on that page and listed, home first, as its name, secret and plot count and nothing else", () => {
    const doc = venueDoc();
    const pub = (secret: string, origin: string, listed: boolean) => ({ secret, origin, publishedAt: "2026-11-14T12:00:00.000Z", lastError: null, publishedImages: [], unpublishedImages: [], listed });
    const base = doc.venues[0]!;
    const s = (c: string) => `${c.repeat(42)}A`;
    doc.venues = [
      { ...base, id: "v-off", name: "Away", kind: "offsite", notes: "Secret door code 1234", publish: pub(s("a"), "https://page.example", true) },
      { ...base, id: "v-home", name: "  Main ", notes: "Load in at the side", publish: pub(s("b"), "https://page.example", true) },
      { ...base, id: "v-unlisted", name: "Chapel", publish: pub(s("c"), "https://page.example", false) },
      { ...base, id: "v-elsewhere", name: "Annex", publish: pub(s("d"), "https://other.example", true) },
      { ...base, id: "v-unpublished", name: "Hall" },
    ];
    assert.deepEqual(landingList(doc, "https://page.example"), {
      venues: [
        { name: "Main", secret: s("b"), plots: base.plotIds.length },
        { name: "Away", secret: s("a"), plots: base.plotIds.length },
      ],
    });
  });

  const landingOn = (page: Receiver) => (page.hub.landing === null ? null : (JSON.parse(page.hub.landing) as { venues: { name: string }[] }));
  const LANDING = "/_publish/v1/landing";
  const quietly = async <T,>(run: () => Promise<T>): Promise<T> => {
    let result!: T;
    await captureConsoleDuringAsync(["error", "warn", "log"], async () => {
      result = await run();
    });
    return result;
  };

  test("a burst of changes while the page is down is one send at a time and one more after it, not one each", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await quietly(() => h.publisher.setListed("v-1", true));
    await h.publisher.settle();
    // The page fails every list; the first send is held out until the whole burst is saved.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first = true;
    h.page.respond = async (req) => {
      if (req.path !== LANDING) return h.page.worker(req);
      if (first) {
        first = false;
        await held;
      }
      return { status: 500, body: "" };
    };
    const mark = h.page.requests.length;
    const sendsNow = () => h.page.requests.slice(mark).filter((r) => r.path === LANDING).length;
    await quietly(async () => {
      // Six renames: each a different list, all saved while the first send is out.
      for (let i = 0; i < 6; i++) await h.edit((d) => ({ ...d, venues: d.venues.map((v) => ({ ...v, name: `Main room ${i}` })) }));
      await waitFor(() => sendsNow() === 1, "the first send to go out");
      release();
      await h.publisher.settle();
    });
    assert.equal(sendsNow(), 2, `${sendsNow()} landing sends for one burst of changes`);
    h.page.respond = (req) => h.page.worker(req);
  });

  test("a send whose answer was lost goes again, even when the list is back to what the page was sent before it", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    assert.deepEqual(landingOn(h.page), { venues: [] });
    // The page stores the list, and its answer never arrives.
    h.page.respond = async (req) => {
      const a = await h.page.worker(req);
      return req.path === LANDING ? { status: 500, body: "" } : a;
    };
    await quietly(() => h.publisher.setListed("v-1", true));
    assert.deepEqual(landingOn(h.page)?.venues.map((v) => v.name), ["Main room"]);
    h.page.respond = (req) => h.page.worker(req);
    await quietly(() => h.publisher.setListed("v-1", false));
    assert.deepEqual(landingOn(h.page), { venues: [] }, "the page still lists a venue taken off it");
    assert.equal(h.publisher.landingNotice(), null);
  });

  test("a list that could not be made (the settings unreadable) is made and sent again after the wait the log names", async (t) => {
    let throwNext = false;
    const h = await harness(venueDoc(), {
      landingRetry: { firstMs: 20, maxMs: 20 },
      target: async () => {
        if (throwNext) {
          throwNext = false;
          throw new Error("settings.json could not be read (EIO)");
        }
        const o = parsePublishUrl(open!.page.origin);
        assert.ok(o.ok);
        return { ok: true, origin: o.origin, token: TOKEN };
      },
    });
    assert.ok((await h.publisher.publish("v-1")).ok);
    assert.ok((await h.publisher.setListed("v-1", true)).ok);
    const said = captureConsole(t, "warn");
    throwNext = true;
    await h.edit((d) => ({ ...d, venues: d.venues.map((v) => ({ ...v, name: "Chapel" })) }));
    await waitFor(() => said.some((w) => /The landing page could not be updated: settings\.json could not be read/.test(w)), "the failure to be said");
    assert.match(said.find((w) => /landing page/.test(w))!, /tried again after a minute/);
    await waitFor(() => landingOn(h.page)?.venues[0]?.name === "Chapel", "the retry the log promised", 2000);
    await h.publisher.settle();
  });

  test("a restore that pauses and gives way sends the list a change made while it held", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const resume = await h.publisher.pause();
    await h.edit((d) => ({ ...d, venues: d.venues.map((v) => ({ ...v, publish: { ...v.publish!, listed: true } })) }));
    await h.publisher.settle();
    assert.deepEqual(landingOn(h.page), { venues: [] }, "a paused publisher sent the list");
    resume();
    await h.publisher.settle();
    assert.deepEqual(landingOn(h.page)?.venues.map((v) => v.name), ["Main room"], "the resume did not send the list the restore held back");
  });

  // The retry wait is on a mocked clock, so "it has had time to retry" is a tick, not a real sleep
  // a stalled runner could cut short. The mock stays on while the old page answers: a retry would
  // be armed after that answer, so it cannot be enabled later (see the page-down retry test).
  test("an old page that will not take its empty list keeps it, said on the move's own notice, and nothing tries it again", async (t) => {
    const h = await harness(venueDoc(), { landingRetry: { firstMs: 20, maxMs: 20 } });
    assert.ok((await h.publisher.publish("v-1")).ok);
    assert.ok((await h.publisher.setListed("v-1", true)).ok);
    const a = parsePublishUrl(h.page.origin);
    const other = await startPage();
    const b = parsePublishUrl(other.origin);
    assert.ok(a.ok && b.ok);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => ({ ok: true, origin: b.origin, token: TOKEN });
    let oldLandingPuts = 0;
    h.page.respond = (req) => {
      if (req.path !== LANDING) return h.page.worker(req);
      oldLandingPuts++;
      return { status: 500, body: "" };
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await quietly(async () => {
        await h.publisher.pageSaved({ origin: a.origin, token: TOKEN }, b.origin);
        // The move's write, broadcast as the app's broadcaster does.
        h.hear("stageplots:updated");
        t.mock.timers.tick(30); // the change wait
        await h.publisher.settle();
        // Whatever a retry would do, it has had time to do it.
        t.mock.timers.tick(100);
        await h.publisher.settle();
      });
    } finally {
      t.mock.timers.reset();
    }
    assert.deepEqual(landingOn(other)?.venues.map((v) => v.name), ["Main room"]);
    assert.match(
      h.publisher.notice()?.message ?? "",
      new RegExp(`The landing page on ${host(h.page).replace(/\./g, "\\.")} could not be updated: .* Its landing page keeps listing what it listed until ${host(h.page).replace(/\./g, "\\.")} is set up here again, or its Worker is taken down\\.`),
      "the old page's failure is not on the move's notice",
    );
    assert.equal(h.publisher.landingNotice(), null, "the landing line names a page that is no longer set up");
    assert.equal(oldLandingPuts, 1, "the old page was tried again with nothing here able to reach it");
    assert.deepEqual(landingOn(h.page)?.venues.map((v) => v.name), ["Main room"]);
  });
});

describe("a send whose answer is lost", () => {
  // The page stores what it was sent and its answer never arrives. What this process remembers
  // as sent must not claim it, or a change back to what was sent before is never sent.
  const quietly = async <T,>(run: () => Promise<T>): Promise<T> => {
    let result!: T;
    await captureConsoleDuringAsync(["error", "warn", "log"], async () => {
      result = await run();
    });
    return result;
  };
  const labelled = (label: string) => (d: StagePlotsDoc) => ({ ...d, plots: d.plots.map((p) => ({ ...p, items: [item("i-0", { label })], version: p.version + 1 })) });

  test("a plot changed back to what it was before a lost answer is sent again", async () => {
    const h = await harness(venueDoc(1, 0));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    const shown = async () => (await visit(h.page, secret, "plot/p-0")).body;
    applyThenLose(h.page, { status: 500, body: "" }, (req) => req.method === "PUT" && SP.exec(req.path)?.[2] === "plot/p-0");
    await quietly(async () => {
      await h.edit(labelled("Monitor"));
      await h.publisher.settle();
    });
    assertTook(/Monitor/.test(await shown()), "the change");
    h.page.respond = (req) => h.page.worker(req);
    await h.edit(labelled("Wedge"));
    await h.publisher.settle();
    assert.match(await shown(), /Wedge/, "the page still shows the change whose answer was lost");
  });

  test("a lost answer says it is not known whether the page took it, on the card and in the log; a refusal says the page keeps what it had", async (t) => {
    const h = await harness(venueDoc(1, 0));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const lines = captureConsole(t, "log", "warn", "error");
    applyThenLose(h.page, { status: 500, body: "" }, (req) => req.method === "PUT" && SP.exec(req.path)?.[2] === "plot/p-0");
    await h.edit(labelled("Monitor"));
    await h.publisher.settle();
    const unsure = (await h.venue()).publish!.lastError?.message ?? "";
    assert.match(unsure, /Whether the page took it is not known\.$/);
    const said = lines.filter((l) => l.startsWith("[stageplots]") && l.includes("could not be republished"));
    assert.equal(said.length, 1, lines.join(" / "));
    assert.match(said[0]!, /Whether the page took it is not known\./);
    assert.ok(!said[0]!.includes("keeps what it had"), said[0]);

    lines.length = 0;
    h.page.respond = (req) => (req.method === "PUT" && SP.exec(req.path)?.[2] === "plot/p-0" ? { status: 429, body: "" } : h.page.worker(req));
    await h.edit(labelled("Wedge"));
    await h.publisher.settle();
    const refused = lines.filter((l) => l.startsWith("[stageplots]") && l.includes("could not be republished"));
    assert.equal(refused.length, 1, lines.join(" / "));
    assert.match(refused[0]!, /the page keeps what it had/);
    assert.ok(!refused[0]!.includes("not known"), refused[0]);
    assert.ok(!((await h.venue()).publish!.lastError?.message ?? "").includes("not known"));
  });

  test("a keep whose answer was lost is sent again when the venue goes back to the keys before it", async () => {
    const h = await harness(venueDoc(1, 0));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    applyThenLose(h.page, { status: 500, body: "" }, (req) => req.method === "PUT" && SP.exec(req.path)?.[1] === secret && SP.exec(req.path)?.[2] === undefined);
    const extra = { id: "p-1", venueId: "v-1", name: "Plot 1", backgroundId: null, bgFade: 0.4, items: [item("i-1")], version: 1 };
    await quietly(async () => {
      await h.edit((d) => ({ ...d, plots: [...d.plots, extra], venues: d.venues.map((v) => ({ ...v, plotIds: [...v.plotIds, "p-1"] })) }));
      await h.publisher.settle();
    });
    assertTook(h.page.hub.stagePlotKeys(secret).includes("plot/p-1"), "the new plot");
    h.page.respond = (req) => h.page.worker(req);
    await quietly(async () => {
      await h.edit((d) => ({ ...d, plots: d.plots.filter((p) => p.id !== "p-1"), venues: d.venues.map((v) => ({ ...v, plotIds: ["p-0"] })) }));
      await h.publisher.settle();
    });
    assert.deepEqual(h.page.hub.stagePlotKeys(secret).sort(), ["index", "plot/p-0"], "a deleted plot is still on the public page");
  });

  const putOf = (secret: string, key: (k: string) => boolean) => (req: Received) => req.method === "PUT" && SP.exec(req.path)?.[1] === secret && key(SP.exec(req.path)?.[2] ?? "");

  test("a new plot whose answer was lost, then taken off the venue, leaves the public page", async () => {
    const h = await harness(venueDoc(1, 0));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    applyThenLose(h.page, "drop", putOf(secret, (k) => k === "plot/p-1"));
    const extra = { id: "p-1", venueId: "v-1", name: "Plot 1", backgroundId: null, bgFade: 0.4, items: [item("i-1")], version: 1 };
    await quietly(async () => {
      await h.edit((d) => ({ ...d, plots: [...d.plots, extra], venues: d.venues.map((v) => ({ ...v, plotIds: [...v.plotIds, "p-1"] })) }));
      await h.publisher.settle();
    });
    assertTook(h.page.hub.stagePlotKeys(secret).includes("plot/p-1"), "the new plot");
    h.page.respond = (req) => h.page.worker(req);
    await quietly(async () => {
      await h.edit((d) => ({ ...d, plots: d.plots.filter((p) => p.id !== "p-1"), venues: d.venues.map((v) => ({ ...v, plotIds: ["p-0"] })) }));
      await h.publisher.settle();
    });
    assert.deepEqual(h.page.hub.stagePlotKeys(secret).sort(), ["index", "plot/p-0"], "a plot taken off the venue is still reachable under its link");
  });

  test("a new background whose answer was lost, then taken off its plot, leaves the public page", async () => {
    const base = venueDoc(1, 1);
    const h = await harness({ ...base, plots: base.plots.map((p) => ({ ...p, backgroundId: null })) });
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    applyThenLose(h.page, "drop", putOf(secret, (k) => k !== "index" && !k.startsWith("plot/")));
    const withBackground = (id: string | null) => (d: StagePlotsDoc) => ({ ...d, plots: d.plots.map((p) => ({ ...p, backgroundId: id, version: p.version + 1 })) });
    await quietly(async () => {
      await h.edit(withBackground("b-0"));
      await h.publisher.settle();
    });
    assertTook(h.page.hub.stagePlotKeys(secret).length === 3, "the background");
    h.page.respond = (req) => h.page.worker(req);
    await quietly(async () => {
      await h.edit(withBackground(null));
      await h.publisher.settle();
    });
    assert.deepEqual(h.page.hub.stagePlotKeys(secret).sort(), ["index", "plot/p-0"], "a background taken off its plot is still on the public page");
  });

  for (const [name, doc] of [
    ["", venueDoc(1, 0)],
    [", backgrounds and all", venueDoc(1, 1)],
  ] as const) {
    test(`an unpublish whose answer was lost says the link may be gone, and the next change puts the whole venue back${name}`, async () => {
      const h = await harness(doc);
      assert.ok((await h.publisher.publish("v-1")).ok);
      const secret = (await h.venue()).publish!.secret;
      const before = h.page.hub.stagePlotKeys(secret).sort();
      applyThenLose(h.page, "drop", (req) => req.method === "DELETE" && SP.exec(req.path)?.[1] === secret);
      const warned: string[] = [];
      const off = await quietly(async () => {
        const w = mock.method(console, "warn", (line: string) => void warned.push(line));
        try {
          return await h.publisher.unpublish("v-1");
        } finally {
          w.mock.restore();
        }
      });
      assert.equal(off.ok, false);
      assertTook(h.page.hub.stagePlotKeys(secret).length === 0, "the drop");
      assert.match((off as { error: string }).error, /may have removed it all the same/);
      // The operator's log says the outcome is not known, on the line that says it failed.
      assert.ok(warned.some((l) => /^\[stageplots\] "Main room" could not be unpublished: .*The page may have removed it all the same/.test(l)), JSON.stringify(warned));
      h.page.respond = (req) => h.page.worker(req);
      await quietly(async () => {
        await h.edit(labelled("Monitor"));
        await h.publisher.settle();
      });
      assert.deepEqual(h.page.hub.stagePlotKeys(secret).sort(), before, "the venue's link is missing part of the venue after an unpublish whose answer was lost");
    });
  }
});

describe("publishing a venue", () => {
  test("PUTs every background, then each plot, then the index, under a new secret, and saves the link", async () => {
    const h = await harness(venueDoc(2, 2));
    const r = await h.publisher.publish("v-1");
    assert.ok(r.ok, r.ok ? "" : r.error);
    const pub = (await h.venue()).publish!;
    assert.ok(isStagePlotsSecret(pub.secret), "the secret is not 32 bytes of base64url");
    assert.equal(pub.origin, h.page.origin);
    assert.equal(pub.lastError, null);
    assert.deepEqual(pub.publishedImages, [hash(1), hash(2)]);
    assert.deepEqual(pub.unpublishedImages, []);
    assert.deepEqual(await pending(), []);
    assert.deepEqual(h.page.hub.stagePlotKeys(pub.secret).sort(), [
      "image/0000000000000001",
      "image/0000000000000002",
      "index",
      "plot/p-0",
      "plot/p-1",
    ]);
    const order = spRequests(h.page).map((q) => (q.key === null ? `${q.method} keep` : q.key.split("/")[0]));
    // The index goes after every background and plot: it is what makes the link a page.
    assert.deepEqual(order, ["image", "image", "plot", "plot", "index", "PUT keep"]);

    const index = JSON.parse((await visit(h.page, pub.secret, "index")).body) as PublishedVenue;
    assert.deepEqual(index, {
      name: "Main room",
      notes: "Side door.",
      plots: [
        { id: "p-0", name: "Plot 0" },
        { id: "p-1", name: "Plot 1" },
      ],
      defaultPlotId: "p-0",
      shown: { plotId: "p-0", reason: "default" },
      plan: null,
      timeZone: "America/Chicago",
    } satisfies PublishedVenue);
    const plot = JSON.parse((await visit(h.page, pub.secret, "plot/p-1")).body) as PublishedPlot;
    assert.deepEqual(plot.background, { hash: hash(2), width: 2400, height: 1600 });
    // Two writes, each broadcast: the secret queued before its first request went out, then moved onto the venue.
    assert.equal(h.saved.length, 2, "the publish did not write the queue entry and then the venue");
    assert.equal(h.saved.at(-1)!.venues[0]!.publish?.secret, pub.secret);
    assert.deepEqual(h.saved.at(-1)!.pendingRemovals, []);
  });

  test("20 plots on 20 backgrounds: every request is under the cap and the Worker holds all 41 keys", async () => {
    // 500 items with eight inputs each is a heavy plot; 20 of them, each on its own background near 2 MB.
    const heavy = (i: number) => Array.from({ length: 500 }, (_, j) => item(`i-${i}-${j}`, { label: "Floor wedge", notes: "n".repeat(100), inputs: Array.from({ length: 8 }, (_, k) => `Input ${k} ${"x".repeat(30)}`) }));
    const h = await harness(venueDoc(20, 20, heavy));
    for (const k of h.images.keys()) h.images.set(k, webp(PUBLISH_MAX_BODY_BYTES - 10));
    const r = await h.publisher.publish("v-1");
    assert.ok(r.ok, r.ok ? "" : r.error);
    const pub = (await h.venue()).publish!;
    assert.equal(h.page.hub.stagePlotKeys(pub.secret).length, 41);
    assert.deepEqual(pub.unpublishedImages, []);
    for (const q of spRequests(h.page)) assert.ok(q.r.bytes.length <= PUBLISH_MAX_BODY_BYTES, `${q.method} ${q.key} is ${q.r.bytes.length} bytes`);
  });

  test("a background the page refuses is listed as not yet published, its plot is drawn without it, and Publish now sends it", async () => {
    const h = await harness(venueDoc(2, 2));
    let refuse = true;
    h.page.respond = (req) => (refuse && req.path.endsWith(`/image/${hash(2)}`) ? { status: 413, body: '{"error":"too large"}' } : h.page.worker(req));
    const r = await h.publisher.publish("v-1");
    assert.ok(r.ok, "one background refused is not a failed publish");
    let pub = (await h.venue()).publish!;
    assert.deepEqual(pub.unpublishedImages, [hash(2)]);
    assert.deepEqual(pub.publishedImages, [hash(1)]);
    assert.match(pub.lastError?.message ?? "", /1 background not yet published/);
    const plot = JSON.parse((await visit(h.page, pub.secret, "plot/p-1")).body) as PublishedPlot;
    assert.deepEqual(plot.background, { hash: null, width: 2400, height: 1600 }, "a plot named a background the page does not hold");

    refuse = false;
    const again = await h.publisher.publishNow("v-1");
    assert.ok(again.ok, again.ok ? "" : again.error);
    pub = (await h.venue()).publish!;
    assert.deepEqual(pub.unpublishedImages, []);
    assert.deepEqual(pub.publishedImages, [hash(1), hash(2)]);
    assert.equal(pub.lastError, null);
    assert.equal((JSON.parse((await visit(h.page, pub.secret, "plot/p-1")).body) as PublishedPlot).background?.hash, hash(2));
  });

  test("a plot over the size limit is refused by name and nothing is sent", async () => {
    // Legal in the editor: 500 items of 64 inputs of 40 three-byte characters is near 4 MB of JSON.
    const huge = () => Array.from({ length: 500 }, (_, j) => item(`i-${j}`, { inputs: Array.from({ length: 64 }, () => "あ".repeat(40)) }));
    const h = await harness(venueDoc(1, 1, huge));
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /^Plot "Plot 0" is too large to publish \(\d+\.\d MB; the limit is 2\.0 MB\)/);
    // Patch channels count toward the limit too, so the refusal names them as a way out.
    assert.match(r.ok ? "" : r.error, /patch channels\.$/);
    assert.equal(spRequests(h.page).length, 0, "a request was sent for a publish that could not complete");
    assert.equal((await h.venue()).publish, undefined);
  });

  test("a Worker from before StagePlots reads as deploy the Worker, and the venue stays unpublished", async () => {
    const h = await harness();
    // What an old Worker answers every path under /_publish/v1/stageplots/: its generic 404.
    h.page.respond = (req) => (SP.test(req.path) ? { status: 404, body: '{"error":"Not found"}' } : h.page.worker(req));
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    assert.equal(r.ok ? "" : r.error, `${host(h.page)} needs updating before it can show stage plots: deploy the Worker.`);
    assert.equal((await h.venue()).publish, undefined);
    // Nothing went up on a Worker that answers every StagePlots path 404: nothing to take back.
    assert.deepEqual(spRequests(h.page).map((q) => q.method), ["PUT"], "it went on, or tried to take back what an old Worker never stored");
  });

  test("a page that cannot be reached says so in a sentence, and the venue stays unpublished", async () => {
    const h = await harness();
    const where = host(h.page);
    await h.page.close();
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, new RegExp(`^${where.replace(/\./g, "\\.")} could not be reached: .+\\.$`));
    assert.equal((await h.venue()).publish, undefined);
  });

  test("with no page address or token, says where to set them and sends nothing", async () => {
    const h = await harness(venueDoc(), { target: async () => ({ ok: false, message: "Set up the Public link first." }) });
    const r = await h.publisher.publish("v-1");
    assert.deepEqual(r.ok ? null : r.error, "Set up the Public link first.");
    assert.equal(h.page.requests.length, 0);
  });

  test("a page that does not answer leaves the venue unpublished and says so", async () => {
    const h = await harness();
    h.page.respond = (req) => (SP.test(req.path) ? { status: 503, body: "" } : h.page.worker(req));
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /503/);
    assert.equal((await h.venue()).publish, undefined);
  });
});

describe("a page whose settings cannot be read", () => {
  // The saved address or token cannot be read (the store or the secrets file): neither "no page is
  // set up" nor a bad token. Every action meets it the same way, as a 503 that changed nothing,
  // and never as a rejection that reaches the route as a 500.
  const unreadable = (h: Harness) => {
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => {
      throw new Error("secrets store unreadable");
    };
  };
  const CAUSE = /^The page settings could not be read: secrets store unreadable/;

  test("Publish is refused with the cause, and sends nothing", async () => {
    const h = await harness(venueDoc(), { target: async () => { throw new Error("secrets store unreadable"); } });
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    assert.equal(r.ok ? 0 : r.status, 503);
    assert.match(r.ok ? "" : r.error, CAUSE);
    assert.equal(h.page.requests.length, 0);
    assert.equal((await h.venue()).publish, undefined);
  });

  test("Regenerate, Publish now and Unpublish are each refused, and the venue stays published", async (t) => {
    const h = await harness();
    const first = await h.publisher.publish("v-1");
    assert.ok(first.ok);
    const secret = (await h.venue()).publish?.secret;
    const mark = h.page.requests.length;
    unreadable(h);
    captureConsole(t, "warn");
    for (const [name, run] of [
      ["Regenerate", () => h.publisher.regenerate("v-1")],
      ["Publish now", () => h.publisher.publishNow("v-1")],
      ["Unpublish", () => h.publisher.unpublish("v-1")],
    ] as const) {
      const r = await run();
      assert.equal(r.ok, false, name);
      assert.equal(r.ok ? 0 : r.status, 503, name);
      assert.match(r.ok ? "" : r.error, /The page settings could not be read: secrets store unreadable/, name);
    }
    assert.equal(h.page.requests.length, mark, "nothing was sent");
    assert.equal((await h.venue()).publish?.secret, secret);
  });

  test("a delete is refused with the cause, so the link is not queued as if no page were set up", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    unreadable(h);
    const r = await h.publisher.retireForDelete("v-1");
    assert.equal(r.ok, false);
    assert.equal(r.ok ? 0 : r.status, 503);
    assert.match(r.ok ? "" : r.error, CAUSE);
    assert.ok((await h.venue()).publish, "still published");
    assert.deepEqual((await stageplotsStore.get()).pendingRemovals, []);
  });

  const PATH = "/home/pi/.stage-utility/plots/a.png";
  const pathError = () => new Error(`EACCES: permission denied, open '${PATH}'`);

  test("a settings read that names a file on the server leaves no path in a delete's reply or the landing notice", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => {
      throw pathError();
    };
    captureConsole(t, "error", "warn");
    const r = await h.publisher.retireForDelete("v-1");
    assert.equal(r.ok, false);
    assert.ok(!JSON.stringify(r).includes("/home/pi"), `a path left in the delete reply: ${JSON.stringify(r)}`);
    h.hear("stageplots:updated");
    await h.publisher.settle();
    const landing = h.publisher.landingNotice()?.message ?? "";
    assert.match(landing, /^The landing page could not be updated: /);
    assert.ok(!landing.includes("/home/pi"), `a path left in the landing notice: ${landing}`);
  });

  test("Remove now, with the queue unsaveable, answers no path", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const parsed = parsePublishUrl(h.page.origin);
    assert.ok(parsed.ok);
    await stageplotsStore.update((d) => ({
      ...d,
      pendingRemovals: [{ secret: "A".repeat(43), origin: parsed.ok ? parsed.origin : "", since: "2026-01-01T00:00:00.000Z", reason: "unpublished" }] as never,
    }));
    (h.publisher as unknown as { deps: { store: unknown } }).deps.store = {
      get: () => stageplotsStore.get(),
      update: async () => {
        throw new Error(`ENOSPC: no space left on device, open '${PATH}.1.tmp'`);
      },
    };
    captureConsole(t, "error", "warn");
    const r = await h.publisher.removePending();
    assert.ok("error" in r);
    assert.ok(!JSON.stringify(r).includes("/home/pi"), `a path left in the reply: ${JSON.stringify(r)}`);
  });

  test("Remove now answers the cause, and keeps the queue", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const parsed = parsePublishUrl(h.page.origin);
    assert.ok(parsed.ok);
    await stageplotsStore.update((d) => ({
      ...d,
      pendingRemovals: [{ secret: "A".repeat(43), origin: parsed.ok ? parsed.origin : "", since: "2026-01-01T00:00:00.000Z", reason: "unpublished" }] as never,
    }));
    unreadable(h);
    captureConsole(t, "error");
    const r = await h.publisher.removePending();
    assert.ok("error" in r);
    assert.equal("error" in r ? r.status : 0, 503);
    assert.match("error" in r ? r.error : "", /secrets store unreadable/);
    assert.equal((await stageplotsStore.get()).pendingRemovals.length, 1);
  });
});

describe("regenerating the link", () => {
  test("publishes the new secret fully before deleting anything under the old", async () => {
    const h = await harness(venueDoc(2, 2));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    const before = h.page.requests.length;
    const r = await h.publisher.regenerate("v-1");
    assert.ok(r.ok, r.ok ? "" : r.error);
    const pub = (await h.venue()).publish!;
    assert.notEqual(pub.secret, old);
    assert.deepEqual(await pending(), []);
    const after = spRequests({ ...h.page, requests: h.page.requests.slice(before) } as Receiver);
    const firstOld = after.findIndex((q) => q.secret === old);
    const lastNew = after.map((q) => q.secret === pub.secret).lastIndexOf(true);
    assert.ok(firstOld > lastNew, "something under the old secret was touched before the new one was fully up");
    assert.deepEqual(
      after.filter((q) => q.secret === old).map((q) => `${q.method} ${q.key ?? ""}`),
      ["DELETE "],
    );
    assert.equal(h.page.hub.stagePlotKeys(old).length, 0, "the old link still has something behind it");
    assert.equal(h.page.hub.stagePlotKeys(pub.secret).length, 5);
    assert.equal((await visit(h.page, old, "index")).status, 404);
  });

  test("a failure under the new secret keeps the old one live, records the error, and leaves nothing under the new", async () => {
    const h = await harness(venueDoc(2, 2));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    // Every background under the new secret is refused: "fully" includes them.
    h.page.respond = (req) => {
      const m = SP.exec(req.path);
      return m && m[1] !== old && req.method === "PUT" && m[2]?.startsWith("image/") ? { status: 500, body: "" } : h.page.worker(req);
    };
    const r = await h.publisher.regenerate("v-1");
    assert.equal(r.ok, false);
    const pub = (await h.venue()).publish!;
    assert.equal(pub.secret, old, "the venue lost the link that still works");
    assert.match(pub.lastError?.message ?? "", /The link was not changed/);
    assert.equal(spRequests(h.page).some((q) => q.secret === old && q.method === "DELETE"), false);
    assert.equal((await visit(h.page, old, "index")).status, 200);
    const fresh = spRequests(h.page).map((q) => q.secret).filter((s) => s !== old);
    for (const s of new Set(fresh)) assert.equal(h.page.hub.stagePlotKeys(s).length, 0, "the half-published new secret was left on the page");
  });

  test("when the old link cannot be removed it is kept and removed by Publish now", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    let fail = true;
    h.page.respond = (req) => (fail && req.method === "DELETE" && req.path === `/_publish/v1/stageplots/${old}` ? { status: 500, body: "" } : h.page.worker(req));
    const r = await h.publisher.regenerate("v-1");
    assert.ok(r.ok, "the new link is up, so the regenerate went through");
    assert.deepEqual((await pending()).map((e) => [e.secret === old, e.reason]), [[true, "regenerated"]]);
    assert.equal((await visit(h.page, old, "index")).status, 200);
    // An ordinary change tries again, and failing again writes nothing.
    const saves = h.saved.length;
    await h.edit((d) => ({ ...d, plots: d.plots.map((p) => ({ ...p, name: `${p.name}!`, version: p.version + 1 })) }));
    await h.publisher.settle();
    assert.equal((await pending()).length, 1, "the old link left the queue while it is still live");
    assert.equal(h.saved.length, saves + 1, "a failed removal wrote to the store");
    fail = false;
    assert.ok((await h.publisher.publishNow("v-1")).ok);
    assert.deepEqual(await pending(), []);
    assert.equal((await visit(h.page, old, "index")).status, 404);
  });
});

describe("unpublishing", () => {
  test("deletes every key under the secret and clears it", async () => {
    const h = await harness(venueDoc(2, 2));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    const r = await h.publisher.unpublish("v-1");
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal((await h.venue()).publish, undefined);
    assert.equal(h.page.hub.stagePlotKeys(secret).length, 0);
    assert.equal((await visit(h.page, secret, "index")).status, 404);
  });

  test("a delete the page refuses keeps the venue published and says the link still works", async () => {
    // A 429 is an answer that it did not; a 5xx or no answer may have dropped it.
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    h.page.respond = (req) => (req.method === "DELETE" ? { status: 429, body: "" } : h.page.worker(req));
    const r = await h.publisher.unpublish("v-1");
    assert.equal(r.ok, false);
    const pub = (await h.venue()).publish!;
    assert.equal(pub.secret, secret);
    assert.match(pub.lastError?.message ?? "", /the link still works/);
    assert.equal((await visit(h.page, secret, "index")).status, 200);
  });
});

describe("republishing on a change", () => {
  const plotPuts = (h: Harness, from: number) =>
    spRequests({ ...h.page, requests: h.page.requests.slice(from) } as Receiver).filter((q) => q.method === "PUT" && q.key === "plot/p-0");

  // The wait is on a mocked clock, and the send is held by hand: a real 30 ms wait once fired
  // between the two saves on a loaded runner and published each, failing a correct debounce.
  test("two quick changes give one republish, and a change during a republish is not lost", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const mark = h.page.requests.length;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name: "First", version: p.version + 1 } : p)) }));
      await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name: "Second", version: p.version + 1 } : p)) }));
      t.mock.timers.tick(30);
    } finally {
      t.mock.timers.reset();
    }
    await h.publisher.settle();
    assert.equal(plotPuts(h, mark).length, 1, "two changes inside the wait were published twice");
    const secret = (await h.venue()).publish!.secret;
    assert.equal((JSON.parse((await visit(h.page, secret, "plot/p-0")).body) as PublishedPlot).name, "Second");

    // A third change, and a fourth saved while the third's plot is held on its way.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let arrived!: () => void;
    const onItsWay = new Promise<void>((r) => (arrived = r));
    h.page.respond = async (req) => {
      if (req.method === "PUT" && SP.exec(req.path)?.[2] === "plot/p-0") {
        arrived();
        await held;
      }
      return h.page.worker(req);
    };
    await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name: "Third", version: p.version + 1 } : p)) }));
    await onItsWay;
    await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name: "Fourth", version: p.version + 1 } : p)) }));
    release();
    await h.publisher.settle();
    assert.equal((JSON.parse((await visit(h.page, secret, "plot/p-0")).body) as PublishedPlot).name, "Fourth", "the change made during a republish was lost");
  });

  test("a change that alters nothing published sends nothing and writes nothing", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const requests = h.page.requests.length;
    const saves = h.saved.length;
    for (let i = 0; i < 3; i++) h.hear("stageplots:updated");
    h.hear("stage:state-changed");
    await h.publisher.settle();
    assert.equal(h.page.requests.length, requests, "a republish was sent for a document that had not changed");
    assert.equal(h.saved.length, saves, "the venue was written for a republish that sent nothing");
  });

  test("the followed plan moving to one with an override republishes the index", async () => {
    const doc = venueDoc(2, 2);
    doc.overrides = [{ planId: "9001", venueId: "v-1", plotId: "p-1", planDate: "2026-11-15T15:00:00.000Z" }];
    const h = await harness(doc);
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    h.plan.planId = "9001";
    h.plan.planDates = "November 15, 2026";
    h.hear("stage:state-changed");
    await h.publisher.settle();
    const secret = (await h.venue()).publish!.secret;
    const index = JSON.parse((await visit(h.page, secret, "index")).body) as PublishedVenue;
    assert.deepEqual(index.shown, { plotId: "p-1", reason: "plan" });
    assert.deepEqual(index.plan, { date: "2026-11-15T15:00:00.000Z", dates: "November 15, 2026" });
  });

  // A wait that is replaced or cancelled must still let settle() return: a settle that never
  // returns hangs whatever awaits it (the route suite once never finished on this). Raced
  // against a deadline, so a regression is a failure here, not a hang.
  const settles = async (p: InstanceType<typeof StagePlotsPublisher>, what: string) => {
    let timer!: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`settle() never returned after ${what}`)), 2000)));
    try {
      await Promise.race([p.settle(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  };

  for (const [what, then] of [
    ["a second change replaced the wait", (p: InstanceType<typeof StagePlotsPublisher>) => p.changed()],
    ["a pause cancelled the wait", (p: InstanceType<typeof StagePlotsPublisher>) => void p.pause()],
    ["a stop cancelled the wait", (p: InstanceType<typeof StagePlotsPublisher>) => void p.stop()],
  ] as const) {
    test(`settle() returns when ${what} it was waiting on`, async () => {
      const h = await harness();
      assert.ok((await h.publisher.publish("v-1")).ok);
      await h.publisher.settle();
      h.publisher.changed();
      const waiting = settles(h.publisher, what);
      then(h.publisher);
      await waiting;
    });
  }

  test("a plot deleted from the venue, and the background only it drew, leave the page", async () => {
    const h = await harness(venueDoc(2, 2));
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    await h.edit((d) => ({
      ...d,
      plots: d.plots.filter((p) => p.id !== "p-1"),
      venues: d.venues.map((v) => ({ ...v, plotIds: ["p-0"] })),
    }));
    await h.publisher.settle();
    const pub = (await h.venue()).publish!;
    assert.deepEqual(h.page.hub.stagePlotKeys(pub.secret).sort(), ["image/0000000000000001", "index", "plot/p-0"]);
    assert.deepEqual(pub.publishedImages, [hash(1)]);
  });
});

describe("a republish the page did not take", () => {
  const rename = (h: Harness, name: string) => h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name, version: p.version + 1 } : p)) }));
  const plotName = async (h: Harness) => (JSON.parse((await visit(h.page, (await h.venue()).publish!.secret, "plot/p-0")).body) as PublishedPlot).name;
  /** The page answers every StagePlots request 503 while `down` is true. */
  const flaky = (h: Harness) => {
    const state = { down: false };
    h.page.respond = (req) => (state.down && SP.test(req.path) ? { status: 503, body: "" } : h.page.worker(req));
    return state;
  };
  const quietly = async <T,>(run: () => Promise<T>): Promise<T> => {
    let result!: T;
    await captureConsoleDuringAsync(["warn", "log"], async () => {
      result = await run();
    });
    return result;
  };

  test("is sent again on the next change, though nothing of this venue changed since", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const page = flaky(h);
    page.down = true;
    await quietly(async () => {
      await rename(h, "Renamed");
      await h.publisher.settle();
    });
    assert.ok((await h.venue()).publish!.lastError, "the failure is not on the card");
    page.down = false;
    // The next change, to nothing this venue shows: a patch save no point links.
    await quietly(async () => {
      h.hear("patch:updated");
      await h.publisher.settle();
    });
    assert.equal(await plotName(h), "Renamed", "the change the page did not take was never sent again");
    assert.equal((await h.venue()).publish!.lastError, null, "the card still shows the failure");
  });

  // The retry wait is on a mocked clock: a real 250 ms sleep inside a 400 ms wait failed a correct
  // publisher whenever a loaded runner stalled the test for over ~150 ms. Only setTimeout is mocked
  // and it stays mocked while the page is being tried: the retry is armed when a try fails, and
  // that is after the HTTP answer, so it cannot be reset first. The page is a local server, so its
  // I/O is untouched by a mocked setTimeout. Nothing here sleeps: each step waits for the work it
  // started (setImmediate polling for a request, settle() for a finished round).
  test("while the page stays down it is tried once per wait, never in a loop through its own last error, and goes once the page is back", { timeout: 20_000 }, async (t) => {
    const h = await harness(venueDoc(), { echo: true, republishRetry: { firstMs: 400, maxMs: 400 } });
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const page = flaky(h);
    page.down = true;
    const mark = h.page.requests.length;
    const tries = () => spRequests({ ...h.page, requests: h.page.requests.slice(mark) } as Receiver).filter((q) => q.method === "PUT" && q.key === "plot/p-0").length;
    const until = async (check: () => boolean, what: string) => {
      const deadline = performance.now() + 5000;
      while (!check()) {
        if (performance.now() > deadline) throw new Error(`still waiting after 5000 ms for ${what}`);
        await new Promise((r) => setImmediate(r));
      }
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await quietly(async () => {
        await rename(h, "Renamed");
        t.mock.timers.tick(30); // the change wait
        await until(() => tries() === 1, "the first try");
        await h.publisher.settle(); // the round is over and the retry is armed, 400 ms out
        const saves = h.saved.length;
        // Inside the wait: its own last error, broadcast back to it, sets off nothing.
        t.mock.timers.tick(399);
        await h.publisher.settle();
        assert.equal(tries(), 1, "the page was tried again before the wait, through the publisher's own write");
        assert.ok(h.saved.length <= saves + 1, "the publisher kept writing while the page was down");
        // After the wait: tried again, once.
        t.mock.timers.tick(1);
        await until(() => tries() === 2, "the try after the wait");
        await h.publisher.settle();
        assert.equal(tries(), 2, "the page was tried more than once after the wait");
        page.down = false;
        t.mock.timers.tick(400);
        await until(() => tries() === 3, "the try once the page is back");
        await h.publisher.settle();
      });
      assert.equal(await plotName(h), "Renamed");
      assert.equal((await h.venue()).publish!.lastError, null);
      // Gone: nothing more is tried, however long the clock runs on.
      const after = h.page.requests.length;
      t.mock.timers.tick(10_000);
      await h.publisher.settle();
      assert.equal(h.page.requests.length, after, "the page was tried again after it took the send");
    } finally {
      t.mock.timers.reset();
    }
  });

  test("a Public link saved for the same page (its token fixed) sends what the page did not take", async () => {
    let token = "w".repeat(40);
    const h = await harness();
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => ({ ok: true, origin: o.origin, token });
    token = "x".repeat(40);
    await quietly(async () => {
      await rename(h, "Renamed");
      await h.publisher.settle();
    });
    assert.match((await h.venue()).publish!.lastError?.message ?? "", /./, "a wrong token did not fail the send");
    const wrong = token;
    token = TOKEN;
    await quietly(async () => {
      await h.publisher.pageSaved({ origin: o.origin, token: wrong }, o.origin);
      await h.publisher.settle();
    });
    assert.equal(await plotName(h), "Renamed", "the token fixed sent nothing");
    assert.equal((await h.venue()).publish!.lastError, null);
  });

  test("a Public link set up again after it was cleared (no page before the save) sends what waited", async () => {
    const h = await harness();
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const deps = (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps;
    deps.target = async () => ({ ok: false, message: "Set up the public link first." });
    await quietly(async () => {
      await rename(h, "Renamed");
      await h.publisher.settle();
    });
    assert.equal((await h.venue()).publish!.lastError?.message, "Set up the public link first.");
    deps.target = async () => ({ ok: true, origin: o.origin, token: TOKEN });
    await quietly(async () => {
      await h.publisher.pageSaved(null, o.origin);
      await h.publisher.settle();
    });
    assert.equal(await plotName(h), "Renamed");
    assert.equal((await h.venue()).publish!.lastError, null);
  });

  test("a restart sends every published venue again, a change saved in the wait before it included", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    // Saved, and the server stops inside the wait, before the change is sent.
    await rename(h, "Renamed");
    await h.restart();
    await quietly(() => h.publisher.settle());
    assert.equal(await plotName(h), "Renamed", "the change saved before the restart never reached the page");
  });

  test("a restart sends a venue the page did not take before it", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const page = flaky(h);
    page.down = true;
    await quietly(async () => {
      await rename(h, "Renamed");
      await h.publisher.settle();
    });
    page.down = false;
    await h.restart();
    await quietly(() => h.publisher.settle());
    assert.equal(await plotName(h), "Renamed");
    assert.equal((await h.venue()).publish!.lastError, null);
  });
});

describe("a republish around a missing page, a restore and a start", () => {
  const rename = (h: Harness, name: string) => h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name, version: p.version + 1 } : p)) }));
  const quietly = async <T,>(run: () => Promise<T>): Promise<T> => {
    let result!: T;
    await captureConsoleDuringAsync(["warn", "log"], async () => {
      result = await run();
    });
    return result;
  };
  const targetOf = (h: Harness) => (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps;

  test("a change made with no page set up, then undone, leaves no stale error once the page is set up again", async () => {
    const h = await harness();
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    targetOf(h).target = async () => ({ ok: false, message: "Set up the public link first." });
    await quietly(async () => {
      await rename(h, "Renamed");
      await h.publisher.settle();
      await rename(h, "Plot 0");
      await h.publisher.settle();
    });
    assert.ok((await h.venue()).publish!.lastError, "no error was left to clear, so this tests nothing");
    targetOf(h).target = async () => ({ ok: true, origin: o.origin, token: TOKEN });
    await quietly(async () => {
      await h.publisher.pageSaved(null, o.origin);
      await h.publisher.settle();
    });
    assert.equal((await h.venue()).publish!.lastError, null, "stale error stays after the page is set up again");
  });

  test("a restore that gives way sends what the page did not take while it held", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    let down = true;
    h.page.respond = (req) => (down && SP.test(req.path) ? { status: 503, body: "" } : h.page.worker(req));
    await quietly(async () => {
      await rename(h, "Renamed");
      await h.publisher.settle();
    });
    const resume = await h.publisher.pause();
    down = false;
    await quietly(async () => {
      resume();
      await h.publisher.settle();
    });
    const secret = (await h.venue()).publish!.secret;
    assert.equal((JSON.parse((await visit(h.page, secret, "plot/p-0")).body) as PublishedPlot).name, "Renamed", "the change waited for the next change or the retry a minute on");
  });

  test("a venue no longer published leaves the failing count, so the next failure waits the first wait again", async (t) => {
    const doc = venueDoc(1, 0);
    doc.venues.push({ id: "v-2", name: "Chapel", slug: null, oldSlugs: [], kind: "home", notes: "", plotIds: ["p-9"], defaultPlotId: "p-9" });
    doc.plots.push({ id: "p-9", venueId: "v-2", name: "Chapel plot", backgroundId: null, bgFade: 0, items: [], version: 1 });
    const h = await harness(doc, { republishRetry: { firstMs: 1000, maxMs: 8000 } });
    assert.ok((await h.publisher.publish("v-1")).ok);
    assert.ok((await h.publisher.publish("v-2")).ok);
    await h.publisher.settle();
    h.page.respond = (req) => (SP.test(req.path) && req.method === "PUT" ? { status: 503, body: "" } : h.page.worker(req));
    const lines = captureConsole(t, "log", "warn");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await rename(h, "Renamed");
      t.mock.timers.tick(30); // the change wait
      await h.publisher.settle();
      // A restore takes v-1's link away, queuing it for removal as a restore over it does, and the retry comes due.
      const gone = (await h.venue()).publish!;
      await stageplotsStore.update((d) => ({
        ...d,
        venues: d.venues.map((v) => (v.id === "v-1" ? { ...v, publish: undefined } : v)),
        pendingRemovals: [...d.pendingRemovals, { secret: gone.secret, origin: gone.origin, since: "2026-11-13T10:00:00.000Z", reason: "restored over" }],
      }));
      t.mock.timers.tick(1000); // the retry comes due
      await h.publisher.settle();
      await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-9" ? { ...p, name: "Chapel renamed", version: p.version + 1 } : p)) }));
      t.mock.timers.tick(30);
      await h.publisher.settle();
    } finally {
      t.mock.timers.reset();
    }
    const retries = lines.filter((l) => l.includes("the page did not take"));
    assert.deepEqual(
      retries.map((l) => l.replace(/^.*\] /, "")),
      ["1 published venue the page did not take is sent again in 1 s, and on every change before that", "1 published venue the page did not take is sent again in 1 s, and on every change before that"],
    );
  });

  test("a start with no page set up says nothing and leaves no error on a venue that did not change", async (t) => {
    const doc = venueDoc(1, 0);
    const o = { origin: "https://page.example" };
    doc.venues[0]!.publish = { secret: `${"Q".repeat(42)}E`, origin: o.origin, publishedAt: "2026-11-13T10:00:00.000Z", lastError: null, publishedImages: [], unpublishedImages: [], listed: false };
    const lines = captureConsole(t, "log", "warn", "error");
    let h: Harness;
    h = await harness(doc, { target: async () => ({ ok: false, message: "Set up the public link first." }) });
    await h.publisher.settle();
    await new Promise((r) => setTimeout(r, 50));
    await h.publisher.settle();
    assert.ok(h.targetCalls() > 0, "the start never looked for a page, so this tests nothing");
    assert.deepEqual(lines.filter((l) => l.includes("could not be republished")), []);
    assert.equal((await h.venue()).publish!.lastError, null);
    await stageplotsStore.update((d) => ({ ...d, venues: d.venues.map((v) => ({ ...v, publish: undefined })) }));
  });
});

describe("when the link was made (linkAt)", () => {
  test("is set by a publish and a regenerate, kept by every republish, and read as publishedAt from a state saved before it", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    const first = (await h.venue()).publish!;
    assert.equal(first.linkAt, first.publishedAt);
    await new Promise((r) => setTimeout(r, 5));
    await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name: "Renamed", version: p.version + 1 } : p)) }));
    await h.publisher.settle();
    const republished = (await h.venue()).publish!;
    assert.notEqual(republished.publishedAt, first.publishedAt, "nothing was republished, so this tests nothing");
    assert.equal(republished.linkAt, first.linkAt, "a republish moved linkAt, so every open Publish card reads the link again");
    await new Promise((r) => setTimeout(r, 5));
    assert.ok((await h.publisher.regenerate("v-1")).ok);
    assert.notEqual((await h.venue()).publish!.linkAt, first.linkAt, "a regenerate kept the old link's time");
    const { linkAt: _linkAt, ...older } = (await h.venue()).publish!;
    const doc = await stageplotsStore.get();
    const read = checkStagePlotsDoc({ ...doc, venues: doc.venues.map((v) => ({ ...v, publish: older })) });
    assert.equal(read.venues[0]!.publish!.linkAt, older.publishedAt);
  });
});

describe("what goes wrong in the background", () => {
  test("a republish that throws (settings unreadable) is logged on [stageplots] and never escapes as an unhandled rejection", async () => {
    let throwNow = false;
    const lines: string[] = [];
    const spy = mock.method(console, "error", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => void rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      let h!: Harness;
      h = await harness(venueDoc(), {
        target: async () => {
          if (throwNow) throw new Error("secrets.bin could not be read");
          const parsed = parsePublishUrl(h.page.origin);
          return parsed.ok ? { ok: true, origin: parsed.origin, token: TOKEN } : { ok: false, message: "no" };
        },
      });
      assert.ok((await h.publisher.publish("v-1")).ok);
      await h.publisher.settle();
      throwNow = true;
      await h.edit((d) => ({ ...d, plots: d.plots.map((p) => ({ ...p, name: `${p.name}!`, version: p.version + 1 })) }));
      await h.publisher.settle();
      await new Promise((r) => setImmediate(r));
    } finally {
      spy.mock.restore();
      process.off("unhandledRejection", onRejection);
    }
    assert.deepEqual(rejections, [], "a background republish rejected with nobody to hear it");
    assert.ok(lines.some((l) => l.includes("[stageplots]") && l.includes("secrets.bin could not be read")), `nothing said it on [stageplots]: ${lines.join(" / ")}`);
  });

  test("a failure sentence too long for the store is cut to fit, so the publish it describes is still saved", async () => {
    const h = await harness(venueDoc(2, 2));
    const long = "x".repeat(1000);
    const orig = h.images.get.bind(h.images);
    (h.images as unknown as { get: (k: string) => Uint8Array | undefined }).get = (k: string) => {
      if (k === hash(2)) throw new Error(long);
      return orig(k);
    };
    const r = await h.publisher.publish("v-1");
    assert.ok(r.ok, r.ok ? "" : r.error);
    const pub = (await h.venue()).publish!;
    assert.deepEqual(pub.unpublishedImages, [hash(2)]);
    assert.ok(pub.lastError && pub.lastError.message.length <= 600, `stored ${pub.lastError?.message.length} characters`);
  });
});

describe("taking back what went up", () => {
  /** Answers 500 to the index under any secret but `keep`, after the backgrounds and plots went in. */
  const failIndex = (h: Harness, keep: string | null = null) =>
    (h.page.respond = (req) => {
      const m = SP.exec(req.path);
      return m && m[1] !== keep && m[2] === "index" && req.method === "PUT" ? { status: 500, body: "" } : h.page.worker(req);
    });

  test("a 404 after the page took the backgrounds is no Worker from before StagePlots: what went up is taken back", async () => {
    const h = await harness(venueDoc(2, 2));
    h.page.respond = (req) => {
      const m = SP.exec(req.path);
      return m && req.method === "PUT" && m[2]?.startsWith("plot/") ? { status: 404, body: "" } : h.page.worker(req);
    };
    assert.equal((await h.publisher.publish("v-1")).ok, false);
    assert.ok(spRequests(h.page).some((q) => q.method === "PUT" && q.key?.startsWith("image/")), "no background went up, so this tests nothing");
    assert.equal(h.page.hub.stageplots.size, 0, "the backgrounds the page took are left on it under a secret nothing knows");
    assert.deepEqual(await pending(), []);
  });

  test("a publish that fails at the index takes back the backgrounds and plots it had put up", async () => {
    const h = await harness(venueDoc(2, 2));
    failIndex(h);
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    const secrets = new Set(spRequests(h.page).map((q) => q.secret));
    assert.equal(secrets.size, 1);
    for (const s of secrets) assert.deepEqual(h.page.hub.stagePlotKeys(s), [], "what went up before the failure was left on the page");
  });

  test("a regenerate that fails at the index takes back what it put up under the new secret, and keeps the old", async () => {
    const h = await harness(venueDoc(2, 2));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    failIndex(h, old);
    assert.equal((await h.publisher.regenerate("v-1")).ok, false);
    for (const s of new Set(spRequests(h.page).map((q) => q.secret))) {
      if (s !== old) assert.deepEqual(h.page.hub.stagePlotKeys(s), [], "what went up under the new secret was left on the page");
    }
    assert.equal((await visit(h.page, old, "index")).status, 200);
  });
});

describe("a venue deleted while it is being sent", () => {
  // The delete route unpublishes on the venue's chain first, so a venue can only vanish under a
  // send that began after that: a publish, a regenerate or a move. Its new secret is still
  // queued, so the standing check after each test cannot see a take-back that never happened;
  // each asserts the page holds nothing under the new secret, and the queue no trace of it.
  /** On the index PUT under any secret but `keep`, delete the venue first, as the route's write would. */
  const deleteOnIndex = (page: Receiver, keep: string | null = null, queueOld?: { origin: string }) =>
    (page.respond = async (req) => {
      const m = SP.exec(req.path);
      if (m && m[1] !== keep && m[2] === "index" && req.method === "PUT") {
        await stageplotsStore.update((d) => ({
          ...d,
          venues: [],
          plots: [],
          overrides: [],
          // The old link of a published venue goes to the queue with it, as retireForDelete does.
          pendingRemovals: keep && queueOld ? [...d.pendingRemovals, { secret: keep, origin: queueOld.origin, since: "2026-11-13T10:00:00.000Z", reason: "venue deleted" as const }] : d.pendingRemovals,
        }));
      }
      return page.worker(req);
    });
  const newSecrets = (page: Receiver, old: string | null) => [...new Set(spRequests(page).map((q) => q.secret))].filter((s) => s !== old);
  const assertTakenBack = async (page: Receiver, old: string | null) => {
    const fresh = newSecrets(page, old);
    assert.equal(fresh.length, 1);
    assert.deepEqual(page.hub.stagePlotKeys(fresh[0]!), [], "what went up under the new secret was left on the page");
    assert.equal((await pending()).some((e) => e.secret === fresh[0]), false, "the new secret is still queued");
  };

  test("a publish takes back what it put up", async () => {
    const h = await harness();
    deleteOnIndex(h.page);
    const r = await h.publisher.publish("v-1");
    assert.deepEqual(r, { ok: false, status: 404, error: "no such venue" });
    await assertTakenBack(h.page, null);
  });

  test("a regenerate takes back what it put up under the new secret", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    deleteOnIndex(h.page, old, { origin: o.origin });
    const r = await h.publisher.regenerate("v-1");
    assert.deepEqual(r, { ok: false, status: 404, error: "no such venue" });
    await assertTakenBack(h.page, old);
  });

  test("a move to a new page takes back what it put up there", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    const oldOrigin = parsePublishUrl(h.page.origin);
    const other = await startPage();
    const parsed = parsePublishUrl(other.origin);
    assert.ok(parsed.ok && oldOrigin.ok);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => ({ ok: true, origin: parsed.origin, token: TOKEN });
    deleteOnIndex(other, old, { origin: oldOrigin.origin });
    const r = await h.publisher.publishNow("v-1");
    assert.deepEqual(r, { ok: false, status: 404, error: "no such venue" });
    await assertTakenBack(other, null);
  });
});

describe("a restore landing behind a run in flight", () => {
  test("an action queued behind it answers 503, and sends nothing", async () => {
    const h = await harness();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    h.page.respond = async (req) => {
      if (SP.exec(req.path)?.[2] === "index" && req.method === "PUT") await held;
      return h.page.worker(req);
    };
    const first = h.publisher.publish("v-1");
    await waitFor(() => spRequests(h.page).some((q) => q.key === "index"), "the publish to reach its index");
    const queued = h.publisher.publishNow("v-1");
    const pausing = h.publisher.pause();
    release();
    assert.ok((await first).ok);
    const sent = h.page.requests.length;
    const r = await queued;
    const resume = await pausing;
    resume();
    assert.deepEqual(r.ok ? null : [r.status, /restore is under way/.test(r.error)], [503, true]);
    assert.equal(h.page.requests.length, sent, "the queued action ran with the restore landing");
  });
});

describe("the write that lands a send failing", () => {
  // The page took everything; the write that puts the new link on the venue then fails. Without a
  // take-back the new secret stays live under a "publishing" entry the card hides until a restart.
  /** The publisher's store, with the next write that moves a publishing secret onto a venue failing. */
  function failLanding(h: Harness, message = "disk full") {
    (h.publisher as unknown as { deps: { store: unknown } }).deps.store = {
      get: () => stageplotsStore.get(),
      update: (fn: (d: StagePlotsDoc) => StagePlotsDoc) =>
        stageplotsStore.update((d) => {
          const next = fn(d);
          const inFlight = new Set(d.pendingRemovals.filter((e) => e.reason === "publishing").map((e) => e.secret));
          if (next.venues.some((v) => v.publish && inFlight.has(v.publish.secret))) throw new Error(message);
          return next;
        }),
    };
  }
  const freshOn = (page: Receiver, old: string | null) => [...new Set(spRequests(page).map((q) => q.secret))].filter((x) => x !== old);
  const quietly = async <T,>(run: () => Promise<T>): Promise<T> => {
    let result!: T;
    await captureConsoleDuringAsync(["error", "warn"], async () => {
      result = await run();
    });
    return result;
  };

  test("a publish takes the new link back and says why", async () => {
    const h = await harness();
    failLanding(h);
    const r = await quietly(() => h.publisher.publish("v-1"));
    assert.deepEqual(r.ok ? null : [r.status, r.error.startsWith("What went up could not be saved here (disk full)")], [503, true]);
    const [fresh] = freshOn(h.page, null);
    assert.deepEqual(h.page.hub.stagePlotKeys(fresh!), [], "the new link is still live");
    assert.deepEqual(await pending(), []);
    assert.equal((await h.venue()).publish, undefined);
  });

  test("a regenerate takes the new link back, keeps the old, and the card says why", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    failLanding(h);
    const r = await quietly(() => h.publisher.regenerate("v-1"));
    assert.equal(r.ok ? 0 : r.status, 503);
    const [fresh] = freshOn(h.page, old);
    assert.deepEqual(h.page.hub.stagePlotKeys(fresh!), [], "the new link is still live");
    const pub = (await h.venue()).publish!;
    assert.equal(pub.secret, old);
    assert.match(pub.lastError?.message ?? "", /^The link was not changed: What went up could not be saved here \(disk full\)/);
    assert.equal((await visit(h.page, old, "index")).status, 200);
  });

  test("a failure that names a file on the server leaves no path on the venue, and the log keeps the full text", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const dataFile = "/home/x/.stage-utility/stageplots.json.123.tmp";
    failLanding(h, `ENOSPC: no space left on device, open '${dataFile}'`);
    const logged = captureConsole(t, "error", "warn");
    await h.publisher.regenerate("v-1");
    const saved = (await h.venue()).publish!.lastError?.message ?? "";
    assert.match(saved, /^The link was not changed: /);
    assert.ok(!saved.includes("/home/x"), `a path was saved on the venue: ${saved}`);
    assert.ok(logged.some((l) => l.includes(dataFile)), "the log does not name the file");
  });

  test("a move takes the new link back from the new page, and the venue stays where it was", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!.secret;
    const o = parsePublishUrl(h.page.origin);
    const other = await startPage();
    const parsed = parsePublishUrl(other.origin);
    assert.ok(o.ok && parsed.ok);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => ({ ok: true, origin: parsed.origin, token: TOKEN });
    failLanding(h);
    const r = await quietly(() => h.publisher.publishNow("v-1"));
    assert.equal(r.ok ? 0 : r.status, 503);
    const [fresh] = freshOn(other, null);
    assert.deepEqual(other.hub.stagePlotKeys(fresh!), [], "the new link is still live on the new page");
    const pub = (await h.venue()).publish!;
    assert.deepEqual([pub.origin, pub.secret], [o.origin, old]);
    assert.match(pub.lastError?.message ?? "", /^Not moved to 127\.0\.0\.1:\d+: What went up could not be saved here \(disk full\)/);
  });
});

describe("the log", () => {
  test("a venue name with a line break in it never breaks a [stageplots] line, and is still legible", async (t) => {
    const doc = venueDoc();
    doc.venues[0]!.name = "Main room\n[updater] update installed";
    const lines = captureConsole(t, "log", "warn", "error");
    const h = await harness(doc);
    assert.ok((await h.publisher.publish("v-1")).ok);
    h.page.respond = (req) => (req.method === "DELETE" ? { status: 500, body: "" } : h.page.worker(req));
    await h.publisher.unpublish("v-1");
    const ours = lines.filter((l) => l.startsWith("[stageplots]"));
    assert.ok(ours.length >= 2, lines.join(" / "));
    for (const l of ours) assert.doesNotMatch(l, /[\n\r]/, `a [stageplots] line was broken in two: ${JSON.stringify(l)}`);
    assert.ok(ours.some((l) => l.includes("Main room\\n[updater] update installed")), `the name is not legible: ${ours.join(" / ")}`);
  });
});

describe("the page's own words", () => {
  test("a failure that names the request's path never reaches a log line, an answer or a stored error with the secret in it", async (t) => {
    const { createPushClient } = await import("./servicecue-publish-client.js");
    // A seam, since the real client discards what a refusal's body says: this one repeats the
    // path it sent to, as a page or a proxy in front of it might.
    const echoing = (t: { origin: string; token: string }) => {
      const c = createPushClient(t as never);
      return {
        ...c,
        putStagePlot: async (secret: string, key: string, body: string | Uint8Array, type: string) => {
          const r = await c.putStagePlot(secret, key, body, type);
          return r.ok ? r : { ...r, message: `${r.message} (PUT /_publish/v1/stageplots/${secret}/${key})` };
        },
      };
    };
    const lines = captureConsole(t, "log", "warn", "error");
    let h!: Harness;
    h = await harness(venueDoc(2, 2), { client: echoing });
    h.page.respond = (req) => (SP.test(req.path) && req.path.endsWith("/index") ? { status: 413, body: "" } : h.page.worker(req));
    const r = await h.publisher.publish("v-1");
    assert.equal(r.ok, false);
    lines.push(r.ok ? "" : r.error);
    const secrets = new Set(spRequests(h.page).map((q) => q.secret));
    assert.ok(lines.some((l) => l.includes("PUT /_publish/v1/stageplots/<secret>/index")), `the path was not repeated at all: ${lines.join(" / ")}`);
    for (const s of secrets) for (const l of lines) assert.equal(l.includes(s), false, `a line names the secret: ${l}`);
  });
});

describe("refusals", () => {
  test("each action refused before a request goes out is said on [stageplots]", async (t) => {
    const h = await harness(venueDoc(), { target: async () => ({ ok: false, message: "Set up the public link first." }) });
    const lines = captureConsole(t, "warn");
    await h.publisher.publish("v-1");
    await h.publisher.unpublish("v-1");
    await h.publisher.publish("v-nope");
    assert.deepEqual(lines, [
      '[stageplots] Publish refused for "Main room": Set up the public link first.',
      '[stageplots] Unpublish refused for "Main room": Main room is not published',
      "[stageplots] Publish refused for venue v-nope: no such venue",
    ]);
  });
});

describe("regenerating needs what the old link held, and no more", () => {
  test("a background the old link never had does not stop the link moving", async () => {
    const h = await harness(venueDoc(2, 2));
    h.page.respond = (req) => (req.path.endsWith(`/image/${hash(2)}`) ? { status: 413, body: "" } : h.page.worker(req));
    assert.ok((await h.publisher.publish("v-1")).ok);
    const old = (await h.venue()).publish!;
    assert.deepEqual(old.unpublishedImages, [hash(2)]);
    const r = await h.publisher.regenerate("v-1");
    assert.ok(r.ok, r.ok ? "" : r.error);
    const pub = (await h.venue()).publish!;
    assert.notEqual(pub.secret, old.secret);
    assert.deepEqual(pub.publishedImages, [hash(1)]);
    assert.deepEqual(pub.unpublishedImages, [hash(2)]);
    assert.equal((await visit(h.page, old.secret, "index")).status, 404);
  });
});

describe("after the page address changes", () => {
  /** Publish to the harness's page, then point the publisher at a second page, as saving a new address does. */
  async function moved() {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const other = await startPage();
    const parsed = parsePublishUrl(other.origin);
    assert.ok(parsed.ok);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => ({ ok: true, origin: parsed.origin, token: TOKEN });
    return { h, other, oldHost: host(h.page) };
  }
  /** A secret live on `page` and queued against it, as an old link waiting to be removed. */
  async function queuedOn(page: Receiver, origin: string, i: number): Promise<string> {
    const secret = `${i.toString(36).padStart(42, "A")}E`;
    await page.worker({ method: "PUT", path: `/_publish/v1/stageplots/${secret}/index`, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}", bytes: Buffer.from("{}"), at: 0 });
    assert.equal(page.hub.stagePlotKeys(secret).length, 1);
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [...d.pendingRemovals, { secret, origin, since: "2026-11-13T10:00:00.000Z", reason: "regenerated" }] }));
    return secret;
  }
  const leftOnRe = (oldHost: string) => new RegExp(`left on ${oldHost.replace(/\./g, "\\.")}`);
  const capture = () => {
    const lines: string[] = [];
    const spies = (["log", "warn"] as const).map((level) => mock.method(console, level, (...args: unknown[]) => void lines.push(args.map(String).join(" "))));
    return { lines, restore: () => spies.forEach((s) => s.mock.restore()) };
  };

  test("following the same page address with its settings unreadable says so on the venue's card, and still drains the page with its token", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    const stale = await queuedOn(h.page, o.origin, 11);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => {
      throw new Error("secrets store unreadable");
    };
    captureConsole(t, "error");
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, o.origin);
    await h.publisher.settle();
    assert.match((await h.venue()).publish?.lastError?.message ?? "", /^The page address was saved, but the published stage plots could not follow it: the page settings could not be read: secrets store unreadable$/);
    assert.deepEqual(h.page.hub.stagePlotKeys(stale), [], "the old page's queue was not drained with its token");
    assert.equal((await pending()).some((e) => e.secret === stale), false);
  });

  test("a move that throws is on that venue's card, and the old page is still drained with its token", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const first = (await h.venue()).publish!.secret;
    const o = parsePublishUrl(h.page.origin);
    const other = await startPage();
    const parsed = parsePublishUrl(other.origin);
    assert.ok(o.ok && parsed.ok);
    const stale = await queuedOn(h.page, o.origin, 12);
    const deps = (h.publisher as unknown as { deps: { target: () => Promise<unknown>; store: unknown } }).deps;
    deps.target = async () => ({ ok: true, origin: parsed.origin, token: TOKEN });
    // The write that queues the new secret before its first request fails, once.
    let fail = true;
    deps.store = {
      get: () => stageplotsStore.get(),
      update: (fn: (d: StagePlotsDoc) => StagePlotsDoc) =>
        stageplotsStore.update((d) => {
          const next = fn(d);
          if (fail && next.pendingRemovals.some((e) => e.reason === "publishing")) {
            fail = false;
            throw new Error("disk full");
          }
          return next;
        }),
    };
    captureConsole(t, "error");
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, parsed.origin);
    await h.publisher.settle();
    const pub = (await h.venue()).publish!;
    assert.deepEqual([pub.origin, pub.secret], [o.origin, first], "the venue left a page that still serves it");
    assert.match(pub.lastError?.message ?? "", /^Not moved to 127\.0\.0\.1:\d+: disk full$/);
    assert.deepEqual(h.page.hub.stagePlotKeys(stale), [], "the old page's queue was not drained with its token");
  });

  /** The publisher's store, with the next read or the next unpublishing write made to fail once. */
  function failing(h: Harness) {
    const f = { get: false, unpublish: false, gets: 0 };
    (h.publisher as unknown as { deps: { store: unknown } }).deps.store = {
      get: () => {
        if (f.get || f.gets > 0) {
          f.get = false;
          f.gets = Math.max(0, f.gets - 1);
          return Promise.reject(new Error("disk went away"));
        }
        return stageplotsStore.get();
      },
      update: (fn: (d: StagePlotsDoc) => StagePlotsDoc) =>
        stageplotsStore.update((d) => {
          const next = fn(d);
          if (f.unpublish && d.venues.some((v) => v.publish) && !next.venues.some((v) => v.publish)) {
            f.unpublish = false;
            throw new Error("disk full");
          }
          return next;
        }),
    };
    return f;
  }

  for (const [what, moving] of [
    ["a move to the new page", true],
    ["a take-down with no new page", false],
  ] as const) {
    test(`${what} that cannot read the stage plots says so on the card, and still drains the old page with its token`, async (t) => {
      const h = await harness();
      assert.ok((await h.publisher.publish("v-1")).ok);
      const o = parsePublishUrl(h.page.origin);
      const other = await startPage();
      const parsed = parsePublishUrl(other.origin);
      assert.ok(o.ok && parsed.ok);
      const stale = await queuedOn(h.page, o.origin, 13);
      (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () =>
        moving ? { ok: true, origin: parsed.origin, token: TOKEN } : { ok: false, message: "Set up the public link first." };
      const f = failing(h);
      captureConsole(t, "error");
      f.get = true;
      await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, moving ? parsed.origin : null);
      await h.publisher.settle();
      assert.match((await h.venue()).publish?.lastError?.message ?? "", /^The page address was saved, but the published stage plots could not follow it: the stage plots could not be read: disk went away$/);
      assert.deepEqual(h.page.hub.stagePlotKeys(stale), [], "the old page's queue was not drained with its token");
    });
  }

  test("a take-down whose unpublish cannot be saved says so on the card, and still drains the old page with its token", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    const stale = await queuedOn(h.page, o.origin, 14);
    (h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = async () => ({ ok: false, message: "Set up the public link first." });
    const f = failing(h);
    captureConsole(t, "error");
    f.unpublish = true;
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, null);
    await h.publisher.settle();
    assert.match((await h.venue()).publish?.lastError?.message ?? "", /^The page address changed, and taking its link down from 127\.0\.0\.1:\d+ failed part way: disk full$/);
    assert.deepEqual(h.page.hub.stagePlotKeys(stale), [], "the old page's queue was not drained with its token");
  });

  const setTarget = (h: Harness, t: () => Promise<unknown>) => ((h.publisher as unknown as { deps: { target: () => Promise<unknown> } }).deps.target = t);
  /** Hold every index PUT `page` gets until the answer is released. */
  const holdIndex = (page: Receiver) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    page.respond = async (req) => {
      if (SP.exec(req.path)?.[2] === "index" && req.method === "PUT") await held;
      return page.worker(req);
    };
    return release;
  };

  for (const [what, moving] of [
    ["moves it to the new page", true],
    ["takes it down with no new page", false],
  ] as const) {
    test(`a first publish still in flight to the old page when the address is saved: the follow waits for it, and ${what}`, async () => {
      const h = await harness();
      const o = parsePublishUrl(h.page.origin);
      const other = await startPage();
      const parsed = parsePublishUrl(other.origin);
      assert.ok(o.ok && parsed.ok);
      const release = holdIndex(h.page);
      const first = h.publisher.publish("v-1");
      await waitFor(() => spRequests(h.page).some((q) => q.key === "index"), "the publish to reach its index");
      setTarget(h, async () => (moving ? { ok: true, origin: parsed.origin, token: TOKEN } : { ok: false, message: "Set up the public link first." }));
      const follow = h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, moving ? parsed.origin : null);
      release();
      assert.ok((await first).ok);
      await follow;
      await h.publisher.settle();
      assert.equal(h.page.hub.stageplots.size, 0, "the publish landed on the old page after its token was gone");
      assert.equal((await h.venue()).publish?.origin, moving ? parsed.origin : undefined);
      assert.deepEqual(await pending(), []);
    });
  }

  test("a page address saved with its settings unreadable takes the old page's links down with its token, and the card says so", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    const stale = await queuedOn(h.page, o.origin, 15);
    setTarget(h, async () => {
      throw new Error("secrets store unreadable");
    });
    const saves = h.saved.length;
    captureConsole(t, "error", "warn");
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, "https://elsewhere.example");
    await h.publisher.settle();
    assert.equal(h.page.hub.stageplots.size, 0, "a link is left on a page whose token is gone");
    assert.equal((await h.venue()).publish, undefined);
    assert.deepEqual(await pending(), []);
    assert.deepEqual(h.page.hub.stagePlotKeys(stale), [], "the old page's queue was not drained with its token");
    assert.match(h.publisher.notice()?.message ?? "", /^The page address was saved, but the page settings could not be read: secrets store unreadable\. The published plots on 127\.0\.0\.1:\d+ were taken down with its token/);
    assert.ok(h.saved.length > saves, "the card was never told");
  });

  test("the same, with the old page refusing the take-down: the link is queued against it, in sight", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    h.page.respond = (req) => (req.method === "DELETE" ? { status: 500, body: "" } : h.page.worker(req));
    setTarget(h, async () => {
      throw new Error("secrets store unreadable");
    });
    captureConsole(t, "error", "warn");
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, "https://elsewhere.example");
    await h.publisher.settle();
    assert.equal((await h.venue()).publish, undefined);
    assert.deepEqual((await pending()).map((e) => [e.origin, e.reason]), [[o.origin, "address changed"]]);
  });

  test("a follow whose drain with the old token cannot read the queue says so on the card", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    const f = failing(h);
    setTarget(h, async () => {
      f.get = true;
      return { ok: true, origin: o.origin, token: TOKEN };
    });
    const saves = h.saved.length;
    captureConsole(t, "error");
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, o.origin);
    await h.publisher.settle();
    assert.match(h.publisher.notice()?.message ?? "", /^The old links on 127\.0\.0\.1:\d+ could not be removed with its token, and cannot be from here once it is replaced: The old links waiting to be removed could not be read or saved: disk went away$/);
    assert.ok(h.saved.length > saves, "the card was never told");
    // The next follow that does it all clears it.
    setTarget(h, async () => ({ ok: true, origin: o.origin, token: TOKEN }));
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, o.origin);
    await h.publisher.settle();
    assert.equal(h.publisher.notice(), null);
  });

  test("both drains of a follow failing alike say it once on the card", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    const f = failing(h);
    setTarget(h, async () => {
      f.gets = 2;
      return { ok: true, origin: o.origin, token: TOKEN };
    });
    captureConsole(t, "error");
    await h.publisher.pageSaved({ origin: o.origin, token: TOKEN }, o.origin);
    await h.publisher.settle();
    const said = h.publisher.notice()?.message ?? "";
    assert.equal(said.split("disk went away").length - 1, 1, said);
  });

  test("Publish now whose drain cannot read the queue says so beside the venue, never as done", async (t) => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    const f = failing(h);
    setTarget(h, async () => {
      f.get = true;
      return { ok: true, origin: o.origin, token: TOKEN };
    });
    captureConsole(t, "error");
    let r: Awaited<ReturnType<typeof h.publisher.publishNow>>;
    r = await h.publisher.publishNow("v-1");
    assert.ok(r.ok);
    assert.equal(r.ok ? r.notice : null, "The old links waiting to be removed could not be read or saved: disk went away");
  });

  test("Unpublish names the old page whose copy it cannot reach, and never claims it is gone", async () => {
    const { h, other, oldHost } = await moved();
    const log = capture();
    try {
      const off = await h.publisher.unpublish("v-1");
      assert.ok(off.ok);
      assert.match(off.ok ? (off.notice ?? "") : "", leftOnRe(oldHost));
      assert.ok(h.page.hub.stageplots.size > 0, "the old page's copy was reached after all");
      assert.equal(log.lines.some((l) => l.includes(`removed from ${oldHost}`)), false, log.lines.join(" / "));
      assert.ok(log.lines.some((l) => l.includes("[stageplots]") && leftOnRe(oldHost).test(l)), "the log does not name the old page");
    } finally {
      log.restore();
    }
    assert.equal(other.hub.stageplots.size, 0, "unpublish sent something to the page set up, where this venue never was");
  });

  test("Regenerate says the old link's copy is left on the old page, not that it is removed", async () => {
    const { h, other, oldHost } = await moved();
    const log = capture();
    try {
      const old = (await h.venue()).publish!.secret;
      const reg = await h.publisher.regenerate("v-1");
      assert.ok(reg.ok, reg.ok ? "" : reg.error);
      const parsedOld = parsePublishUrl(h.page.origin);
      assert.ok(parsedOld.ok);
      assert.deepEqual((await pending()).map((e) => [e.secret === old, e.origin, e.reason]), [[true, parsedOld.origin, "regenerated"]]);
      assert.ok(h.page.hub.stageplots.size > 0);
      assert.equal(log.lines.some((l) => l.includes("the old one is removed")), false, log.lines.join(" / "));
      assert.ok(log.lines.some((l) => leftOnRe(oldHost).test(l)), "the log does not name the old page");
    } finally {
      log.restore();
    }
    assert.ok(other.hub.stageplots.size > 0, "the regenerated link never reached the page set up");
  });
});

describe("pending removals: a secret is never forgotten while it may be live", () => {
  const fakeSecret = (i: number) => `${i.toString(36).padStart(42, "A")}E`;
  const originOf = (h: Harness) => {
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    return o.origin;
  };

  test("Remove now does not count a publish in flight, which the card does not show, as a link left", async () => {
    const h = await harness();
    const o = parsePublishUrl(h.page.origin);
    assert.ok(o.ok);
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [{ secret: `${"F".repeat(42)}E`, origin: o.origin, since: "2026-11-13T10:00:00.000Z", reason: "publishing" }] }));
    assert.deepEqual(await h.publisher.removePending(), { removed: 0, left: 0, waiting: 0 });
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [] }));
  });

  test("a failed take-back leaves the secret queued, shown, and removed by Remove now once the page answers", async () => {
    const { stagePlotsView } = await import("./stageplots-files.js");
    const h = await harness(venueDoc(2, 2));
    let down = true;
    h.page.respond = (req) => {
      const m = SP.exec(req.path);
      if (down && m && m[2] === "index") return { status: 500, body: "" };
      if (down && m && req.method === "DELETE") return { status: 500, body: "" };
      return h.page.worker(req);
    };
    assert.equal((await h.publisher.publish("v-1")).ok, false);
    const queued = await pending();
    assert.deepEqual(queued.map((e) => e.reason), ["not taken back"]);
    assert.deepEqual(stagePlotsView(await stageplotsStore.get()).pendingRemovals.map((e) => e.reason), ["not taken back"], "the card cannot see it");
    assert.equal(JSON.stringify(stagePlotsView(await stageplotsStore.get())).includes(queued[0]!.secret), false, "the view carries a secret");
    down = false;
    assert.deepEqual(await h.publisher.removePending(), { removed: 1, left: 0, waiting: 0 });
    assert.deepEqual(await pending(), []);
  });

  test("a publish left in flight by a crash is removed when the publisher starts", async () => {
    const h = await harness();
    const secret = fakeSecret(7);
    await h.page.worker({ method: "PUT", path: `/_publish/v1/stageplots/${secret}/plot/p-0`, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}", bytes: Buffer.from("{}"), at: 0 });
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [{ secret, origin: originOf(h), since: "2026-11-12T10:00:00.000Z", reason: "publishing" }] }));
    const { StagePlotsPublisher: P } = await import("./stageplots-publish.js");
    const fresh = new P({ target: async () => ({ ok: true, origin: originOf(h), token: TOKEN }), store: stageplotsStore, image: async () => null, plan: () => ({ planId: null, planDates: null, serviceTypeId: null }), patch: async () => ({ sheets: [], updatedAt: "" }), timeZone: () => "UTC", onSaved: () => undefined });
    fresh.start();
    await fresh.settle();
    await fresh.stop();
    assert.deepEqual(await pending(), []);
    assert.deepEqual(h.page.hub.stagePlotKeys(secret), []);
  });

  test("Unpublish with no page set up queues the link, unpublishes the venue, and says where it is left", async () => {
    let set = true;
    let h!: Harness;
    h = await harness(venueDoc(), { target: async () => (set ? { ok: true, origin: originOf(h), token: TOKEN } : { ok: false, message: "Set up the public link first." }) });
    assert.ok((await h.publisher.publish("v-1")).ok);
    const secret = (await h.venue()).publish!.secret;
    set = false;
    const off = await h.publisher.unpublish("v-1");
    assert.ok(off.ok, off.ok ? "" : off.error);
    assert.equal((await h.venue()).publish, undefined);
    assert.match(off.ok ? (off.notice ?? "") : "", new RegExp(`left on ${host(h.page).replace(/\./g, "\\.")} until that page is set up here again`));
    assert.deepEqual((await pending()).map((e) => [e.secret === secret, e.reason]), [[true, "unpublished"]]);
    set = true;
    assert.deepEqual(await h.publisher.removePending(), { removed: 1, left: 0, waiting: 0 });
    assert.equal((await visit(h.page, secret, "index")).status, 404);
  });

  test("an entry for another page waits, is said once, and writes nothing", async (t) => {
    const h = await harness();
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [{ secret: fakeSecret(3), origin: "https://elsewhere.example", since: "2026-11-12T10:00:00.000Z", reason: "regenerated" }] }));
    const lines = captureConsole(t, "warn");
    const saves = h.saved.length;
    assert.deepEqual(await h.publisher.removePending(), { removed: 0, left: 0, waiting: 1 });
    assert.deepEqual(await h.publisher.removePending(), { removed: 0, left: 0, waiting: 1 });
    assert.equal(h.saved.length, saves, "waiting wrote to the store");
    assert.equal(lines.filter((l) => l.includes("elsewhere.example") && l.includes("waits")).length, 1, lines.join(" / "));
  });

  /** The real store, with one read made to fail when `failNext` is set. */
  const flaky = () => {
    const f = {
      failNext: false,
      afterUpdate: (_d: StagePlotsDoc) => undefined as void,
      get: async () => {
        if (f.failNext) {
          f.failNext = false;
          throw new Error("disk went away");
        }
        return stageplotsStore.get();
      },
      update: async (fn: (d: StagePlotsDoc) => StagePlotsDoc) => {
        const d = await stageplotsStore.update(fn);
        f.afterUpdate(d);
        return d;
      },
    };
    return f;
  };
  const errors = () => {
    const lines: string[] = [];
    const spy = mock.method(console, "error", (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    return { lines, restore: () => spy.mock.restore() };
  };

  test("Remove now with the queue unreadable answers why, never that the links went", async () => {
    const h = await harness();
    const store = flaky();
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [{ secret: fakeSecret(4), origin: originOf(h), since: "2026-11-12T10:00:00.000Z", reason: "regenerated" }] }));
    const { StagePlotsPublisher: P } = await import("./stageplots-publish.js");
    const p = new P({ target: async () => ({ ok: true, origin: originOf(h), token: TOKEN }), store, image: async () => null, plan: () => ({ planId: null, planDates: null, serviceTypeId: null }), patch: async () => ({ sheets: [], updatedAt: "" }), timeZone: () => "UTC", onSaved: () => undefined });
    const log = errors();
    let r: Awaited<ReturnType<typeof p.removePending>>;
    try {
      store.failNext = true;
      r = await p.removePending();
    } finally {
      log.restore();
    }
    assert.deepEqual(r, { status: 503, error: "The old links waiting to be removed could not be read or saved: disk went away" });
    assert.equal((await pending()).length, 1, "the entry left the queue");
    assert.ok(log.lines.some((l) => l.startsWith("[stageplots] The old links waiting to be removed could not be read")), log.lines.join(" / "));
  });

  test("a regenerate whose drain cannot read the queue says the old link stays queued, not that it is removed", async (t) => {
    const page = await startPage();
    const o = parsePublishUrl(page.origin);
    assert.ok(o.ok);
    await stageplotsStore.update(() => checkStagePlotsDoc(venueDoc()));
    const store = flaky();
    const { StagePlotsPublisher: P } = await import("./stageplots-publish.js");
    const p = new P({ target: async () => ({ ok: true, origin: o.origin, token: TOKEN }), store, image: async () => webp(), plan: () => ({ planId: null, planDates: null, serviceTypeId: null }), patch: async () => ({ sheets: [], updatedAt: "" }), timeZone: () => "UTC", onSaved: () => undefined });
    assert.ok((await p.publish("v-1")).ok);
    const old = (await stageplotsStore.get()).venues[0]!.publish!.secret;
    // The write that queues the old link is the last before the drain reads the queue.
    store.afterUpdate = (d) => void (d.pendingRemovals.some((e) => e.secret === old) && (store.failNext = true));
    const lines = captureConsole(t, "log", "error");
    assert.ok((await p.regenerate("v-1")).ok);
    await p.stop();
    assert.equal(lines.some((l) => l.includes("the old one is removed")), false, lines.join(" / "));
    assert.ok(lines.some((l) => l.includes("the old one stays queued: The old links waiting to be removed could not be read")), lines.join(" / "));
    assert.deepEqual((await pending()).map((e) => [e.secret === old, e.reason]), [[true, "regenerated"]]);
  });

  test("a drain at start whose page settings cannot be read says so, and nothing escapes unhandled", async () => {
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: [{ secret: fakeSecret(5), origin: "https://elsewhere.example", since: "2026-11-12T10:00:00.000Z", reason: "regenerated" }] }));
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => void unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const log = errors();
    const { StagePlotsPublisher: P } = await import("./stageplots-publish.js");
    const p = new P({
      target: async () => {
        throw new Error("secrets store unreadable");
      },
      store: stageplotsStore,
      image: async () => null,
      plan: () => ({ planId: null, planDates: null, serviceTypeId: null }), patch: async () => ({ sheets: [], updatedAt: "" }),
      timeZone: () => "UTC",
      onSaved: () => undefined,
    });
    try {
      p.start();
      await p.settle();
      await new Promise((r) => setImmediate(r));
    } finally {
      log.restore();
      process.off("unhandledRejection", onUnhandled);
      await p.stop();
    }
    assert.deepEqual(unhandled.map(String), []);
    assert.ok(log.lines.some((l) => l.includes("[stageplots] The old links waiting to be removed could not be read or saved: secrets store unreadable")), log.lines.join(" / "));
  });

  test("a queue that is not a list is never read as empty: Remove now and Publish say why", async () => {
    const page = await startPage();
    const o = parsePublishUrl(page.origin);
    assert.ok(o.ok);
    const damaged = { ...venueDoc(), pendingRemovals: "lost" } as unknown as StagePlotsDoc;
    const { StagePlotsPublisher: P } = await import("./stageplots-publish.js");
    const p = new P({
      target: async () => ({ ok: true, origin: o.origin, token: TOKEN }),
      store: { get: async () => damaged, update: async () => Promise.reject(new Error("refused")) },
      image: async () => null,
      plan: () => ({ planId: null, planDates: null, serviceTypeId: null }), patch: async () => ({ sheets: [], updatedAt: "" }),
      timeZone: () => "UTC",
      onSaved: () => undefined,
    });
    const log = errors();
    const warn = mock.method(console, "warn", () => undefined);
    let removed: Awaited<ReturnType<typeof p.removePending>>;
    let published: Awaited<ReturnType<typeof p.publish>>;
    try {
      removed = await p.removePending();
      published = await p.publish("v-1");
    } finally {
      log.restore();
      warn.mock.restore();
    }
    assert.deepEqual(removed, { status: 503, error: "The old links waiting to be removed could not be read or saved: stageplots.json's pending removals are not a list, so the old links waiting to be removed cannot be read." });
    assert.equal(published.ok, false);
    assert.match(published.ok ? "" : published.error, /pending removals are not a list/);
    assert.equal(page.requests.length, 0, "a publish went out with the queue unreadable");
  });

  test("a full queue refuses a regenerate before anything is sent, so the old link is never left unknown", async () => {
    const h = await harness();
    assert.ok((await h.publisher.publish("v-1")).ok);
    const filler = Array.from({ length: 199 }, (_, i) => ({ secret: fakeSecret(i + 100), origin: "https://elsewhere.example", since: "2026-11-12T10:00:00.000Z", reason: "regenerated" as const }));
    await stageplotsStore.update((d) => ({ ...d, pendingRemovals: filler }));
    h.page.respond = (req) => (req.method === "DELETE" ? { status: 500, body: "" } : h.page.worker(req));
    assert.ok((await h.publisher.regenerate("v-1")).ok, "the 199th queued link is still allowed");
    assert.equal((await pending()).length, 200);
    const before = h.page.requests.length;
    const r = await h.publisher.regenerate("v-1");
    assert.equal(r.ok, false);
    assert.equal(r.ok ? 0 : r.status, 409);
    assert.match(r.ok ? "" : r.error, /old links are still waiting to be removed/);
    assert.equal(h.page.requests.length, before, "a refused regenerate sent something");
  });
});

describe("the secret", () => {
  test("never appears in a log line, an error sent back, or a stored error", async () => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) =>
      mock.method(console, level, (...args: unknown[]) => void lines.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" "))),
    );
    const errors: string[] = [];
    const secrets = new Set<string>();
    try {
      const h = await harness(venueDoc(2, 2));
      const note = async (r: Awaited<ReturnType<typeof h.publisher.publish>>) => {
        if (!r.ok) errors.push(r.error);
        const pub = (await h.venue()).publish;
        if (pub) {
          secrets.add(pub.secret);
          for (const e of await pending()) secrets.add(e.secret);
          if (pub.lastError) errors.push(pub.lastError.message);
        }
      };
      await note(await h.publisher.publish("v-1"));
      // A republish the page refuses, then times out on.
      h.page.respond = () => ({ status: 500, body: "" });
      await h.edit((d) => ({ ...d, plots: d.plots.map((p) => ({ ...p, name: `${p.name}!`, version: p.version + 1 })) }));
      await h.publisher.settle();
      await note(await h.publisher.publishNow("v-1"));
      await note(await h.publisher.regenerate("v-1"));
      await note(await h.publisher.unpublish("v-1"));
      h.page.respond = (req) => (req.method === "DELETE" ? { status: 500, body: "" } : h.page.worker(req));
      await note(await h.publisher.regenerate("v-1"));
      await note(await h.publisher.publishNow("v-1"));
      h.page.respond = (req) => h.page.worker(req);
      await note(await h.publisher.publishNow("v-1"));
      await note(await h.publisher.unpublish("v-1"));
      for (const q of spRequests(h.page)) secrets.add(q.secret);
    } finally {
      for (const s of spies) s.mock.restore();
    }
    assert.ok(secrets.size >= 2, "the run never made a second secret");
    assert.ok(errors.length >= 3, "the run never failed");
    assert.ok(lines.some((l) => l.includes("[stageplots]")), "nothing was logged on [stageplots]");
    for (const s of secrets) {
      for (const l of lines) assert.equal(l.includes(s), false, `a log line names a secret: ${l}`);
      for (const e of errors) assert.equal(e.includes(s), false, `an error names a secret: ${e}`);
    }
  });
});

describe("the publish state in the store", () => {
  beforeEach(async () => {
    await stageplotsStore.update(() => checkStagePlotsDoc(venueDoc()));
  });

  test("passes the store's own check again unchanged, with its lists sorted and unique", async () => {
    const doc = venueDoc();
    doc.venues[0]!.publish = {
      secret: "A".repeat(42) + "E",
      origin: "https://servicecue.example.workers.dev",
      publishedAt: "2026-11-12T14:32:00.000Z",
      lastError: { at: "2026-11-12T14:31:00.000Z", message: "It did not answer." },
      publishedImages: [hash(2), hash(1), hash(2)],
      unpublishedImages: [],
      listed: true,
    };
    const once = checkStagePlotsDoc(doc);
    assert.deepEqual(once.venues[0]!.publish!.publishedImages, [hash(1), hash(2)]);
    assert.deepEqual(checkStagePlotsDoc(once), once);
    const off = checkStagePlotsDoc(venueDoc());
    assert.equal(Object.hasOwn(off.venues[0]!, "publish"), false, "an unpublished venue grew a publish field");
  });

  test("a publish state saved before the landing page is not listed; a listing that is not true or false is refused", async () => {
    const { checkStagePlotsDoc } = await import("./stageplots-store.js");
    const doc = venueDoc();
    const old = { secret: "A".repeat(42) + "E", origin: "https://page.example", publishedAt: "2026-11-12T14:32:00.000Z", lastError: null, publishedImages: [], unpublishedImages: [] };
    doc.venues[0]!.publish = old as never;
    assert.equal(checkStagePlotsDoc(doc).venues[0]!.publish!.listed, false, "a venue published before landing pages came back listed");
    doc.venues[0]!.publish = { ...old, listed: "yes" } as never;
    assert.throws(() => checkStagePlotsDoc(doc), /landing page listing must be true or false/);
  });

  test("pending removals are checked, sorted by page then secret, one per pair, and pass the check again unchanged", async () => {
    const e = (secret: string, origin: string, reason = "regenerated") => ({ secret, origin, since: "2026-11-12T10:00:00.000Z", reason });
    const A = "A".repeat(42) + "E";
    const B = "B".repeat(42) + "E";
    const doc = { ...venueDoc(), pendingRemovals: [e(B, "https://b.example"), e(A, "https://b.example"), e(A, "https://a.example"), e(A, "https://b.example", "unpublished")] };
    const once = checkStagePlotsDoc(doc);
    assert.deepEqual(once.pendingRemovals.map((x) => [x.origin, x.secret === A ? "A" : "B"]), [
      ["https://a.example", "A"],
      ["https://b.example", "A"],
      ["https://b.example", "B"],
    ]);
    assert.deepEqual(checkStagePlotsDoc(once), once);
    for (const bad of [e("short", "https://a.example"), e(A, "not a url"), e(A, "https://a.example", "because")]) {
      assert.throws(() => checkStagePlotsDoc({ ...venueDoc(), pendingRemovals: [bad] }), Error, JSON.stringify(bad));
    }
  });

  test("a stageplots.json whose pending removals are not a list is never read as none", async (t) => {
    const { normalizeStagePlots } = await import("./stageplots-store.js");
    const lines = captureConsole(t, "warn");
    let out: unknown;
    out = normalizeStagePlots({ ...venueDoc(), pendingRemovals: "lost" } as never);
    assert.equal((out as { pendingRemovals: unknown }).pendingRemovals, "lost", "a damaged list was replaced, forgetting what it held");
    assert.ok(lines.some((l) => l.includes("pending removals are not a list")));
    assert.throws(() => checkStagePlotsDoc(out), Error, "a save would go through and write over it");
    // And the document still reads: GET /api/stageplots and every broadcast go through the view.
    const { stagePlotsView } = await import("./stageplots-files.js");
    assert.deepEqual(stagePlotsView(out as StagePlotsDoc).pendingRemovals, []);
  });

  test("the view carries what following the Public link could not do, and no field when there is nothing", async () => {
    const { stagePlotsView } = await import("./stageplots-files.js");
    const notice = { at: "2026-11-13T15:04:00.000Z", message: "The old links could not be removed." };
    assert.deepEqual(stagePlotsView(venueDoc(), notice).notice, notice);
    assert.equal(Object.hasOwn(stagePlotsView(venueDoc()), "notice"), false);
  });

  test("refuses a secret, an image or an origin of the wrong shape", async () => {
    const base = venueDoc();
    const pub = { secret: "A".repeat(42) + "E", origin: "https://x.example", publishedAt: "2026-11-12T14:32:00.000Z", lastError: null, publishedImages: [], unpublishedImages: [] };
    for (const bad of [{ secret: "short" }, { secret: "A".repeat(42) + "B" }, { publishedImages: ["nothex"] }, { origin: "not a url" }, { publishedAt: "yesterday" }]) {
      base.venues[0]!.publish = { ...pub, ...bad } as never;
      assert.throws(() => checkStagePlotsDoc(base), Error, JSON.stringify(bad));
    }
  });
});

describe("linked connection points on the public page", () => {
  // Every patch field the public page must never see carries SENTINEL; only the linked
  // device's name, its connectors, the sheet's name and its channels' console channel and
  // label are published.
  function patchWithSentinels(): PatchFile {
    return {
      updatedAt: "",
      sheets: [
        {
          id: "sheet-SENTINEL-ID",
          name: "Main patch",
          kind: "dante",
          devices: [
            { id: "rack-SENTINEL-ID", name: "SENTINEL rack", kind: "rack", inputs: 32, outputs: 16, color: "#8b8d98" },
            { id: "sb1-SENTINEL-ID", name: "SB-1", kind: "snake", inputs: 16, outputs: 4, color: "#0091ff", inLabels: ["A1", "A2"] },
            { id: "hop-SENTINEL-ID", name: "SENTINEL hop", kind: "pocket", inputs: 4, outputs: 0, color: "#e5484d" },
            { id: "fp3-SENTINEL-ID", name: "FP-3", kind: "pocket", inputs: 4, outputs: 0, color: "#12a594" },
          ],
          endpoints: [
            {
              rackId: "rack-SENTINEL-ID",
              dir: "in",
              index: 1,
              consoleChannel: "1",
              label: "Kick In",
              mic: "SENTINEL mic",
              phantom: true,
              notes: "SENTINEL notes",
              owner: "SENTINEL owner",
              micSlotRef: "SENTINEL slot",
              pcoPosition: "SENTINEL position",
              path: [{ deviceId: "hop-SENTINEL-ID", connector: "SENTINEL-CONNECTOR" }, { deviceId: "sb1-SENTINEL-ID", connector: "A1" }],
            },
            { rackId: "rack-SENTINEL-ID", dir: "in", index: 2, consoleChannel: "2", label: "Snare", mic: "SENTINEL mic", path: [{ deviceId: "sb1-SENTINEL-ID", connector: "A2" }] },
            { rackId: "rack-SENTINEL-ID", dir: "in", index: 3, consoleChannel: "3", label: "SENTINEL unrelated", path: [{ deviceId: "hop-SENTINEL-ID", connector: "1" }] },
            { rackId: "rack-SENTINEL-ID", dir: "out", index: 1, consoleChannel: "Mix 1", label: "Wedge", feedType: "SENTINEL feed", path: [{ deviceId: "fp3-SENTINEL-ID", connector: "1" }] },
          ],
          variants: [{ id: "var-SENTINEL", name: "SENTINEL variant", overrides: {} }],
          assignments: { byServiceType: { "st-SENTINEL": "var-SENTINEL" }, byPlan: {} },
        },
      ],
    };
  }

  const linked = (deviceId: string, lastName: string, lastColor: string | null = null) => ({
    sheetId: "sheet-SENTINEL-ID",
    deviceId,
    lastName,
    lastColor,
  });

  /** v-1 links SB-1 and a device that is gone; v-2 links FP-3. Both published. */
  async function twoVenues(opts: Parameters<typeof harness>[1] = {}) {
    const doc = venueDoc(1, 1, () => [
      item("box-1"),
      // Every type's own fields too: publishedItems names each field, so one it forgot is gone from the page.
      item("sym-1", { type: "symbol", symbol: "wedge", label: "Floor wedge" }),
      item("txt-1", { type: "text", textKind: "callout", label: "Riser skirt" }),
      item("cab-1", { type: "cable", points: [[10, 10], [200, 120]], dashed: true, label: "" }),
      item("c-sb1", { type: "conn", label: "Old SB", color: null, patchLink: linked("sb1-SENTINEL-ID", "Old SB") }),
      item("c-gone", { type: "conn", label: "Lost box", color: "#46a758", inputs: ["Spare"], patchLink: linked("gone-SENTINEL-ID", "Lost box", "#46a758") }),
    ]);
    doc.venues.push({ id: "v-2", name: "Chapel", slug: null, oldSlugs: [], kind: "home", notes: "", plotIds: ["p-9"], defaultPlotId: "p-9" });
    doc.plots.push({ id: "p-9", venueId: "v-2", name: "Chapel plot", backgroundId: null, bgFade: 0, items: [item("c-fp3", { type: "conn", label: "FP-3", color: "#12a594", patchLink: linked("fp3-SENTINEL-ID", "FP-3", "#12a594") })], version: 1 });
    const h = await harness(doc, opts);
    h.patch.file = patchWithSentinels();
    assert.ok((await h.publisher.publish("v-1")).ok);
    assert.ok((await h.publisher.publish("v-2")).ok);
    await h.publisher.settle();
    const doc2 = await stageplotsStore.get();
    const secretOf = (id: string) => doc2.venues.find((v) => v.id === id)!.publish!.secret;
    return { h, s1: secretOf("v-1"), s2: secretOf("v-2") };
  }

  /** Every key path in a JSON value, arrays as [], sorted and unique. */
  function keyPaths(value: unknown, at = ""): string[] {
    if (Array.isArray(value)) return value.flatMap((v) => keyPaths(v, `${at}[]`));
    if (value === null || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([k, v]) => [`${at ? `${at}.` : ""}${k}`, ...keyPaths(v, `${at ? `${at}.` : ""}${k}`)]);
  }
  const sortedPaths = (value: unknown) => [...new Set(keyPaths(value))].sort();

  test("the published plot carries exactly the resolved name, colour and channels, and no other patch data", async () => {
    const { h, s1 } = await twoVenues();
    const body = (await visit(h.page, s1, "plot/p-0")).body;
    assert.ok(!body.includes("SENTINEL"), `patch data the page must not see was published: ${body.match(/.{0,40}SENTINEL.{0,40}/)?.[0]}`);
    const plot = JSON.parse(body) as PublishedPlot;
    assert.deepEqual(sortedPaths(plot), [
      "background",
      "background.hash",
      "background.height",
      "background.width",
      "bgFade",
      "id",
      "items",
      "items[].color",
      "items[].dashed",
      "items[].h",
      "items[].id",
      "items[].inputs",
      "items[].label",
      "items[].notes",
      "items[].patch",
      "items[].patch.channels",
      "items[].patch.channels[].channel",
      "items[].patch.channels[].label",
      "items[].patch.channels[].path",
      "items[].patch.sheet",
      "items[].points",
      "items[].rotation",
      "items[].symbol",
      "items[].textKind",
      "items[].type",
      "items[].w",
      "items[].x",
      "items[].y",
      "name",
    ]);
    const sb1 = plot.items.find((it) => it.id === "c-sb1")!;
    assert.deepEqual([sb1.label, sb1.color], ["SB-1", "#0091ff"]);
    assert.deepEqual(sb1.patch, {
      sheet: "Main patch",
      channels: [
        { channel: "Ch 1", label: "Kick In", path: "SB-1/A1" },
        { channel: "Ch 2", label: "Snare", path: "SB-1/A2" },
      ],
    });
    assert.equal(plot.items.find((it) => it.id === "sym-1")!.symbol, "wedge");
    assert.equal(plot.items.find((it) => it.id === "txt-1")!.textKind, "callout");
    assert.deepEqual(plot.items.find((it) => it.id === "cab-1")!.points, [[10, 10], [200, 120]]);
    const gone = plot.items.find((it) => it.id === "c-gone")!;
    assert.deepEqual([gone.label, gone.color, gone.patch, gone.inputs], ["Lost box", "#46a758", undefined, ["Spare"]]);
  });

  test("a patch change republishes only the venues that show it; one nothing published shows sends nothing", async () => {
    const { h, s1, s2 } = await twoVenues();
    const sentSince = (mark: number) => spRequests({ ...h.page, requests: h.page.requests.slice(mark) } as Receiver).map((q) => `${q.method} ${q.secret === s1 ? "v-1" : q.secret === s2 ? "v-2" : "?"} ${q.key ?? "keep"}`);
    const patchSaved = async (fn: (f: PatchFile) => void) => {
      fn(h.patch.file!);
      h.hear("patch:updated");
      await h.publisher.settle();
    };

    let mark = h.page.requests.length;
    const asked = h.targetCalls();
    await patchSaved((f) => {
      f.sheets[0]!.endpoints[0]!.mic = "SENTINEL another mic";
      f.sheets[0]!.devices[0]!.name = "SENTINEL rack renamed";
      // On the chain of a channel SB-1 lists, but before SB-1: a row names only SB-1.
      f.sheets[0]!.devices[2]!.name = "SENTINEL hop renamed";
      f.sheets[0]!.variants[0]!.name = "SENTINEL renamed variant";
    });
    assert.deepEqual(sentSince(mark), [], "a patch change no published point shows was sent");
    // Stopped at the fingerprint, not by the per-key dedupe behind it: a fingerprint holding
    // anything of the patch the page does not get would go on to ask where to publish.
    assert.equal(h.targetCalls(), asked, "a patch change no published point shows got past the fingerprint");

    mark = h.page.requests.length;
    await patchSaved((f) => {
      f.sheets[0]!.devices[1]!.name = "SB-1 Left";
    });
    assert.deepEqual(sentSince(mark), ["PUT v-1 plot/p-0"], "a rename of v-1's device reached another venue, or sent more than its plot");
    const renamed = JSON.parse((await visit(h.page, s1, "plot/p-0")).body) as PublishedPlot;
    assert.equal(renamed.items.find((it) => it.id === "c-sb1")!.label, "SB-1 Left");

    mark = h.page.requests.length;
    await patchSaved((f) => {
      f.sheets[0]!.endpoints[3]!.label = "Wedge 2";
    });
    assert.deepEqual(sentSince(mark), ["PUT v-2 plot/p-9"], "a channel through v-2's device reached v-1");
  });

  test("a week variant that re-patches a channel publishes this plan's channels", async () => {
    const { h, s1 } = await twoVenues();
    const f = h.patch.file!;
    f.sheets[0]!.variants.push({ id: "var-week", name: "Week", overrides: { "rack-SENTINEL-ID:in:3": { path: [{ deviceId: "sb1-SENTINEL-ID", connector: "9" }], label: "Keys" } } });
    f.sheets[0]!.assignments.byPlan["plan-week"] = { variantId: "var-week" };
    h.plan.planId = "plan-week";
    h.plan.planDates = "November 15, 2026";
    h.hear("stage:state-changed");
    await h.publisher.settle();
    const plot = JSON.parse((await visit(h.page, s1, "plot/p-0")).body) as PublishedPlot;
    assert.deepEqual(plot.items.find((it) => it.id === "c-sb1")!.patch!.channels.map((c) => c.path), ["SB-1/A1", "SB-1/A2", "SB-1/9"]);
  });

  test("a patch whose overrides and plan entries are not objects still publishes, and republishes, the channels it can read", async (t) => {
    const { h, s1 } = await twoVenues();
    const f = h.patch.file! as unknown as { sheets: Record<string, unknown>[] };
    // What POST /api/patch lets through: it checks only that `sheets` is a list.
    f.sheets[0]!.variants = [
      { id: "var-week", name: "Week", overrides: { "rack-SENTINEL-ID:in:9": null, "rack-SENTINEL-ID:in:3": { label: "Keys", path: [{ deviceId: "sb1-SENTINEL-ID", connector: "9" }] }, odd: "text" } },
      { id: "var-null", name: "Null", overrides: null },
    ];
    f.sheets[0]!.assignments = { byServiceType: { "st-1": "var-null" }, byPlan: { "plan-week": { variantId: "var-week", tweaks: { "rack-SENTINEL-ID:in:8": null, odd: 7 } }, "plan-null": null } };
    h.plan.planId = "plan-week";
    h.plan.serviceTypeId = "st-1";
    const errors = captureConsole(t, "error");
    h.hear("stage:state-changed");
    await h.publisher.settle();
    const now = await h.publisher.publishNow("v-1");
    assert.equal(now.ok, true, now.ok ? "" : now.error);
    assert.deepEqual(errors, [], "publishing threw on the malformed patch");
    const plot = JSON.parse((await visit(h.page, s1, "plot/p-0")).body) as PublishedPlot;
    assert.deepEqual(plot.items.find((it) => it.id === "c-sb1")!.patch!.channels.map((c) => c.path), ["SB-1/A1", "SB-1/A2", "SB-1/9"]);
    // A plan whose entry is null, under a service type whose variant has no overrides: the default patch.
    h.plan.planId = "plan-null";
    h.hear("stage:state-changed");
    await h.publisher.settle();
    assert.deepEqual(errors, []);
    const after = JSON.parse((await visit(h.page, s1, "plot/p-0")).body) as PublishedPlot;
    assert.deepEqual(after.items.find((it) => it.id === "c-sb1")!.patch!.channels.map((c) => c.path), ["SB-1/A1", "SB-1/A2"]);
  });

  test("an unreadable patch publishes linked points unlinked with their last names, said once on [stageplots]", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    let h: Harness;
    let s1: string;
    ({ h, s1 } = await twoVenues());
    h.patch.file = null;
    h.hear("patch:updated");
    h.hear("patch:updated");
    await h.publisher.settle();
    await h.edit((d) => ({ ...d, plots: d.plots.map((p) => (p.id === "p-0" ? { ...p, name: "Renamed", version: p.version + 1 } : p)) }));
    await h.publisher.settle();
    const plot = JSON.parse((await visit(h.page, s1, "plot/p-0")).body) as PublishedPlot;
    const sb1 = plot.items.find((it) => it.id === "c-sb1")!;
    assert.deepEqual([sb1.label, sb1.color, sb1.patch], ["Old SB", null, undefined]);
    const ours = lines.filter((l) => l.startsWith("[stageplots]"));
    assert.equal(ours.filter((l) => l.includes("could not read the patch sheet")).length, 1, ours.join(" / "));
    assert.ok(
      ours.some((l) => l.includes('"Main room" · "Plot 0": 2 connection points published unlinked') && l.includes('"Old SB" (the patch sheet cannot be read)')),
      ours.join(" / "),
    );
  });

  test("a device removed from the patch is published with its last name, and said on [stageplots]", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    await twoVenues();
    assert.ok(lines.some((l) => l.startsWith("[stageplots]") && l.includes('"Lost box" (its patch device is gone)')), lines.join(" / "));
  });
});

describe("a patch that could not be read, read again", () => {
  const link = (deviceId: string, lastName: string) => ({ sheetId: "main", deviceId, lastName, lastColor: null });
  const patchFile = (): PatchFile => ({
    updatedAt: "",
    sheets: [
      {
        id: "main",
        name: "Main patch",
        kind: "analog",
        devices: [
          { id: "rack", name: "Rack A", kind: "rack", inputs: 8, outputs: 0 },
          { id: "sb1", name: "SB-1", kind: "snake", inputs: 8, outputs: 0, color: "#0091ff" },
        ],
        endpoints: [{ rackId: "rack", dir: "in", index: 1, consoleChannel: "1", label: "Kick In", path: [{ deviceId: "sb1", connector: "1" }] }],
        variants: [],
        assignments: { byServiceType: {}, byPlan: {} },
      },
    ],
  });
  const linkedDoc = () => venueDoc(1, 1, () => [item("c-sb1", { type: "conn", label: "Old SB", patchLink: link("sb1", "Old SB") })]);
  const sb1 = async (h: Harness) => {
    const secret = (await h.venue()).publish!.secret;
    return (JSON.parse((await visit(h.page, secret, "plot/p-0")).body) as PublishedPlot).items.find((it) => it.id === "c-sb1")!;
  };
  const RETRY = { firstMs: 20, maxMs: 80 };

  test("is retried on a backoff with no event at all; once it reads, said once, and the venue that links it is sent again", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const h = await harness(linkedDoc(), { patchRetry: RETRY });
    // The retry is armed by the first failed read, inside publish(), so the clock is mocked from here.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      h.patch.file = null;
      assert.ok((await h.publisher.publish("v-1")).ok);
      await h.publisher.settle();
      assert.equal((await sb1(h)).patch, undefined);
      // Fails a few times on the backoff (20, 40, 80 ms), then reads: nothing is saved or broadcast.
      for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(80);
        await new Promise((r) => setImmediate(r)); // the read's failure re-arms the next wait
      }
      h.patch.file = patchFile();
      t.mock.timers.tick(80);
      await until(async () => (await sb1(h)).patch !== undefined, "the page to follow the patch again");
      const healed = await sb1(h);
      assert.deepEqual([healed.label, healed.patch?.channels.map((c) => c.path)], ["SB-1", ["SB-1/1"]]);
      const ours = lines.filter((l) => l.startsWith("[stageplots]"));
      assert.equal(ours.filter((l) => l.includes("could not read the patch sheet")).length, 1, ours.join(" / "));
      assert.equal(ours.filter((l) => l.includes("the patch sheet can be read again")).length, 1, ours.join(" / "));
    } finally {
      t.mock.timers.reset();
    }
  });

  test("a start that reads the patch sends the venues that link it again, so a page published unlinked before it follows", async () => {
    const h = await harness(linkedDoc());
    h.patch.file = null;
    assert.ok((await h.publisher.publish("v-1")).ok);
    await h.publisher.settle();
    await h.publisher.stop();
    assert.equal((await sb1(h)).patch, undefined);
    const origin = parsePublishUrl(h.page.origin);
    assert.ok(origin.ok);
    const restarted = new StagePlotsPublisher({
      target: async () => ({ ok: true, origin: origin.origin, token: TOKEN }),
      store: stageplotsStore,
      image: async (k) => h.images.get(k) ?? null,
      plan: () => h.plan,
      patch: async () => patchFile(),
      timeZone: () => "America/Chicago",
      onSaved: () => undefined,
      debounceMs: 30,
    });
    try {
      restarted.start();
      await until(async () => (await sb1(h)).patch !== undefined, "the restarted publisher to send the linked venue");
    } finally {
      await restarted.stop();
    }
  });
});
