// The Mic slots page, rendered over a small stand-in for the server.
//
// What is under test is what an operator can be misled by: a move that lands in
// the wrong column, a spacer that stacks, a Save all that leaves a board out, a
// recalled layout that reaches a screen before Save all, a delete that does not
// repoint its screens. The moves are board-model.test.ts as functions; here the
// same moves go through the rendered page, by the pointer (through dnd-kit) and
// by the keyboard.
//
// jsdom lays nothing out, so every rect is empty and dnd-kit has nothing to hit
// against. `placeRects` gives each column, card, gap and stack zone a rect from
// the DOM's own structure, which is all a drop needs.
//
// NOT unit-tested here, and driven in a browser instead: the drop-zone geometry
// against the real columns, the accent ring and the preview's shape (jsdom loads
// no stylesheet), and the drag ghost.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects a
// live jsdom element when an assertion fails, and that does not terminate in any
// useful time. Every assertion is on a string or a boolean.

import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply, type FakeRequest } from "../../../main/services/fixtures/fake-network.js";
import { eventually, installRenderDom, isPlumbing, mountInAct, settle as sharedSettle, resetClientCaches } from "../../test-dom.js";
import { idleReads } from "../../test-fixtures/idle-reads.js";

const teardown = installRenderDom();

// A stage-state frame delivered the way the server sends one: api.ts subscribes
// with addEventListener(channel, handler), so this stub keeps the handlers.
const sseHandlers = new Map<string, Set<(e: { data: string }) => void>>();
(globalThis as unknown as { EventSource: unknown }).EventSource = class {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 1;
  onopen: unknown = null;
  onerror: unknown = null;
  onmessage: unknown = null;
  addEventListener(channel: string, handler: (e: { data: string }) => void): void {
    sseHandlers.set(channel, (sseHandlers.get(channel) ?? new Set()).add(handler));
  }
  removeEventListener(channel: string, handler: (e: { data: string }) => void): void {
    sseHandlers.get(channel)?.delete(handler);
  }
  close(): void {}
};
function emit(channel: string, payload: unknown): void {
  for (const h of [...(sseHandlers.get(channel) ?? [])]) h({ data: JSON.stringify(payload) });
}

const BOARDS = () =>
  [
    { id: "b-left", name: "Left wall", columnWidthIn: null, createdAt: "", shownOn: [{ kind: "view", id: "v-left", name: "Left Display", viewId: "v-left" }] },
    { id: "b-right", name: "Right wall", columnWidthIn: null, createdAt: "", shownOn: [{ kind: "view", id: "v-right", name: "Right Display", viewId: "v-right" }] },
  ] as unknown as SlotBoardDTO[];

const slot = (id: string, over: Partial<Slot> = {}): Slot =>
  ({
    id,
    channel: id.toUpperCase(),
    order: 0,
    link: { kind: "pco", matchBy: "position", positions: [{ name: `Pos ${id}` }] },
    deviceBinding: null,
    device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
    ...over,
  }) as Slot;

/** "a | b+c | ~s" to slots, as the model test writes them. */
function board(spec: string): Slot[] {
  const out: Slot[] = [];
  for (const col of spec.split("|").map((c) => c.trim())) {
    col.split("+").forEach((raw, i) => {
      const spacer = raw.startsWith("~");
      const id = spacer ? raw.slice(1) : raw;
      out.push(
        slot(id, {
          order: out.length,
          ...(spacer ? { link: { kind: "spacer" }, widthIn: 2 } : {}),
          ...(i > 0 ? { stackWithPrevious: true } : {}),
        } as Partial<Slot>),
      );
    });
  }
  return out;
}

let layouts: Record<string, Slot[]> = {};
/** A plan's own layout per board, returned when the target names a plan. */
let overrides: Record<string, Slot[]> = {};
let boards: SlotBoardDTO[] = [];
let presets: SlotPreset[] = [];
/** What the resolver adds to a slot, by id: a person and their prep. */
let resolvedExtras: Record<string, Partial<Slot>> = {};
let checkPrepNobody: { tagCount: number } | null = null;
let checkNoCapsule: { boardId: string; boardName: string; slotId: string; name: string }[] = [];
let planId: string | null = null;
let failSave: string | null = null;
/** Layouts of a service type other than the one being edited, "board|type". */
let typeLayouts: Record<string, Slot[]> = {};
/** What the switcher lists: the copy dialogs read their service types and plans from it. */
let upcomingPlans: unknown[] = [];
/** Requests whose "METHOD path-suffix" is in here answer 500. */
let failing = new Set<string>();
/** What the screens' views carry: the left screen's own display width. */
let leftDisplayWidth: number | null = null;
/** Boards deleted from another tab: the list drops them and saving one is a 404. */
let goneBoards = new Set<string>();
/** Each board's saved revision, "board|default" or "board|plan"; a save carrying an older one is a 409. */
let revs: Record<string, number> = {};
const revOf = (boardId: string, side: "default" | "plan") => `r${revs[`${boardId}|${side}`] ?? 0}`;
/** Set: GET /api/integrations/wireless/channels fails. */
let failChannels = false;
/** What GET /api/integrations/wireless/statuses answers. */
let wirelessStatuses: unknown[] = [];
/** What GET /api/integrations/wireless/chargers answers. */
let chargerBays: unknown[] = [];
/** While set, Save all answers only once it resolves. */
let holdSave: Promise<void> | null = null;
/** While set, Save all WRITES (the revisions move) and then answers only once it resolves:
 *  the server's boards:changed frame can reach the page before the answer does. */
let holdAfterWrite: Promise<void> | null = null;
/** While set, a board PATCH answers (with the list as it was when the write arrived) only once it resolves. */
let holdBoardWrite: Promise<void> | null = null;
/** While set, the next read of the saved layouts answers (with the bank as it was when it arrived) only once it resolves. */
let holdPresetsRead: Promise<void> | null = null;
/** The reason GET /api/presets answers 500 with, while set. */
let failPresetsRead: string | null = null;
/** How the next saved-layout reorders go, in order, once `until` resolves: refused, written then, or written at once and answered then. */
let nextReorder: { late: "refused" | "written" | "answered"; until: Promise<void> }[] = [];
/** While set, a copy, revert or promote answers only once it resolves. */
let holdBoardAction: Promise<void> | null = null;
/** A custom view with two slots widgets on Left wall, and its layout revision. */
let withWidgets = false;
/** What a width write to a screen's view answers, when a test sends something other than the state. */
let viewWriteAnswer: unknown = null;
let padRev = 0;
let padLayout: unknown = null;
const PAD_LAYOUT = () => ({
  version: 1,
  canvas: { width: 1920, height: 1080 },
  objects: [
    { id: "g-1", x: 0, y: 0, w: 0.5, h: 1, z: 0, config: { type: "slots-grid", boardId: "b-left" } },
    { id: "g-2", x: 0.5, y: 0, w: 0.5, h: 1, z: 1, config: { type: "slots-grid", boardId: "b-left" } },
  ],
});

const STATE = () =>
  ({
    appName: "Stage",
    serviceTypeId: "st-1",
    serviceTypeName: "Weekend",
    planId,
    planDates: "September 13, 2026",
    timezone: "UTC",
    slotsByView: {},
    slotsByLayoutObject: {},
    chargerBays: [],
    views: [
      { id: "v-left", name: "Left Display", kind: "slots", boardId: "b-left", createdAt: "", ...(leftDisplayWidth ? { slotsLayout: { displayWidthIn: leftDisplayWidth } } : {}) },
      { id: "v-right", name: "Right Display", kind: "slots", boardId: "b-right", createdAt: "" },
      // No `layoutRev` until its first save, as the server sends a view never saved.
      ...(withWidgets ? [{ id: "v-pad", name: "Stage Pad", kind: "custom", createdAt: "", ...(padRev ? { layoutRev: padRev } : {}), layout: padLayout ?? PAD_LAYOUT() }] : []),
    ],
  }) as unknown as StageState;

/** What one board's targets read answers: its layouts, as the server holds them. */
const targetsOf = (req: FakeRequest) => {
  const boardId = req.path.split("/")[3]!;
  const planId = req.query.get("planId");
  const typeId = req.query.get("serviceTypeId");
  return {
    scope: "board",
    key: boardId,
    boardId,
    serviceTypeId: "st-1",
    serviceTypeName: "Weekend",
    planId,
    planDates: "September 13, 2026",
    planSortDate: planId ? "2026-09-13T14:00:00Z" : null,
    defaultSlots: (typeId === "st-1" ? layouts[boardId] : typeLayouts[`${boardId}|${typeId}`]) ?? [],
    overrideSlots: planId ? (overrides[boardId] ?? null) : null,
    defaultRev: revOf(boardId, "default"),
    overrideRev: revOf(boardId, "plan"),
  };
};
const checkOf = () => ({ serviceTypeId: "st-1", planId, roster: "none", unplaced: [], noPosition: [], noCapsule: checkNoCapsule, ...(checkPrepNobody ? { prepTagsNobody: checkPrepNobody } : {}) });
const boardWrite = async () => {
  if (holdBoardAction) await holdBoardAction;
  return STATE();
};

const idle = idleReads("GET /api/integrations/wireless/channels");
const routes: Record<string, (req: FakeRequest) => unknown> = {
  "GET /api/state": () => STATE(),
  "GET /api/boards": () => boards.filter((b) => !goneBoards.has(b.id)),
  "GET /api/boards/:id/targets?serviceTypeId": targetsOf,
  "GET /api/boards/:id/targets?planId&serviceTypeId": targetsOf,
  "GET /api/boards/check?serviceTypeId": checkOf,
  "GET /api/boards/check?planId&serviceTypeId": checkOf,
  "GET /api/plans/upcoming?days": () => ({ plans: upcomingPlans, cacheAgeMs: 0 }),
  "GET /api/presets": async () => {
    if (failPresetsRead) return reply(500, { error: failPresetsRead });
    const held = holdPresetsRead;
    holdPresetsRead = null;
    const snapshot = presets; // what the server held when the read arrived
    if (held) await held;
    return snapshot;
  },
  "POST /api/presets/import": (req) => {
    const sent = req.body as { name: string; slots: Slot[]; boardId?: string };
    presets = [...presets, { id: `p-${presets.length + 1}`, name: sent.name, slots: sent.slots, createdAt: "2026-09-20T00:00:00Z", ...(sent.boardId ? { boardId: sent.boardId } : {}) }];
    return presets;
  },
  "POST /api/presets/reorder": async (req) => {
    const held = nextReorder.shift();
    if (held?.late === "refused") {
      await held.until;
      return reply(500, { error: "the stub refused this reorder" });
    }
    if (held?.late === "written") await held.until;
    const ids = (req.body as { ids: string[] }).ids;
    presets = ids.map((id) => presets.find((x) => x.id === id)!).filter(Boolean);
    const answer = presets;
    if (held?.late === "answered") await held.until;
    return answer;
  },
  "PATCH /api/presets/:id": (req) => {
    const id = req.path.split("/")[3];
    presets = presets.map((x) => (x.id === id ? { ...x, ...(req.body as Partial<SlotPreset>) } : x));
    return presets;
  },
  "GET /api/integrations/wireless/channels": () => (failChannels ? reply(503, { error: "restarting" }) : idle["GET /api/integrations/wireless/channels"]),
  "GET /api/integrations/wireless/statuses": () => wirelessStatuses,
  "GET /api/integrations/wireless/chargers": () => chargerBays,
  "POST /api/views/resolve-slots": (req) =>
    failing.has("resolve")
      ? reply(500, { error: "the roster could not be read" })
      : { slots: (req.body as { slots: Slot[] }).slots.map((x) => ({ ...x, ...(resolvedExtras[x.id] ?? {}) })), roster: "none" },
  "POST /api/boards/slots": async (req) => {
    if (holdSave) await holdSave;
    const asked = ((req.body as { boards?: unknown[] }).boards ?? []) as { boardId: string; rev?: string; target?: { kind: string } }[];
    const dead = asked.find((b) => goneBoards.has(b.boardId));
    const side = (b: { target?: { kind: string } }) => (b.target?.kind === "plan" ? "plan" : "default");
    // As the server does: every stale board is listed, not the first.
    const stale = asked.filter((b) => b.rev !== undefined && b.rev !== revOf(b.boardId, side(b)));
    if (stale.length > 0) {
      const names = stale.map((b) => `"${boards.find((x) => x.id === b.boardId)?.name}"`).join(", ");
      return reply(409, {
        error: stale.length === 1 ? `Board ${names}: It was changed elsewhere since this page read it. Nothing was saved.` : `Boards ${names}: They were changed elsewhere since this page read them. Nothing was saved.`,
        code: "boards-changed",
        boards: stale.map((b) => ({ boardId: b.boardId, name: boards.find((x) => x.id === b.boardId)?.name, target: `${side(b)}:st-1` })),
      });
    }
    if (dead) return reply(404, { error: `Board "${dead.boardId}": There is no board ${dead.boardId}.` });
    if (failSave) return reply(400, { error: failSave });
    for (const b of asked) revs[`${b.boardId}|${side(b)}`] = (revs[`${b.boardId}|${side(b)}`] ?? 0) + 1;
    if (holdAfterWrite) await holdAfterWrite;
    return STATE();
  },
  "POST /api/boards": () => reply(201, { id: "b-new", boards }),
  "DELETE /api/boards/:id": () => STATE(),
  "POST /api/boards/:id/copy-from": boardWrite,
  "POST /api/boards/:id/promote": boardWrite,
  "DELETE /api/boards/:id/override/:planId": boardWrite,
  "POST /api/boards/:id/duplicate": () => {
    boards = [...boards, { id: "b-copy", name: "Left wall copy", columnWidthIn: null, createdAt: "", shownOn: [] } as unknown as SlotBoardDTO];
    return reply(201, { id: "b-copy", boards });
  },
  "PATCH /api/boards/:id": async (req) => {
    const id = req.path.split("/")[3];
    const answer = boards.map((b) => (b.id === id ? { ...b, ...(req.body as object) } : { ...b }));
    if (holdBoardWrite) await holdBoardWrite;
    return answer;
  },
  "PATCH /api/views/:id": (req) => {
    if (req.path !== "/api/views/v-pad") return viewWriteAnswer ?? STATE();
    const sent = req.body as { layout: unknown; layoutRev?: number };
    if (sent.layoutRev !== undefined && sent.layoutRev !== padRev) return reply(409, { error: "The layout was changed elsewhere." });
    padRev++;
    padLayout = sent.layout;
    return STATE();
  },
};
/** A route answers 500 while the test has it in `failing`, matched on the end of "METHOD path". */
const net = fakeNetwork(
  Object.fromEntries(
    Object.entries(routes).map(([key, answer]) => [
      key,
      (req: FakeRequest) => ([...failing].some((f) => `${req.method} ${req.path}`.endsWith(f)) ? reply(500, { error: "the stub was told to fail" }) : answer(req)),
    ]),
  ),
);
/** What the page asked of the server, in order, as the page's tests read it: its own requests, not its live-update plumbing. */
const requests = () => net.requests.filter((r) => !isPlumbing(r.url)).map((r) => ({ url: r.url, method: r.method, body: typeof r.init?.body === "string" ? r.init.body : null }));

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { client, cleanup, render, act, fireEvent, screen, within } = await appProviders();
const React = (await import("react")).default;
const { MicSlotsPage } = await import("./mic-slots-page.js");
const { registerTargetGuard, __setEditingTargetForTests } = await import("../../settings/sections/editing-target.js");
const { PageActionsProvider, PageActionsSlot } = await import("../page-actions.js");

const settle = () => sharedSettle({ turns: 8 });

async function mount() {
  await mountInAct(render, React.createElement(MicSlotsPage, null));
  await settle();
}

beforeEach(async () => {
  await resetClientCaches();
  __setEditingTargetForTests(null);
  registerTargetGuard("mic-slots", null);
  boards = BOARDS();
  layouts = { "b-left": board("a | b+c | ~s | d"), "b-right": board("x | y") };
  overrides = {};
  typeLayouts = {};
  upcomingPlans = [];
  failing = new Set();
  leftDisplayWidth = null;
  goneBoards = new Set();
  revs = {};
  holdSave = null;
  holdAfterWrite = null;
  holdBoardWrite = null;
  holdBoardAction = null;
  nextReorder = [];
  holdPresetsRead = null;
  failPresetsRead = null;
  failChannels = false;
  wirelessStatuses = [];
  chargerBays = [];
  withWidgets = false;
  padRev = 0;
  viewWriteAnswer = null;
  padLayout = null;
  presets = [];
  resolvedExtras = {};
  checkNoCapsule = [];
  checkPrepNobody = null;
  planId = null;
  net.requests.length = 0;
  failSave = null;
  window.history.replaceState(null, "", "/mic-slots");
});
after(async () => {
  __setEditingTargetForTests(null);
  await settle();
  teardown();
});

// ── reading the page back ───────────────────────────────────────────────────

const section = (id: string) => document.querySelector(`[data-board-id="${id}"]`) as HTMLElement;
const card = (id: string) => document.querySelector(`[data-mic-slot="${id}"]`) as HTMLElement;

/** A board as the model test writes it: columns by "|", a stack by "+", a spacer "~". */
function shape(boardId: string): string {
  const cols = new Map<Element, string[]>();
  for (const el of section(boardId).querySelectorAll("[data-mic-slot], [data-mic-spacer]")) {
    const col = el.hasAttribute("data-mic-spacer") ? el.parentElement! : el.parentElement!.parentElement!;
    const label = el.hasAttribute("data-mic-spacer") ? `~${el.getAttribute("data-mic-spacer")}` : el.getAttribute("data-mic-slot")!;
    cols.set(col, [...(cols.get(col) ?? []), label]);
  }
  return [...cols.values()].map((c) => c.join("+")).join(" | ");
}

const unsaved = () => !!document.querySelector("[data-mic-unsaved]");
const posts = (suffix: string) => requests().filter((r) => r.method === "POST" && new URL(r.url, "http://x").pathname === suffix);

// ── dnd-kit under jsdom ─────────────────────────────────────────────────────

const rects = new WeakMap<Element, { x: number; y: number; w: number; h: number }>();
const realRect = Element.prototype.getBoundingClientRect;
function install() {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const r = rects.get(this);
    if (!r) return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} } as DOMRect;
    return { x: r.x, y: r.y, left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h, width: r.w, height: r.h, toJSON() {} } as DOMRect;
  };
}
function uninstall() {
  Element.prototype.getBoundingClientRect = realRect;
}

/** Rects from the DOM's structure: boards stacked 1000px apart, a column every
 *  110px, a card every 100px down a column, a 10px gap strip on each boundary. */
function placeRects() {
  document.querySelectorAll("[data-board-id]").forEach((sec, bi) => {
    const y0 = bi * 1000;
    const cols = new Map<Element, Element[]>();
    sec.querySelectorAll("[data-mic-slot], [data-mic-spacer]").forEach((el) => {
      const col = el.hasAttribute("data-mic-spacer") ? el.parentElement! : el.parentElement!.parentElement!;
      cols.set(col, [...(cols.get(col) ?? []), el]);
    });
    let x = 0;
    for (const [col, els] of cols) {
      rects.set(col, { x, y: y0, w: 100, h: 400 });
      const bar = col.querySelector("[data-mic-column-bar]");
      if (bar) rects.set(bar, { x, y: y0, w: 100, h: 12 });
      els.forEach((el, i) => {
        const r = { x, y: y0 + 20 + i * 100, w: 100, h: 90 };
        rects.set(el, r);
        const zone = el.querySelector("[data-mic-stack]");
        if (zone) rects.set(zone, { x: r.x, y: r.y + 45, w: 100, h: 45 });
      });
      x += 110;
    }
    sec.querySelectorAll("[data-mic-gap]").forEach((g, gi) => {
      rects.set(g, { x: gi * 110 - 15, y: y0, w: 10, h: 400 });
    });
  });
}
const centre = (el: Element) => {
  const r = rects.get(el)!;
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
};

/** Press on `source`, carry it to `target`, let go. */
async function drag(source: Element, target: Element) {
  install();
  try {
    placeRects();
    const s = centre(source);
    const t = centre(target);
    await act(async () => {
      fireEvent.mouseDown(source, { button: 0, clientX: s.x, clientY: s.y });
      fireEvent.mouseMove(document, { clientX: s.x + 8, clientY: s.y + 8 });
    });
    await settle();
    await act(async () => {
      fireEvent.mouseMove(document, { clientX: t.x, clientY: t.y });
    });
    await settle();
    await act(async () => {
      fireEvent.mouseUp(document, { clientX: t.x, clientY: t.y });
    });
    await settle();
  } finally {
    uninstall();
  }
}
const gap = (boardId: string, index: number) => document.querySelector(`[data-mic-gap="${boardId}:${index}"]`)!;
const stackZone = (slotId: string) => document.querySelector(`[data-mic-stack="${slotId}"]`)!;
const bar = (leadId: string) => document.querySelector(`[data-mic-column-bar="${leadId}"]`)!;
const spacerEl = (id: string) => document.querySelector(`[data-mic-spacer="${id}"]`)!;

const key = async (el: Element, k: string, shift = false) => {
  await act(async () => {
    fireEvent.keyDown(el, { key: k, shiftKey: shift });
  });
  await settle();
};
const click = async (el: Element) => {
  await act(async () => {
    fireEvent.click(el);
  });
  await settle();
};
const openMenu = async (el: Element) => {
  await act(async () => {
    fireEvent.pointerDown(el, { button: 0, ctrlKey: false });
    fireEvent.click(el);
    await settle();
  });
};
const choose = async (el: Element) => {
  await act(async () => {
    fireEvent.pointerDown(el, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(el, { button: 0, ctrlKey: false });
    fireEvent.click(el);
    await settle();
  });
};

// ── the page ────────────────────────────────────────────────────────────────

describe("the page", () => {
  test("is one section per board, drawn with the real slot cards", async () => {
    await mount();
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
    assert.equal(shape("b-right"), "x | y");
    assert.ok(screen.getByRole("heading", { name: "Left wall" }));
    assert.ok(screen.getByRole("heading", { name: "Right wall" }));
    assert.ok(screen.getByRole("button", { name: "New board" }));
  });

  test("a deep link selects and marks its board", async () => {
    window.history.replaceState(null, "", "/mic-slots?board=b-right");
    await mount();
    assert.equal(section("b-right").getAttribute("data-active"), "true");
    assert.equal(section("b-left").getAttribute("data-active"), null);
    assert.equal(card("x").getAttribute("data-selected"), "true", "the board's first slot is selected, so the inspector has something to show");
  });
});

describe("dragging with the pointer", () => {
  test("a card dropped in a gap becomes its own column there", async () => {
    await mount();
    await drag(card("d"), gap("b-left", 1));
    assert.equal(shape("b-left"), "a | d | b+c | ~s");
    assert.ok(unsaved());
  });

  test("a card dropped on another card's lower half stacks below it", async () => {
    await mount();
    await drag(card("d"), stackZone("a"));
    assert.equal(shape("b-left"), "a+d | b+c | ~s");
  });

  test("a card dragged out of a stack unstacks", async () => {
    await mount();
    await drag(card("c"), gap("b-left", 0));
    assert.equal(shape("b-left"), "c | a | b | ~s | d");
  });

  test("the bar on a column drags the whole stack", async () => {
    await mount();
    await drag(bar("b"), gap("b-left", 0));
    assert.equal(shape("b-left"), "b+c | a | ~s | d");
  });

  test("a card moves from one board to the other", async () => {
    await mount();
    await drag(card("d"), gap("b-right", 1));
    assert.equal(shape("b-left"), "a | b+c | ~s");
    assert.equal(shape("b-right"), "x | d | y");
  });

  test("a card stacks onto a card of the other board", async () => {
    await mount();
    await drag(card("a"), stackZone("x"));
    assert.equal(shape("b-right"), "x+a | y");
    assert.equal(shape("b-left"), "b+c | ~s | d");
  });

  test("a spacer never stacks", async () => {
    await mount();
    await drag(spacerEl("s"), stackZone("a"));
    assert.equal(shape("b-left"), "a | b+c | ~s | d", "a spacer dropped on a card must leave the board as it was");
    assert.ok(!unsaved(), "and a drop that changed nothing is not an unsaved change");
  });

  test("a spacer moves like a column", async () => {
    await mount();
    await drag(spacerEl("s"), gap("b-left", 0));
    assert.equal(shape("b-left"), "~s | a | b+c | d");
  });

  test("only the zone under the pointer is labelled, and it is opaque over the name", async () => {
    // Every zone covers its card's name band while a drag is on. A label in each
    // one printed "Stack below" over every name on the board at once.
    await mount();
    install();
    placeRects();
    const s = centre(card("d"));
    await act(async () => {
      fireEvent.mouseDown(card("d"), { button: 0, clientX: s.x, clientY: s.y });
      fireEvent.mouseMove(document, { clientX: s.x + 8, clientY: s.y + 8 });
    });
    await settle();
    const labels = () => [...document.querySelectorAll("[data-mic-stack]")].filter((z) => /stack below/i.test(z.textContent ?? "")).length;
    const g = centre(gap("b-left", 1));
    await act(async () => {
      fireEvent.mouseMove(document, { clientX: g.x, clientY: g.y });
    });
    await settle();
    assert.equal(labels(), 0, "a zone the pointer is not over must not print over a card's name");
    const z = centre(stackZone("a"));
    await act(async () => {
      fireEvent.mouseMove(document, { clientX: z.x, clientY: z.y });
    });
    await settle();
    assert.equal(labels(), 1);
    const label = stackZone("a").querySelector("[data-mic-stack-label]");
    assert.ok(label);
    assert.match((stackZone("a") as HTMLElement).style.background, /color-mix/);
    // A column is narrow enough that both wrap to two lines; uncentred, each
    // wrapped line sits against the left edge.
    assert.ok(label.classList.contains("text-center"), "the stack label's wrapped lines must be centred");
    const chip = document.querySelector("[data-mic-drag-label]");
    assert.ok(chip, "the dragged slot's name chip must be showing");
    assert.ok(chip.classList.contains("text-center"), "the dragged name's wrapped lines must be centred");
    await act(async () => {
      fireEvent.mouseUp(document, { clientX: z.x, clientY: z.y });
    });
    uninstall();
    await settle();
  });

  test("a drop that lands on nothing changes nothing", async () => {
    await mount();
    install();
    placeRects();
    const s = centre(card("a"));
    await act(async () => {
      fireEvent.mouseDown(card("a"), { button: 0, clientX: s.x, clientY: s.y });
      fireEvent.mouseMove(document, { clientX: s.x + 8, clientY: s.y + 8 });
    });
    await act(async () => {
      fireEvent.mouseMove(document, { clientX: 9000, clientY: 9000 });
      fireEvent.mouseUp(document, { clientX: 9000, clientY: 9000 });
    });
    uninstall();
    await settle();
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
    assert.ok(!unsaved());
  });
});

describe("the keyboard", () => {
  test("Shift+Down skips a spacer to the column beyond it", async () => {
    await mount();
    await key(card("d"), "ArrowDown", true);
    assert.equal(shape("b-left"), "a | b+c+d | ~s");
  });

  test("Shift+Down on a card with a plain left neighbour stacks it", async () => {
    layouts["b-left"] = board("a | b | c");
    await mount();
    await key(card("b"), "ArrowDown", true);
    assert.equal(shape("b-left"), "a+b | c");
    await key(card("b"), "ArrowUp", true);
    assert.equal(shape("b-left"), "a | b | c");
  });

  test("a card moved by keyboard keeps focus, so the next key press still reaches it", async () => {
    // Stacking puts the card in another column, which is a new element; without the
    // refocus the browser drops focus to the page and a second Shift+Up goes nowhere.
    layouts["b-left"] = board("a | b | c");
    await mount();
    act(() => { card("b").focus(); });
    await key(card("b"), "ArrowDown", true);
    assert.equal(shape("b-left"), "a+b | c");
    assert.ok(document.activeElement === card("b"), "focus is on the card that moved");
    await key(document.activeElement!, "ArrowUp", true);
    assert.equal(shape("b-left"), "a | b | c");
  });

  test("the arrow keys move a column, and Delete removes a card", async () => {
    layouts["b-left"] = board("a | b | c");
    await mount();
    await key(card("b"), "ArrowRight");
    assert.equal(shape("b-left"), "a | c | b");
    await key(card("b"), "Delete");
    assert.equal(shape("b-left"), "a | c");
  });
});

describe("Save all", () => {
  test("sends every board with unsaved work in one request, and nothing else", async () => {
    await mount();
    const addButtons = screen.getAllByRole("button", { name: "Slot" });
    await click(addButtons[0]!);
    await click(addButtons[1]!);
    await click(screen.getByRole("button", { name: "Save all" }));
    const saves = posts("/api/boards/slots");
    assert.equal(saves.length, 1, "one request");
    const sent = JSON.parse(saves[0]!.body!) as { boards: { boardId: string; slots: Slot[]; target: unknown }[] };
    assert.deepEqual(sent.boards.map((b) => b.boardId).sort(), ["b-left", "b-right"]);
    assert.equal(sent.boards.find((b) => b.boardId === "b-left")!.slots.length, 6, "five slots and a spacer, plus the new one");
    assert.deepEqual(sent.boards[0]!.target, { kind: "default", serviceTypeId: "st-1" });
    assert.ok(!unsaved(), "saved");
  });

  test("+ Slot and + Spacer work with no crypto.randomUUID, as over plain HTTP", async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
    try {
      await mount();
      await click(within(section("b-right")).getByRole("button", { name: "Slot" }));
      await click(within(section("b-right")).getByRole("button", { name: "Spacer" }));
      assert.equal(section("b-right").querySelectorAll("[data-mic-slot]").length, 3, "a third slot");
      assert.equal(section("b-right").querySelectorAll("[data-mic-spacer]").length, 1, "and a spacer");
    } finally {
      if (real) Object.defineProperty(globalThis.crypto, "randomUUID", real);
      else delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
    }
  });

  test("a board nobody touched is not in it", async () => {
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await click(screen.getByRole("button", { name: "Save all" }));
    const sent = JSON.parse(posts("/api/boards/slots")[0]!.body!) as { boards: { boardId: string }[] };
    assert.deepEqual(sent.boards.map((b) => b.boardId), ["b-left"]);
  });

  test("a refusal keeps the work and names the board that failed", async () => {
    await mount();
    failSave = 'Board "Right wall": body.slots must be a list of slots';
    await click(screen.getAllByRole("button", { name: "Slot" })[1]!);
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.ok(unsaved(), "nothing was saved, so the edit is still there");
    assert.ok(within(section("b-right")).getByRole("alert").textContent!.includes("Right wall"), "the failure is on the board it names");
    assert.equal(section("b-left").querySelector("[role=alert]"), null, "and not on the other");
  });

  test("with nothing changed it is off", async () => {
    await mount();
    assert.equal((screen.getByRole("button", { name: "Save all" }) as HTMLButtonElement).disabled, true);
  });
});

describe("deleting a board", () => {
  test("the dialog asks what its screens show instead, and the delete says so", async () => {
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
    await choose(screen.getByRole("menuitem", { name: "Delete board…" }));
    const dialog = screen.getByRole("dialog");
    assert.ok(within(dialog).getByText(/Right Display/));
    await act(async () => {
      fireEvent.change(within(dialog).getByLabelText("Show instead"), { target: { value: "b-left" } });
    });
    await click(within(dialog).getByRole("button", { name: "Delete board" }));
    const del = requests().find((r) => r.method === "DELETE" && r.url.endsWith("/api/boards/b-right"));
    assert.ok(del, "DELETE /api/boards/b-right");
    assert.deepEqual(JSON.parse(del!.body!), { replacement: "b-left" });
  });

  test("left on Nothing it sends null, not a missing field", async () => {
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
    await choose(screen.getByRole("menuitem", { name: "Delete board…" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete board" }));
    const del = requests().find((r) => r.method === "DELETE" && r.url.endsWith("/api/boards/b-right"));
    assert.deepEqual(JSON.parse(del!.body!), { replacement: null });
  });
});

describe("saved layouts", () => {
  test("recall fills the editor and saves nothing", async () => {
    presets = [{ id: "p1", name: "Easter", slots: board("q | r"), createdAt: "2026-04-02T00:00:00Z", boardId: "b-right" }];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    const writesBefore = requests().filter((r) => r.method !== "GET" && !r.url.includes("resolve-slots")).length;
    await click(screen.getByRole("button", { name: "Recall Easter" }));
    assert.equal(shape("b-right").replace(/slot-[0-9a-f-]+/g, "?"), "? | ?", "the editor holds the recalled layout's two slots");
    assert.ok(unsaved(), "it is an unsaved change");
    const writesAfter = requests().filter((r) => r.method !== "GET" && !r.url.includes("resolve-slots")).length;
    assert.equal(writesAfter, writesBefore, "recalling reaches no screen, and writes nothing");
    assert.equal(posts("/api/boards/slots").length, 0);
  });

  test("recall defaults to the board the layout came from", async () => {
    presets = [{ id: "p1", name: "Easter", slots: board("q"), createdAt: "2026-04-02T00:00:00Z", boardId: "b-right" }];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    assert.ok(screen.getByRole("button", { name: "Recall Easter" }).textContent!.includes("Right wall"));
  });
});

describe("saved layouts that could not be read", () => {
  const popover = () => screen.getByRole("dialog", { name: "Saved layouts" }).textContent ?? "";
  const reads = () => requests().filter((r) => r.method === "GET" && r.url.endsWith("/api/presets")).length;

  test("an empty answer says none yet; a read still out says neither none nor failed", async () => {
    let release!: () => void;
    holdPresetsRead = new Promise<void>((r) => (release = r));
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    assert.doesNotMatch(popover(), /No saved layouts yet|Couldn.t load/, "an unanswered read said none or failed");
    release();
    await settle();
    assert.match(popover(), /No saved layouts yet/);
  });

  test("a failed read says so with the reason, and Retry asks again and lists the layouts", async () => {
    failPresetsRead = "presets store unreadable";
    presets = [{ id: "p1", name: "Easter", slots: board("q"), createdAt: "2026-04-02T00:00:00Z", boardId: "b-right" }];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    assert.match(popover(), /Couldn.t load the saved layouts\./);
    assert.match(popover(), /presets store unreadable/);
    assert.doesNotMatch(popover(), /No saved layouts yet/, "a failed read was called empty");
    const first = reads();
    const failedLines = () => net.logs.filter((l) => l.message.includes("the saved layouts")).length;
    assert.equal(failedLines(), first, "each failed request is one /log line, not one per render");
    failPresetsRead = null;
    await click(screen.getByRole("button", { name: "Retry" }));
    await settle();
    assert.equal(reads(), first + 1, "Retry did not read again");
    assert.ok(screen.getByRole("button", { name: "Recall Easter" }));
    assert.equal(failedLines(), first, "the answered retry added a failure line");
  });
});

describe("a saved layout's name", () => {
  const preset = () => ({ id: "p1", name: "Opening", slots: board("q"), createdAt: "2026-04-02T00:00:00Z", boardId: "b-right" }) as SlotPreset;

  async function rename(typed: string) {
    presets = [preset()];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    await openMenu(screen.getByRole("button", { name: "More for Opening" }));
    await choose(screen.getByRole("menuitem", { name: "Rename" }));
    const field = screen.getByLabelText("Rename Opening") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(field, { target: { value: typed } });
      fireEvent.blur(field);
    });
    await settle();
  }
  const patches = () => requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/presets/p1"));

  test("saves a changed name trimmed on blur", async () => {
    await rename("  Welcome  ");
    assert.deepEqual(patches().map((r) => JSON.parse(r.body!)), [{ name: "Welcome" }]);
  });

  test("an emptied name is put back, not saved as nothing", async () => {
    await rename("   ");
    assert.equal(patches().length, 0);
    assert.ok(screen.getByText("Opening"));
  });

  test("Rename from the menu leaves the caret in the field, so typing needs no click and Enter saves", async () => {
    presets = [preset()];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    const menuTrigger = screen.getByRole("button", { name: "More for Opening" });
    await openMenu(menuTrigger);
    await choose(screen.getByRole("menuitem", { name: "Rename" }));
    const field = screen.getByLabelText("Rename Opening") as HTMLInputElement;
    // Radix hands focus back to the trigger a tick after the menu closes; settle() has let that tick pass.
    assert.ok(document.activeElement === field, "focus is on the name field, not back on the menu's trigger");
    const typedInto = document.activeElement as HTMLInputElement;
    await act(async () => {
      fireEvent.change(typedInto, { target: { value: "Welcome" } });
      fireEvent.keyDown(typedInto, { key: "Enter" });
    });
    await settle();
    assert.deepEqual(patches().map((r) => JSON.parse(r.body!)), [{ name: "Welcome" }]);
    assert.ok(document.activeElement === menuTrigger, "focus did not return to the menu's trigger");
  });

  test("Escape in the field keeps the old name", async () => {
    presets = [preset()];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    await openMenu(screen.getByRole("button", { name: "More for Opening" }));
    await choose(screen.getByRole("menuitem", { name: "Rename" }));
    const typedInto = document.activeElement as HTMLInputElement;
    await act(async () => {
      fireEvent.change(typedInto, { target: { value: "Welcome" } });
      fireEvent.keyDown(typedInto, { key: "Escape" });
    });
    await settle();
    assert.equal(patches().length, 0);
    // The Escape also dismisses the popover the field is in, so open it again to read the name.
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    assert.ok(screen.getByText("Opening"));
  });
});

describe("which side of the plan the page edits", () => {
  const typeButton = () => screen.getByRole("button", { name: /Weekend default/ });
  const planButton = () => screen.getByRole("button", { name: /only/ }) as HTMLButtonElement;

  test("opens on the plan, showing the plan's own layout", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    await mount();
    assert.equal(planButton().getAttribute("aria-pressed"), "true");
    assert.equal(shape("b-left"), "o1 | o2");
  });

  test("the Default side shows the DEFAULT even while a plan has its own", async () => {
    // The layout in effect this week is the exception. Editing the default from it
    // would save this week's exception onto the service type's standing layout.
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    await mount();
    await click(typeButton());
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
  });

  test("a plan with no layout of its own edits a copy of the default, not an empty board", async () => {
    planId = "p1";
    await mount();
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
  });

  test("the plan side is off with no plan, and the page opens on the default", async () => {
    await mount();
    assert.equal(planButton().disabled, true);
    assert.equal(typeButton().getAttribute("aria-pressed"), "true");
  });

  test("EDITED is there only when a board has a layout for this plan", async () => {
    planId = "p1";
    await mount();
    assert.ok(!document.querySelector("[data-mic-edited]"), "no board is an exception");
    cleanup();
    client().clear();
    overrides = { "b-right": board("o1") };
    await mount();
    assert.ok(document.querySelector("[data-mic-edited]"), "one board is");
  });

  test("a save on the plan side carries the plan, its type and its date", async () => {
    planId = "p1";
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await click(screen.getByRole("button", { name: "Save all" }));
    const sent = JSON.parse(posts("/api/boards/slots")[0]!.body!) as { boards: { target: unknown }[] };
    assert.deepEqual(sent.boards[0]!.target, { kind: "plan", planId: "p1", serviceTypeId: "st-1", sortDate: "2026-09-13T14:00:00Z" }, "without the date the 30-day prune can never age the override out");
  });

  test("a save on the Default side is the type's default, never a plan's", async () => {
    planId = "p1";
    await mount();
    await click(typeButton());
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await click(screen.getByRole("button", { name: "Save all" }));
    const sent = JSON.parse(posts("/api/boards/slots")[0]!.body!) as { boards: { target: unknown }[] };
    assert.deepEqual(sent.boards[0]!.target, { kind: "default", serviceTypeId: "st-1" });
  });

  test("Revert and Set as default are offered only when there is a plan layout to act on", async () => {
    planId = "p1";
    await mount();
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    assert.equal(screen.getByRole("menuitem", { name: /^Revert/ }).getAttribute("aria-disabled"), "true");
    assert.equal(screen.getByRole("menuitem", { name: /^Set .* as/ }).getAttribute("aria-disabled"), "true");
  });
});

describe("unsaved work and the plan switcher", () => {
  test("stepping to another plan asks first, and keeps the work when refused", async () => {
    const { requestEditingTarget } = await import("../../settings/sections/editing-target.js");
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    assert.ok(unsaved());
    let moved: boolean | null = null;
    await act(async () => {
      void requestEditingTarget({ serviceTypeId: "st-1", planId: null }).then((ok) => (moved = ok));
    });
    await settle();
    await click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    assert.equal(moved, false, "the switcher stays where it was");
    assert.ok(unsaved(), "and the work is still there");
    await act(async () => {
      void requestEditingTarget({ serviceTypeId: "st-1", planId: null }).then((ok) => (moved = ok));
    });
    await settle();
    await click(screen.getByRole("button", { name: "Discard" }));
    await settle();
    assert.equal(moved, true);
    assert.ok(!unsaved(), "discarding drops the edits");
  });
});

describe("prep from Planning Center", () => {
  const prep = () => (document.querySelector("[data-prep-capsule]")?.textContent ?? "") + " | " + (document.querySelector("[data-prep-ears]")?.textContent ?? "");

  test("the inspector shows the selected slot's capsule and that they bring their own in-ears", async () => {
    resolvedExtras = { a: { displayName: "Ana Rivera", prep: { capsule: "KSM9", ownIems: true } } };
    await mount();
    await click(card("a"));
    // The resolver answers after the preview's 250 ms debounce.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });
    assert.equal(prep(), "KSM9 | Brings their own");
  });

  test("a capsule on a position that is not vocal says so, rather than 'no tag'", async () => {
    resolvedExtras = { a: { displayName: "Ana Rivera", takesCapsule: false, prep: { capsule: null, ownIems: true } } };
    await mount();
    await click(card("a"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });
    assert.equal(prep(), "Not a vocal position | Brings their own");
  });

  test("wireless channels that could not be read are said, and a bound mic is not called not found", async () => {
    failChannels = true;
    layouts["b-left"] = [{ ...board("a")[0]!, deviceBinding: { providerId: "wireless", channelId: "rx:3" } } as Slot];
    await mount();
    await click(card("a"));
    await settle();
    const text = () => document.querySelector("[data-mic-inspector]")?.textContent ?? "";
    await eventually(() => assert.ok(text().includes("Couldn’t load the wireless channels."), "the inspector does not say it"));
    assert.equal(/not found/.test(text()), false);
    failChannels = false;
    await click(within(document.querySelector("[data-mic-inspector]") as HTMLElement).getByRole("button", { name: "Retry" }));
    await eventually(() => assert.equal(text().includes("Couldn’t load the wireless channels."), false));
  });

  test("no tag reads 'no tag', a bound IEM pack is house buds, and neither is no pack", async () => {
    layouts["b-left"] = [{ ...board("a")[0]!, iemBinding: { providerId: "wireless", channelId: "i1" } } as Slot, ...board("b | c").map((s, i) => ({ ...s, order: i + 1 }))];
    await mount();
    await click(card("a"));
    await settle();
    assert.equal(prep(), "no tag | House buds");
    await click(card("b"));
    await settle();
    assert.equal(prep(), "no tag | No pack on this slot");
  });

  test("the check names the people on mics with no capsule, and Show them marks and selects their slots", async () => {
    checkNoCapsule = [
      { boardId: "b-left", boardName: "Left wall", slotId: "b", name: "Ben" },
      { boardId: "b-left", boardName: "Left wall", slotId: "d", name: "Dee" },
    ];
    await mount();
    const row = document.querySelector("[data-check-no-capsule]")!;
    assert.ok((row.textContent ?? "").includes("2 people on slots with a mic have no Capsule tag yet"));
    await click(within(row as HTMLElement).getByRole("button", { name: "Show them" }));
    assert.equal(card("b").getAttribute("data-selected"), "true", "the first is selected");
    assert.equal(card("d").getAttribute("data-highlighted"), "true", "the rest are marked");
    await click(card("a"));
    assert.equal(card("d").getAttribute("data-highlighted"), null, "the next selection clears the marks");
  });

  test("the check says when Planning Center lists prep tags with nobody on them, and names the cause", async () => {
    checkPrepNobody = { tagCount: 6 };
    await mount();
    const row = document.querySelector("[data-check-prep-tags-nobody]")!;
    assert.ok(row, "no row");
    assert.ok((row.textContent ?? "").includes("lists 6 prep tags but nobody on them"), row.textContent ?? "");
    assert.ok((row.textContent ?? "").includes("Editor in Services"), row.textContent ?? "");
  });

  test("no prep-tag state, no such row", async () => {
    await mount();
    assert.ok(!document.querySelector("[data-check-prep-tags-nobody]"));
  });

  test("no such people, no row", async () => {
    await mount();
    assert.ok(!document.querySelector("[data-check-no-capsule]"));
  });
});

// ── copying, and what it must never do ──────────────────────────────────────

const PLANS_TWO_TYPES = () => [
  { serviceTypeId: "st-1", serviceTypeName: "Weekend", planId: "p1", title: "Sunday", sortDate: "2026-09-13T14:00:00Z", dates: "September 13, 2026", isCurrent: true },
  { serviceTypeId: "st-2", serviceTypeName: "Youth Night", planId: "y1", title: "Youth", sortDate: "2026-09-16T23:00:00Z", dates: "September 16, 2026", isCurrent: false },
];
const copyPosts = () => requests().filter((r) => r.method === "POST" && r.url.endsWith("/copy-from"));
const alertDialog = () => screen.getByRole("alertdialog");
const pickOption = async (label: string, value: string) => {
  const select = screen.getAllByLabelText(label).find((el) => el.tagName === "SELECT")!;
  await act(async () => {
    fireEvent.change(select, { target: { value } });
  });
};

async function copyEveryBoardFromYouth() {
  await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
  await choose(screen.getByRole("menuitem", { name: /Copy every board/ }));
  await click(within(screen.getByRole("dialog")).getByRole("button", { name: "A service type" }));
  await pickOption("Copy from", "st-2");
  await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Copy" }));
}

describe("copying a layout over boards", () => {
  test("a board whose source has no layout is skipped and named, never blanked", async () => {
    upcomingPlans = PLANS_TWO_TYPES();
    typeLayouts = { "b-left|st-2": board("m | n") }; // Right wall has nothing for Youth Night
    await mount();
    await copyEveryBoardFromYouth();
    // Both boards have saved rows here, so it asks first, and says what is left alone.
    const text = alertDialog().textContent ?? "";
    assert.ok(text.includes("Left wall (its saved layout)"), text);
    assert.ok(text.includes("Right wall: Youth Night default has no layout"), "the skipped board is named");
    await click(within(alertDialog()).getByRole("button", { name: "Copy" }));
    assert.deepEqual(copyPosts().map((r) => r.url.split("/")[3]), ["b-left"], "Right wall was not written to");
  });

  test("nothing to copy anywhere writes nothing and says so", async () => {
    upcomingPlans = PLANS_TWO_TYPES();
    await mount();
    await copyEveryBoardFromYouth();
    assert.equal(copyPosts().length, 0, "a copy of nothing was sent");
    assert.equal(document.querySelector("[role=alertdialog]"), null, "and nothing was asked about replacing");
  });

  test("replacing saved rows asks first, naming the target, and Cancel writes nothing", async () => {
    upcomingPlans = PLANS_TWO_TYPES();
    typeLayouts = { "b-left|st-2": board("m"), "b-right|st-2": board("n") };
    await mount();
    await copyEveryBoardFromYouth();
    assert.ok((alertDialog().textContent ?? "").includes("Weekend default on Left wall, Right wall is replaced"));
    await click(within(alertDialog()).getByRole("button", { name: "Cancel" }));
    assert.equal(copyPosts().length, 0);
  });

  test("one board, from another board with no layout, is left as it was", async () => {
    layouts["b-right"] = [];
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: /Copy this board from/ }));
    await pickOption("Copy from", "b-right");
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Copy" }));
    assert.equal(copyPosts().length, 0);
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
  });
});

// ── Save all and a board deleted elsewhere ──────────────────────────────────

describe("a board deleted in another tab", () => {
  test("Save all drops it, says whose edits went, and still saves the others", async () => {
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await click(screen.getAllByRole("button", { name: "Slot" })[1]!);
    goneBoards = new Set(["b-right"]);
    await click(screen.getByRole("button", { name: "Save all" }));
    const sent = posts("/api/boards/slots").map((r) => (JSON.parse(r.body!) as { boards: { boardId: string }[] }).boards.map((b) => b.boardId));
    assert.deepEqual(sent, [["b-left", "b-right"], ["b-left"]], "the second request is the surviving board alone");
    assert.ok(!unsaved(), "Left wall saved");
    assert.equal(section("b-right"), null, "the page dropped the vanished board");
    assert.ok(document.body.textContent!.includes("Right wall was deleted elsewhere, so its unsaved changes were dropped"));
  });

  test("a deletion noticed before saving says so rather than quietly shrinking the count", async () => {
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[1]!);
    assert.ok(unsaved());
    goneBoards = new Set(["b-right"]);
    await act(async () => {
      await client().invalidateQueries({ queryKey: ["boards:list"] });
    });
    await settle();
    assert.ok(!unsaved(), "its edits went with it");
    assert.ok(document.body.textContent!.includes("Right wall was deleted elsewhere"));
  });

  test("deleting a board here does not read its layouts again afterwards", async () => {
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
    await choose(screen.getByRole("menuitem", { name: "Delete board…" }));
    const at = requests().length;
    goneBoards = new Set(["b-right"]);
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete board" }));
    await settle();
    const after = requests().slice(at).filter((r) => r.url.includes("/api/boards/b-right/targets"));
    assert.equal(after.length, 0, "a read of the deleted board's layouts is a 404 per plan");
  });
});

describe("Discard", () => {
  test("throws away the unsaved work, after asking", async () => {
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    assert.ok(unsaved());
    await click(screen.getByRole("button", { name: "Discard" }));
    assert.ok((alertDialog().textContent ?? "").includes("Left wall"), "it names the boards");
    await click(within(alertDialog()).getByRole("button", { name: "Cancel" }));
    assert.ok(unsaved(), "Cancel keeps it");
    await click(screen.getByRole("button", { name: "Discard" }));
    await click(within(alertDialog()).getByRole("button", { name: "Discard" }));
    assert.ok(!unsaved());
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
  });
});

// ── an empty board is still a place to drop ─────────────────────────────────

describe("an empty board", () => {
  test("takes a card dragged onto it from another board", async () => {
    layouts["b-right"] = [];
    await mount();
    assert.ok(document.querySelector('[data-mic-empty="b-right"]'), "it shows its empty state");
    await drag(card("d"), gap("b-right", 0));
    assert.equal(shape("b-left"), "a | b+c | ~s");
    assert.equal(shape("b-right"), "d");
  });
});

// ── dialogs forget what was not applied ─────────────────────────────────────

describe("the charger layout dialog", () => {
  const open = async (board = "Left wall") => {
    await openMenu(screen.getByRole("button", { name: `Board actions for ${board}` }));
    await choose(screen.getByRole("menuitem", { name: "Charger layout…" }));
  };

  test("starts fresh each time it is opened", async () => {
    await mount();
    await open();
    await click(screen.getByRole("switch", { name: "Align to chargers" }));
    assert.equal(screen.getByRole("switch", { name: "Align to chargers" }).getAttribute("aria-checked"), "true");
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await open();
    assert.equal(screen.getByRole("switch", { name: "Align to chargers" }).getAttribute("aria-checked"), "false", "an unapplied switch was kept");
  });

  test("lists every screen showing the board, and writes only what is applied", async () => {
    leftDisplayWidth = null;
    await mount();
    await open();
    await click(screen.getByRole("switch", { name: "Align to chargers" }));
    const input = screen.getByLabelText("Display width of Left Display (inches)") as HTMLInputElement;
    assert.equal(input.value, "32.25", "prefilled with a 37 inch panel's width");
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Apply" }));
    const writes = requests().filter((r) => r.method !== "GET" && /\/api\/(views|boards)\/(v-left|b-left)$/.test(new URL(r.url, "http://x").pathname));
    assert.deepEqual(writes.map((w) => [w.method, new URL(w.url, "http://x").pathname.split("/")[3], JSON.parse(w.body!)]), [
      ["PATCH", "b-left", { columnWidthIn: 3.49 }],
      ["PATCH", "v-left", { slotsLayout: { displayWidthIn: 32.25 } }],
    ]);
  });

  test("a width write answered with no state in it leaves the page as it was, board and all", async () => {
    viewWriteAnswer = {};
    await mount();
    await open();
    await click(screen.getByRole("switch", { name: "Align to chargers" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Apply" }));
    assert.equal(requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/views/v-left")).length, 1, "the width was never written");
    assert.equal(shape("b-left"), "a | b+c | ~s | d");
    assert.deepEqual(net.logs.filter((l) => l.tag === "mic-slots"), [], "the write was reported as failed");
  });

  test("a screen that already has a width keeps it unless the operator changes it", async () => {
    leftDisplayWidth = 40;
    await mount();
    await open();
    await click(screen.getByRole("switch", { name: "Align to chargers" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Apply" }));
    assert.equal(requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/views/v-left")).length, 0, "its own width was overwritten");
  });
});

describe("the delete dialog", () => {
  test("forgets a replacement that was chosen and cancelled", async () => {
    await mount();
    const openDelete = async () => {
      await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
      await choose(screen.getByRole("menuitem", { name: "Delete board…" }));
    };
    await openDelete();
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Show instead"), { target: { value: "b-left" } });
    });
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await openDelete();
    assert.equal((screen.getByLabelText("Show instead") as HTMLSelectElement).value, "__nothing__");
  });
});

// ── Revert and Set as default with unsaved work ─────────────────────────────

describe("Revert and Set as default", () => {
  const withPlanLayout = () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
  };
  const planMenu = async (item: RegExp) => {
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    await choose(screen.getByRole("menuitem", { name: item }));
  };
  const deletes = () => requests().filter((r) => r.method === "DELETE" && r.url.includes("/override/"));
  const promotes = () => requests().filter((r) => r.method === "POST" && r.url.endsWith("/promote"));

  test("Revert says it throws the unsaved edits away, and Cancel keeps them", async () => {
    withPlanLayout();
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await planMenu(/^Revert/);
    assert.ok((alertDialog().textContent ?? "").includes("Unsaved changes to Left wall are thrown away"));
    await click(within(alertDialog()).getByRole("button", { name: "Cancel" }));
    assert.ok(unsaved(), "the edits survive a Cancel");
    assert.equal(deletes().length, 0);
  });

  test("Revert drops the edits only once the request has landed: a refusal loses nothing", async () => {
    withPlanLayout();
    failing = new Set(["DELETE /api/boards/b-left/override/p1"]);
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await planMenu(/^Revert/);
    await click(within(alertDialog()).getByRole("button", { name: "Revert and discard changes" }));
    await settle();
    assert.equal(deletes().length, 1, "it was tried");
    assert.ok(unsaved(), "a refused revert must not have thrown the work away first");
    failing = new Set();
    await planMenu(/^Revert/);
    await click(within(alertDialog()).getByRole("button", { name: "Revert and discard changes" }));
    await settle();
    assert.ok(!unsaved(), "after it lands, they go");
  });

  test("Set as default saves the unsaved edits first, then promotes", async () => {
    withPlanLayout();
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await planMenu(/^Set .* as/);
    assert.ok((alertDialog().textContent ?? "").includes("Unsaved changes to Left wall are saved first"));
    await click(within(alertDialog()).getByRole("button", { name: "Save, then set as default" }));
    await settle();
    const order = requests().filter((r) => r.method === "POST" && (r.url.endsWith("/api/boards/slots") || r.url.endsWith("/promote"))).map((r) => r.url.split("/").slice(3).join("/"));
    assert.deepEqual(order, ["slots", "b-left/promote"], "promoting before saving would promote the old layout");
  });

  test("a save that is refused promotes nothing", async () => {
    withPlanLayout();
    failSave = "Board \"Left wall\": nope";
    await mount();
    await click(screen.getAllByRole("button", { name: "Slot" })[0]!);
    await planMenu(/^Set .* as/);
    await click(within(alertDialog()).getByRole("button", { name: "Save, then set as default" }));
    await settle();
    assert.equal(promotes().length, 0);
    assert.ok(unsaved());
  });

  test("one board has its own Set as default, and Revert, in its menu", async () => {
    withPlanLayout();
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: "Set this board as the default" }));
    await click(within(alertDialog()).getByRole("button", { name: "Set as default" }));
    await settle();
    assert.deepEqual(promotes().map((r) => r.url.split("/")[3]), ["b-left"], "only the board whose menu it was");
    await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
    assert.equal(screen.getByRole("menuitem", { name: "Set this board as the default" }).getAttribute("aria-disabled"), "true", "Right wall has no plan layout to promote");
  });
});

// ── smaller things ──────────────────────────────────────────────────────────

describe("when the preview cannot read the plan's people", () => {
  test("the board says so instead of showing names-less cards as a week with nobody", async () => {
    failing = new Set(["resolve"]);
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });
    await settle();
    assert.ok(section("b-left").querySelector("[data-mic-preview-failed]"), "no word that the people could not be loaded");
  });
});

describe("Show them on the Default side", () => {
  test("moves to the plan's own layout when the slots only exist there", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    checkNoCapsule = [{ boardId: "b-left", boardName: "Left wall", slotId: "o1", name: "Ana" }];
    await mount();
    await click(screen.getByRole("button", { name: /Weekend default/ }));
    assert.equal(card("o1"), null, "on the default the slot is not there");
    await click(within(document.querySelector("[data-check-no-capsule]") as HTMLElement).getByRole("button", { name: "Show them" }));
    assert.equal(card("o1")?.getAttribute("data-selected"), "true", "it went to the plan and selected the slot");
  });

  test("with no plan to go to, it says where they are rather than doing nothing", async () => {
    checkNoCapsule = [{ boardId: "b-left", boardName: "Left wall", slotId: "gone-slot", name: "Ana" }];
    await mount();
    await click(within(document.querySelector("[data-check-no-capsule]") as HTMLElement).getByRole("button", { name: "Show them" }));
    assert.ok(document.body.textContent!.includes("Switch to it to see it"));
  });
});

describe("Overwrite on a saved layout", () => {
  const preset = () => ({ id: "p1", name: "Opening", slots: board("q"), createdAt: "2026-04-02T00:00:00Z", boardId: "b-right" }) as SlotPreset;
  const patches = () => requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/presets/p1"));

  test("records the board it now comes from", async () => {
    presets = [preset()];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    // The Save picker names the board; Overwrite uses it, and the layout now comes from it.
    await openMenu(screen.getByRole("button", { name: "More for Opening" }));
    await choose(screen.getByRole("menuitem", { name: /^Overwrite with/ }));
    await click(within(alertDialog()).getByRole("button", { name: "Overwrite" }));
    await settle();
    assert.equal(JSON.parse(patches()[0]!.body!).boardId, "b-left");
  });

  test("refuses an empty board, as Save does", async () => {
    presets = [preset()];
    layouts["b-left"] = [];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    await openMenu(screen.getByRole("button", { name: "More for Opening" }));
    await choose(screen.getByRole("menuitem", { name: /^Overwrite with/ }));
    assert.equal(document.querySelector("[role=alertdialog]"), null, "no confirm for an overwrite that cannot happen");
    assert.equal(patches().length, 0);
  });

  test("the reorder grip can be reached from the keyboard", async () => {
    presets = [preset()];
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    assert.notEqual(screen.getByRole("button", { name: "Reorder Opening" }).getAttribute("tabindex"), "-1");
  });
});

describe("the inspector folds away with nothing selected", () => {
  async function mountWithChrome() {
    await mountInAct(render, React.createElement(PageActionsProvider, null, React.createElement(PageActionsSlot, null), React.createElement(MicSlotsPage, null)));
    await settle();
  }
  const inspector = () => document.querySelector("[data-mic-inspector]") as HTMLElement;
  const isOpen = () => inspector().getAttribute("data-mic-inspector") === "open";
  const toggle = () => screen.getByRole("button", { name: /inspector/i });
  /** What a real click does: down (focus lands here, and selects), then up, then click. */
  const press = async (el: HTMLElement) => {
    await act(async () => {
      fireEvent.pointerDown(el, { button: 0 });
      fireEvent.mouseDown(el, { button: 0 });
      act(() => { el.focus(); });
      fireEvent.pointerUp(el, { button: 0 });
      fireEvent.mouseUp(el, { button: 0 });
      fireEvent.click(el);
    });
    await settle();
  };

  test("closed and inert until a slot is selected", async () => {
    await mountWithChrome();
    assert.equal(isOpen(), false);
    assert.ok(inspector().hasAttribute("inert"), "a folded inspector must not take focus");
    assert.equal(toggle().getAttribute("aria-pressed"), "false");
  });

  test("selecting a slot opens it, and pressing the same slot again folds it away", async () => {
    await mountWithChrome();
    await press(card("a"));
    assert.equal(isOpen(), true, "a selected slot opens the inspector");
    assert.equal(card("a").getAttribute("aria-pressed"), "true");
    await press(card("b"));
    assert.equal(isOpen(), true, "another slot moves the selection, the inspector stays");
    assert.equal(card("b").getAttribute("aria-pressed"), "true");
    await press(card("b"));
    assert.equal(isOpen(), false, "the selected slot pressed again folds the inspector away");
    assert.equal(card("b").getAttribute("aria-pressed"), "false");
    await press(card("b"));
    assert.equal(isOpen(), true, "and pressing it once more opens it again");
  });

  /** A real drag: down (focus lands on the card), carry, up, and the click a
   *  browser fires when the pointer comes up over the card it went down on. */
  const pressAndCarry = async (source: HTMLElement, target: Element) => {
    install();
    const openBefore = isOpen();
    let openWhileCarried: boolean | undefined;
    try {
      placeRects();
      const s = centre(source);
      const t = centre(target);
      await act(async () => {
        fireEvent.pointerDown(source, { button: 0, clientX: s.x, clientY: s.y });
        fireEvent.mouseDown(source, { button: 0, clientX: s.x, clientY: s.y });
        act(() => { source.focus(); });
        fireEvent.mouseMove(document, { clientX: s.x + 8, clientY: s.y + 8 });
      });
      await settle();
      openWhileCarried = isOpen();
      await act(async () => {
        fireEvent.mouseMove(document, { clientX: t.x, clientY: t.y });
      });
      await settle();
      await act(async () => {
        fireEvent.mouseUp(document, { clientX: t.x, clientY: t.y });
        // The card as it is now, as the browser would click it; the drag sensor must swallow it.
        fireEvent.click(document.querySelector(`[data-mic-slot="${source.getAttribute("data-mic-slot")}"]`)!, { clientX: t.x, clientY: t.y });
      });
      await settle();
    } finally {
      uninstall();
    }
    // The drag sensor blocks clicks until 50ms after a drag ends (which is what
    // keeps the click that ends a drag off the card); wait it out, or it eats the
    // first click of the next test.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    assert.equal(openWhileCarried, openBefore, "the inspector must not open or close while a card is carried");
  };

  test("dragging a card leaves a closed inspector closed", async () => {
    await mountWithChrome();
    await pressAndCarry(card("d"), gap("b-left", 1));
    assert.equal(shape("b-left"), "a | d | b+c | ~s", "the drop still lands");
    assert.equal(isOpen(), false, "a drag must not open the inspector");
    assert.equal(card("d").getAttribute("aria-pressed"), "false");
  });

  test("a card carried off and brought back to where it was pressed does not open it either", async () => {
    await mountWithChrome();
    await pressAndCarry(card("d"), card("d"));
    assert.equal(isOpen(), false, "the click that ends a drag is not a click on the card");
  });

  test("with the inspector open, the dragged card becomes the selected one", async () => {
    await mountWithChrome();
    await press(card("a"));
    await pressAndCarry(card("d"), gap("b-left", 1));
    assert.equal(isOpen(), true);
    assert.equal(card("d").getAttribute("aria-pressed"), "true");
  });

  test("keyboard focus still selects, and opens the inspector", async () => {
    await mountWithChrome();
    await act(async () => {
      act(() => { card("b").focus(); });
    });
    await settle();
    assert.equal(isOpen(), true);
    assert.equal(card("b").getAttribute("aria-pressed"), "true");
  });

  test("the button opens it on the drag help, and closes it with a slot selected", async () => {
    await mountWithChrome();
    await click(toggle());
    assert.equal(isOpen(), true);
    assert.match(inspector().textContent ?? "", /Drag a card into a gap/);
    await click(toggle());
    assert.equal(isOpen(), false);
    await press(card("a"));
    assert.equal(isOpen(), true);
    await click(toggle());
    assert.equal(isOpen(), false, "closing by the button clears the selection");
    assert.equal(card("a").getAttribute("aria-pressed"), "false");
  });

  test("Column width on a stacked card sets its column's width, which the lead carries", async () => {
    boards = BOARDS().map((b) => (b.id === "b-left" ? { ...b, columnWidthIn: 3.49 } : b));
    await mountWithChrome();
    await press(card("c"));
    const input = within(inspector()).getByLabelText("Column width (inches)") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { value: "5" } });
    });
    await settle();
    await click(screen.getByRole("button", { name: "Save all" }));
    const sent = (JSON.parse(posts("/api/boards/slots")[0]!.body!) as { boards: { boardId: string; slots: Slot[] }[] }).boards[0]!.slots;
    assert.deepEqual(sent.filter((x) => x.id === "b" || x.id === "c").map((x) => [x.id, x.widthIn ?? null]), [["b", 5], ["c", null]], "the width landed on a card no screen reads it from");
  });
});

// ── where the unsaved work is saved, and over what ──────────────────────────

const sentBoards = (i = 0) =>
  (JSON.parse(posts("/api/boards/slots")[i]!.body!) as { boards: { boardId: string; slots: Slot[]; target: { kind: string; planId?: string }; rev?: string }[] }).boards;
const leftSlot = () => within(section("b-left")).getByRole("button", { name: "Slot" });
const rightSlot = () => within(section("b-right")).getByRole("button", { name: "Slot" });
const frame = async () => {
  await act(async () => emit("stage:state-changed", STATE()));
  await settle();
};

describe("the target moving under unsaved work", () => {
  test("the live plan advancing keeps the edits on the plan they were made for", async () => {
    planId = "p1";
    await mount();
    await click(leftSlot());
    planId = "p2";
    await frame();
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.equal(sentBoards()[0]!.target.planId, "p1", "one week's edits were saved onto the next");
    assert.ok(document.body.textContent!.includes("The plan moved on"), "the operator is told");
  });

  test("the live plan clearing does not drop the edits onto the default", async () => {
    planId = "p1";
    await mount();
    await click(leftSlot());
    planId = null;
    await frame();
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.deepEqual(sentBoards()[0]!.target.kind, "plan", "a plan's edits were saved as the type's default");
    assert.equal(sentBoards()[0]!.target.planId, "p1");
  });

  test("with nothing unsaved, the editor follows the plan forward", async () => {
    planId = "p1";
    await mount();
    planId = "p2";
    await frame();
    await click(leftSlot());
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.equal(sentBoards()[0]!.target.planId, "p2");
  });
});

describe("a board saved from another browser", () => {
  test("Save all carries the revision each board's edits were made over", async () => {
    revs = { "b-left|default": 4 };
    await mount();
    await click(leftSlot());
    await click(rightSlot());
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.deepEqual(sentBoards().map((b) => [b.boardId, b.rev]).sort(), [["b-left", "r4"], ["b-right", "r0"]]);
  });

  test("a stale revision asks before saving over it, and Cancel keeps the work and names the board", async () => {
    await mount();
    await click(leftSlot());
    revs = { "b-left|default": 1 }; // saved elsewhere
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.ok((alertDialog().textContent ?? "").includes("Left wall"), "the question names the board");
    await click(within(alertDialog()).getByRole("button", { name: "Cancel" }));
    assert.ok(unsaved(), "the work is kept");
    assert.ok(within(section("b-left")).getByRole("alert").textContent!.includes("changed elsewhere"));
    assert.equal(posts("/api/boards/slots").length, 1, "nothing was sent again");
  });

  test("two boards saved elsewhere: the question and the marks name both", async () => {
    await mount();
    await click(leftSlot());
    await click(rightSlot());
    revs = { "b-left|default": 1, "b-right|default": 1 };
    await click(screen.getByRole("button", { name: "Save all" }));
    const asked = alertDialog().textContent ?? "";
    assert.ok(asked.includes("Left wall") && asked.includes("Right wall"), `the question named only one board: ${asked}`);
    await click(within(alertDialog()).getByRole("button", { name: "Cancel" }));
    for (const id of ["b-left", "b-right"]) {
      assert.ok(within(section(id)).queryByRole("alert")?.textContent?.includes("changed elsewhere"), `${id} is not marked`);
    }
  });

  test("Save over it sends the edits again over what is saved now", async () => {
    await mount();
    await click(leftSlot());
    revs = { "b-left|default": 1 };
    await click(screen.getByRole("button", { name: "Save all" }));
    await click(within(alertDialog()).getByRole("button", { name: "Save over it" }));
    await settle();
    assert.equal(posts("/api/boards/slots").length, 2);
    assert.equal(sentBoards(1)[0]!.rev, "r1");
    assert.ok(!unsaved(), "saved");
  });

  test("a stage-state frame does not re-read the layouts: boards:changed does that", async () => {
    await mount();
    const reads = () => requests().filter((r) => r.method === "GET" && r.url.includes("/targets")).length;
    const before = reads();
    await act(async () =>
      emit("stage:state-changed", { ...STATE(), slotsByView: { "v-left": [slot("a", { device: { status: "ok", rf: 3, battery: 50, freq: null, audioLevel: 0.4, charge: null, iemCharge: null, label: null, iemLabel: null } })] } }),
    );
    await settle();
    assert.equal(reads(), before, "telemetry re-read the layouts");
  });
});

describe("boards:changed", () => {
  const targetReads = (boardId: string) => requests().filter((r) => r.method === "GET" && r.url.includes(`/api/boards/${boardId}/targets`)).length;
  const changed = (seq: number, ...ids: string[]) => ({ epoch: "e1", seq, boards: ids.map((id) => ({ id, meta: false, targets: ["default:st-1"] })) });
  const frame = async (payload: unknown) => {
    await act(async () => emit("boards:changed", payload));
    await settle();
  };

  test("re-reads exactly the board a frame names, one no screen shows included", async () => {
    boards = [...BOARDS(), { id: "b-spare", name: "Spare", columnWidthIn: null, createdAt: "", shownOn: [] } as unknown as SlotBoardDTO];
    layouts["b-spare"] = board("q");
    await mount();
    const [spare, left] = [targetReads("b-spare"), targetReads("b-left")];
    layouts["b-spare"] = board("q | z");
    await frame(changed(1, "b-spare"));
    assert.equal(targetReads("b-spare"), spare + 1, "the board saved elsewhere was not read again");
    assert.equal(targetReads("b-left"), left, "a board the frame did not name was read again");
    assert.equal(shape("b-spare"), "q | z", "the page still shows the old layout");
  });

  test("a board with unsaved edits is marked, not overwritten, before Save all", async () => {
    await mount();
    await frame(changed(1, "b-right"));
    await click(leftSlot());
    revs = { "b-left|default": 1 }; // saved from another browser
    await frame(changed(2, "b-left"));
    assert.ok(unsaved(), "the edits were dropped");
    assert.ok(within(section("b-left")).queryByRole("alert")?.textContent?.includes("changed elsewhere"), "the board is not marked");
    assert.equal(!!within(section("b-right")).queryByRole("alert"), false, "a clean board was marked");
  });

  test("a frame that is not the next one re-reads every board", async () => {
    await mount();
    await frame(changed(1, "b-right"));
    const left = targetReads("b-left");
    await frame(changed(5, "b-right"));
    assert.equal(targetReads("b-left"), left + 1, "a missed change went unread");
  });

  test("this page's own Save all is not marked as a change from elsewhere", async () => {
    await mount();
    await frame(changed(1, "b-right"));
    await click(leftSlot());
    let release!: () => void;
    holdAfterWrite = new Promise<void>((r) => (release = r));
    await click(screen.getByRole("button", { name: "Save all" }));
    await frame(changed(2, "b-left")); // the write's own frame, ahead of the answer
    assert.equal(!!within(section("b-left")).queryByRole("alert"), false, "its own save marked the board");
    release();
    await settle();
    assert.ok(!unsaved(), "saved");
    assert.equal(!!within(section("b-left")).queryByRole("alert"), false);
  });

  // Save all's answer is the whole stage state, and the server pushes that state before it answers. This page
  // renders from the shared stream's copy, so the answer's write to the query cache is the
  // evidence: it happens when nothing newer arrived while the save was out, and not otherwise.
  for (const [what, pushed] of [
    ["is installed when nothing newer arrived while it was out", false],
    ["is not installed over a state push that arrived while it was out", true],
  ] as const) {
    test(what, async () => {
      await mount();
      // Watched as it happens, as the answer is installed.
      let installed = 0;
      const off = client().getQueryCache().subscribe((e) => {
        if (e.type === "updated" && e.action.type === "success" && e.query.queryKey[0] === "stage:getState") installed++;
      });
      await frame(changed(1, "b-right"));
      await click(leftSlot());
      let release!: () => void;
      holdAfterWrite = new Promise<void>((r) => (release = r));
      await click(screen.getByRole("button", { name: "Save all" }));
      if (pushed) await act(async () => emit("stage:state-changed", STATE()));
      release();
      await settle();
      off();
      assert.equal(installed, pushed ? 0 : 1);
    });
  }
});

describe("live readings on the previews", () => {
  const rx = (battery: number) => ({
    channelId: "rx-1::1", name: "Pastor", deviceType: "receiver", online: true, rfBars: 4, rfLevelDbm: null, battery, batteryMinutes: null,
    charging: null, frequencyLabel: "G50 512.000", audioLevel: null, cycles: null, health: null, tempC: null, updatedAt: "",
  });

  test("a card shows a new battery reading from telemetry, with no edit and no new resolve", async () => {
    layouts["b-left"] = [
      slot("pastor", { link: { kind: "static", label: "Pastor", color: "#888888" }, deviceBinding: { providerId: "shure", channelId: "rx-1::1" } } as Partial<Slot>),
    ];
    // What the resolve read, a while ago.
    resolvedExtras = { pastor: { device: { status: "ok", rf: 4, battery: 40, freq: null, audioLevel: null, charge: 40, iemCharge: null, label: null, iemLabel: null } } };
    wirelessStatuses = [rx(40)];
    await mount();
    // The preview's resolve is debounced.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    await settle();
    const text = () => section("b-left").textContent ?? "";
    assert.ok(posts("/api/views/resolve-slots").length > 0, "the preview never resolved");
    assert.ok(text().includes("40%"), `the preview did not draw the reading: ${text()}`);
    const resolves = posts("/api/views/resolve-slots").length;
    await act(async () => emit("wireless:channels", [rx(81)]));
    await settle();
    assert.ok(text().includes("81%"), `the preview held the battery from its last resolve: ${text()}`);
    assert.equal(posts("/api/views/resolve-slots").length, resolves, "a telemetry push asked the server to resolve again");
  });

  test("a charge bar read from a charger bay follows the bay, with no new resolve", async () => {
    const bay = (battery: number) => ({
      id: "charger-1::2", connectionId: "charger-1", bay: 2, chargerIndex: 1, connectionName: "Rack charger", name: null,
      online: true, battery, charging: true, cycles: null, health: null, tempC: null, timeToFullMinutes: null, fault: null, storageMode: null,
    });
    layouts["b-left"] = [
      slot("spare", { link: { kind: "static", label: "Spare pack", color: "#888888" }, chargeSource: "charger", chargeBayId: "charger-1::2", hideRf: true } as Partial<Slot>),
    ];
    chargerBays = [bay(40)];
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    await settle();
    const text = () => section("b-left").textContent ?? "";
    assert.ok(text().includes("40%"), `the preview did not draw the bay: ${text()}`);
    const resolves = posts("/api/views/resolve-slots").length;
    await act(async () => emit("wireless:chargers", [bay(77)]));
    await settle();
    assert.ok(text().includes("77%"), `the preview held the bay's charge from its last resolve: ${text()}`);
    assert.equal(posts("/api/views/resolve-slots").length, resolves, "a charger push asked the server to resolve again");
  });
});

describe("a board whose layouts could not be read", () => {
  test("cannot be edited, says why, and does not hide the other board's empty state", async () => {
    layouts["b-left"] = [];
    failing = new Set(["GET /api/boards/b-right/targets"]);
    await mount();
    assert.equal((rightSlot() as HTMLButtonElement).disabled, true, "+ Slot on a board that was not read");
    assert.equal((within(section("b-right")).getByRole("button", { name: "Spacer" }) as HTMLButtonElement).disabled, true);
    assert.ok(section("b-right").querySelector("[data-mic-unread]")?.textContent?.includes("Couldn't read"), "it says why");
    assert.equal(section("b-right").querySelector("[data-mic-gap]"), null, "no drop zone on it");
    assert.ok(document.querySelector('[data-mic-empty="b-left"]'), "the other board's empty state is hidden");
    assert.equal((leftSlot() as HTMLButtonElement).disabled, false);
  });

});

describe("Save all while the operator keeps editing", () => {
  test("an edit made while the save is in flight stays unsaved", async () => {
    let release!: () => void;
    holdSave = new Promise<void>((r) => (release = r));
    await mount();
    await click(leftSlot());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save all" }));
    });
    await settle();
    await click(leftSlot());
    await act(async () => release());
    await settle();
    assert.ok(unsaved(), "the second card was thrown away with the first");
    assert.equal(section("b-left").querySelectorAll("[data-mic-slot]").length, 6, "four slots, plus both new ones");
    holdSave = null;
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.equal(sentBoards(1)[0]!.rev, "r1", "the edit made in flight is over what that save wrote");
  });
});

describe("two widgets in one view", () => {
  test("charger widths for both land: the second uses the revision the first produced", async () => {
    withWidgets = true;
    boards = BOARDS().map((b) =>
      b.id === "b-left"
        ? { ...b, shownOn: [...b.shownOn, { kind: "object", id: "g-1", name: "Stage Pad", viewId: "v-pad" }, { kind: "object", id: "g-2", name: "Stage Pad", viewId: "v-pad" }] }
        : b,
    ) as SlotBoardDTO[];
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: "Charger layout…" }));
    await click(screen.getByRole("switch", { name: "Align to chargers" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Apply" }));
    await settle();
    const pads = requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/views/v-pad"));
    assert.deepEqual(pads.map((r) => (JSON.parse(r.body!) as { layoutRev: number }).layoutRev), [0, 1]);
    assert.equal(padRev, 2, "the second widget's width was refused");
    assert.ok(!document.body.textContent!.includes("Couldn't set the display width"));
  });
});

describe("plan-wide Revert and Set as default from the Default side", () => {
  test("are off, even with a plan layout to act on", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    await mount();
    await click(screen.getByRole("button", { name: /Weekend default/ }));
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    assert.equal(screen.getByRole("menuitem", { name: /^Revert/ }).getAttribute("aria-disabled"), "true");
    assert.equal(screen.getByRole("menuitem", { name: /^Set .* as/ }).getAttribute("aria-disabled"), "true");
  });
});

describe("a dialog whose write failed", () => {
  const dialogOpen = () => !!screen.queryByRole("dialog");

  test("New board stays open when the board could not be made", async () => {
    failing = new Set(["POST /api/boards"]);
    await mount();
    await click(screen.getByRole("button", { name: "New board" }));
    await act(async () => {
      fireEvent.change(document.getElementById("new-board-name")!, { target: { value: "Choir" } });
    });
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Create board" }));
    assert.ok(dialogOpen(), "the dialog closed on a board that was never made");
  });

  test("Delete stays open when the delete was refused", async () => {
    failing = new Set(["DELETE /api/boards/b-right"]);
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
    await choose(screen.getByRole("menuitem", { name: "Delete board…" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete board" }));
    assert.ok(dialogOpen(), "the dialog closed on a board that is still there");
  });

  test("Copy stays open when the copy was refused", async () => {
    failing = new Set(["POST /api/boards/b-left/copy-from"]);
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: /Copy this board from/ }));
    await pickOption("Copy from", "b-right");
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Copy" }));
    await click(within(alertDialog()).getByRole("button", { name: "Copy" }));
    assert.ok(dialogOpen(), "the dialog closed on a copy that never landed");
  });

  test("Charger layout stays open when the column width was refused", async () => {
    failing = new Set(["PATCH /api/boards/b-left"]);
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: "Charger layout…" }));
    await click(screen.getByRole("switch", { name: "Align to chargers" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Apply" }));
    assert.ok(dialogOpen(), "the dialog closed on a width that was never set");
  });
});

// A board write answers the whole list as the write left it. The server announces the change on
// boards:changed before it answers, and the frame only triggers a re-read, so a re-read that lands
// first used to be overwritten by the older list. Each case holds the write, has another window
// rename the board, lets the page re-read, and then lets the old answer through.
describe("a board write answered after a newer boards:changed frame", () => {
  const elsewhere = () => {
    boards = boards.map((b) => (b.id === "b-left" ? { ...b, name: "Renamed elsewhere" } : b));
  };
  /** `named`: what the board is called once the write's own answer is installed. */
  const sites: [string, string, () => Promise<void>][] = [
    [
      "rename",
      "Sanctuary",
      async () => {
        await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
        await choose(screen.getByRole("menuitem", { name: "Rename" }));
        const field = screen.getByLabelText("Rename Left wall") as HTMLInputElement;
        await act(async () => {
          fireEvent.change(field, { target: { value: "Sanctuary" } });
          fireEvent.blur(field);
        });
        await settle();
      },
    ],
    [
      "charger layout",
      "Left wall",
      async () => {
        await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
        await choose(screen.getByRole("menuitem", { name: "Charger layout…" }));
        await click(screen.getByRole("switch", { name: "Align to chargers" }));
        await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Apply" }));
      },
    ],
  ];
  for (const [what, named, write] of sites) {
    for (const [when, pushed] of [
      ["does not paint over the list that frame re-read", true],
      ["control: is installed when no frame arrived while it was out", false],
    ] as const) {
      test(`${what} ${when}`, async () => {
        await mount();
        let release!: () => void;
        holdBoardWrite = new Promise<void>((r) => (release = r));
        await write();
        if (pushed) {
          elsewhere();
          await act(async () => emit("boards:changed", { epoch: "e1", seq: 1, boards: [{ id: "b-left", meta: true, targets: [] }] }));
          await settle();
          assert.ok(screen.queryByLabelText("Renamed elsewhere"), "the re-read never landed");
        }
        release();
        await settle();
        assert.equal(!!screen.queryByLabelText("Renamed elsewhere"), pushed, "the write's older list replaced the re-read");
        if (!pushed) assert.ok(screen.queryByLabelText(named), `the answer was not installed (no board called ${named})`);
      });
    }
  }
});

// Radix hands focus back to a menu's trigger a tick after the menu closes, which used to beat the
// field's autoFocus: the field showed and the caret was nowhere. settle() has let that tick pass.
describe("a board's Rename from its menu", () => {
  const trigger = () => screen.getByRole("button", { name: "Board actions for Left wall" });
  async function rename(): Promise<HTMLInputElement> {
    await mount();
    await openMenu(trigger());
    await choose(screen.getByRole("menuitem", { name: "Rename" }));
    return screen.getByLabelText("Rename Left wall") as HTMLInputElement;
  }
  const boardPatches = () => requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/api/boards/b-left"));

  test("puts the caret in the field with its text selected", async () => {
    const field = await rename();
    assert.ok(document.activeElement === field, "focus is on the name field, not back on the menu's trigger");
    assert.equal(field.selectionStart, 0);
    assert.equal(field.selectionEnd, field.value.length);
  });

  test("Enter saves the typed name and returns focus to the menu's trigger", async () => {
    await mount();
    const menuTrigger = trigger();
    await openMenu(menuTrigger);
    await choose(screen.getByRole("menuitem", { name: "Rename" }));
    const typedInto = document.activeElement as HTMLInputElement;
    await act(async () => {
      fireEvent.change(typedInto, { target: { value: "Sanctuary" } });
      fireEvent.keyDown(typedInto, { key: "Enter" });
    });
    await settle();
    assert.deepEqual(boardPatches().map((r) => JSON.parse(r.body!)), [{ name: "Sanctuary" }]);
    assert.ok(document.activeElement === menuTrigger, "focus did not return to the menu's trigger");
  });

  test("Escape keeps the old name and returns focus to the menu's trigger", async () => {
    await rename();
    const typedInto = document.activeElement as HTMLInputElement;
    await act(async () => {
      fireEvent.change(typedInto, { target: { value: "Sanctuary" } });
      fireEvent.keyDown(typedInto, { key: "Escape" });
    });
    await settle();
    assert.equal(boardPatches().length, 0);
    assert.ok(screen.getByRole("heading", { name: "Left wall" }));
    assert.ok(document.activeElement === trigger(), "focus did not return to the menu's trigger");
  });
});

describe("duplicating a board", () => {
  // The copy is in the list because the page re-reads it after the answer, not because the answer is installed.
  test("the copy appears", async () => {
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: "Duplicate board" }));
    await settle();
    assert.ok(screen.queryByLabelText("Left wall copy"), "the copy never showed");
  });
});

describe("duplicating a board with unsaved changes", () => {
  test("says the copy is of the saved layout, and Cancel duplicates nothing", async () => {
    await mount();
    await click(leftSlot());
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: "Duplicate board" }));
    assert.ok((alertDialog().textContent ?? "").includes("unsaved"), "it says the unsaved changes are not in the copy");
    await click(within(alertDialog()).getByRole("button", { name: "Cancel" }));
    assert.equal(requests().filter((r) => r.method === "POST" && r.url.endsWith("/duplicate")).length, 0);
  });
});

describe("a board deleted elsewhere while a save waits on a question", () => {
  test("Save over it still saves the boards that are left", async () => {
    await mount();
    await click(leftSlot());
    await click(rightSlot());
    revs = { "b-left|default": 1, "b-right|default": 1 }; // both saved elsewhere
    await click(screen.getByRole("button", { name: "Save all" }));
    // While the question is up, Right wall is deleted from another tab: its edits go.
    goneBoards = new Set(["b-right"]);
    await act(async () => {
      await client().invalidateQueries({ queryKey: ["boards:list"] });
    });
    await settle();
    await click(within(alertDialog()).getByRole("button", { name: "Save over it" }));
    await settle();
    assert.equal(posts("/api/boards/slots").length, 2, "the answer to the question was never sent");
    assert.deepEqual(sentBoards(1).map((b) => b.boardId), ["b-left"]);
    assert.ok(!unsaved(), "Left wall's work was stranded by the board that went");
  });

  test("Set as default promotes nothing when the save it waits on saved nothing", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    await mount();
    await click(leftSlot());
    goneBoards = new Set(["b-left"]); // deleted elsewhere: the save is a 404, then nothing is left to send
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    await choose(screen.getByRole("menuitem", { name: /^Set .* as/ }));
    await click(within(alertDialog()).getByRole("button", { name: "Save, then set as default" }));
    await settle();
    assert.equal(requests().filter((r) => r.method === "POST" && r.url.endsWith("/promote")).length, 0, "promoted a layout that was never saved");
  });
});

describe("an edit made while a copy or a revert is being written", () => {
  // The copy dialogs stay open (modal) until their copy lands, so nothing can be
  // edited behind them; the empty board's own Copy button has no dialog.
  test("stays when the copy lands: only the edits the operator agreed to lose go", async () => {
    upcomingPlans = PLANS_TWO_TYPES();
    layouts["b-right"] = [];
    typeLayouts = { "b-right|st-2": board("n") };
    let release!: () => void;
    holdBoardAction = new Promise<void>((r) => (release = r));
    await mount();
    await act(async () => {
      fireEvent.click(within(section("b-right")).getByRole("button", { name: /^Copy .* layout$/ }));
    });
    await settle();
    assert.equal(copyPosts().length, 1, "the copy is out");
    await click(within(section("b-right")).getByRole("button", { name: "Start blank" })); // made while it is written
    await act(async () => release());
    await settle();
    assert.ok(unsaved(), "the edit made while the copy was written was thrown away with it");
  });

  test("stays when the revert lands", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    let release!: () => void;
    holdBoardAction = new Promise<void>((r) => (release = r));
    await mount();
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    await choose(screen.getByRole("menuitem", { name: /^Revert/ }));
    await act(async () => {
      fireEvent.click(within(alertDialog()).getByRole("button", { name: "Revert" }));
    });
    await settle();
    await click(leftSlot());
    await act(async () => release());
    await settle();
    assert.ok(unsaved(), "the edit typed after the confirm was thrown away with the revert");
  });
});

describe("one write at a time", () => {
  const saveAllButton = () => screen.getByRole("button", { name: /^(Save all|Saving…)$/ }) as HTMLButtonElement;
  const planMenu = async (item: RegExp) => {
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    await choose(screen.getByRole("menuitem", { name: item }));
  };
  /** Answer a question if one was asked: the refusal under test is that none is. */
  const answer = async (label: string) => {
    const asked = document.querySelector("[role=alertdialog]");
    if (asked) await click(within(asked as HTMLElement).getByRole("button", { name: label }));
  };

  test("Save all and Discard are off while a revert is being written", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    let release!: () => void;
    holdBoardAction = new Promise<void>((r) => (release = r));
    await mount();
    await click(rightSlot()); // unsaved work, so Save all is on
    assert.equal(saveAllButton().disabled, false);
    await planMenu(/^Revert/);
    await act(async () => {
      fireEvent.click(within(alertDialog()).getByRole("button", { name: "Revert" }));
    });
    await settle();
    assert.equal(saveAllButton().disabled, true, "Save all was on while the revert was being written");
    assert.equal((screen.getByRole("button", { name: "Discard" }) as HTMLButtonElement).disabled, true, "Discard was on while the revert was being written");
    await act(async () => release());
    await settle();
    assert.equal(saveAllButton().disabled, false, "and on again once it landed");
  });

  test("Revert and Set as default wait for a Save all that is out", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    let release!: () => void;
    holdSave = new Promise<void>((r) => (release = r));
    await mount();
    await click(rightSlot());
    await act(async () => {
      fireEvent.click(saveAllButton());
    });
    await settle();
    await planMenu(/^Revert/);
    await answer("Revert");
    assert.equal(requests().filter((r) => r.method === "DELETE" && r.url.includes("/override/")).length, 0, "a revert was written during Save all");
    // Left wall's own Set as default: it has no unsaved edits, so nothing is saved first.
    await openMenu(screen.getByRole("button", { name: "Board actions for Left wall" }));
    await choose(screen.getByRole("menuitem", { name: "Set this board as the default" }));
    await answer("Set as default");
    assert.equal(requests().filter((r) => r.method === "POST" && r.url.endsWith("/promote")).length, 0, "a promote was written during Save all");
    await act(async () => release());
    await settle();
  });

  test("a copy waits for a Save all that is out", async () => {
    upcomingPlans = PLANS_TWO_TYPES();
    layouts["b-right"] = [];
    typeLayouts = { "b-right|st-2": board("n") };
    let release!: () => void;
    holdSave = new Promise<void>((r) => (release = r));
    await mount();
    await click(leftSlot());
    await act(async () => {
      fireEvent.click(saveAllButton());
    });
    await settle();
    await click(within(section("b-right")).getByRole("button", { name: /^Copy .* layout$/ }));
    await answer("Copy");
    assert.equal(copyPosts().length, 0, "a copy was written during Save all");
    await act(async () => release());
    await settle();
  });
});

describe("where Save all writes", () => {
  test("to the target the edits were made at, even while the editor has not been pinned back yet", async () => {
    planId = "p1";
    await mount();
    await click(leftSlot());
    // Another editor's guard holds the pin-back open (the guard API allows any
    // number); the page shows the next plan meanwhile.
    registerTargetGuard("another-editor", () => new Promise<boolean>(() => {}));
    try {
      planId = "p2";
      await frame();
      await click(screen.getByRole("button", { name: "Save all" }));
      assert.equal(sentBoards()[0]!.target.planId, "p1", "one week's edits were saved onto the next");
    } finally {
      registerTargetGuard("another-editor", null);
    }
  });

  test("a plan save carries the plan's date when the first board's layouts could not be read", async () => {
    planId = "p1";
    failing = new Set(["GET /api/boards/b-left/targets"]);
    await mount();
    await click(rightSlot());
    await click(screen.getByRole("button", { name: "Save all" }));
    assert.equal((sentBoards()[0]!.target as { sortDate?: string | null }).sortDate, "2026-09-13T14:00:00Z", "an undated override is one the prune cannot age out");
  });
});

describe("saved layouts written one at a time", () => {
  const three = (): SlotPreset[] =>
    ["One", "Two", "Three"].map((name, i) => ({ id: `p${i + 1}`, name, slots: board("q"), createdAt: "2026-04-02T00:00:00Z", boardId: "b-left" }) as SlotPreset);
  const shown = () => [...document.querySelectorAll("[data-saved-layout]")].map((el) => el.getAttribute("data-saved-layout")).join(",");

  /** Drag one saved layout's grip onto another's row (rows 50px apart). */
  async function dragRow(fromId: string, toId: string) {
    install();
    try {
      document.querySelectorAll("[data-saved-layout]").forEach((row, i) => {
        rects.set(row, { x: 0, y: i * 50, w: 300, h: 40 });
        rects.set(row.querySelector("button")!, { x: 0, y: i * 50, w: 20, h: 40 });
      });
      const s = centre(document.querySelector(`[data-saved-layout="${fromId}"] button`)!);
      const t = centre(document.querySelector(`[data-saved-layout="${toId}"]`)!);
      const grip = document.querySelector(`[data-saved-layout="${fromId}"] button`)!;
      await act(async () => {
        fireEvent.mouseDown(grip, { button: 0, clientX: s.x, clientY: s.y });
        fireEvent.mouseMove(document, { clientX: s.x, clientY: s.y + 8 });
      });
      await settle();
      await act(async () => {
        fireEvent.mouseMove(document, { clientX: t.x, clientY: t.y });
      });
      await settle();
      await act(async () => {
        fireEvent.mouseUp(document, { clientX: t.x, clientY: t.y });
      });
      await settle();
    } finally {
      uninstall();
    }
  }

  /** A reorder answer held until the returned function is called. */
  function hold(late: "refused" | "written" | "answered"): () => void {
    let release!: () => void;
    nextReorder.push({ late, until: new Promise<void>((r) => (release = r)) });
    return release;
  }

  test("two refused reorders leave the list as the server holds it, not as the first drag drew it", async () => {
    presets = three();
    const first = hold("refused");
    const second = hold("refused");
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    await dragRow("p3", "p1");
    await dragRow("p2", "p3");
    await act(async () => first());
    await settle();
    await act(async () => second());
    await settle();
    await settle();
    assert.equal(shown(), "p1,p2,p3", "a refusal put back a list the server never held");
  });

  test("the read-back after a refused reorder lands before the next write's answer", async () => {
    presets = three();
    const first = hold("refused");
    const second = hold("written"); // reaches the server after the read-back does
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    let releaseRead!: () => void;
    holdPresetsRead = new Promise<void>((r) => (releaseRead = r));
    await dragRow("p3", "p1");
    await dragRow("p2", "p3");
    await act(async () => first());
    await settle();
    await act(async () => second());
    await settle();
    await act(async () => releaseRead()); // the bank as it was before the second reorder
    await settle();
    await settle();
    assert.equal(shown(), presets.map((p) => p.id).join(","), "a read-back from before the next write landed after it");
  });

  test("answers are installed in the order the writes were sent", async () => {
    presets = three();
    const first = hold("answered");
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    await dragRow("p3", "p1");
    await dragRow("p2", "p3");
    await act(async () => first());
    await settle();
    await settle();
    assert.equal(shown(), presets.map((p) => p.id).join(","), "an older answer landed over a newer one");
  });
});

describe("saving a layout under a name", () => {
  test("Enter pressed twice saves one layout", async () => {
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    const field = screen.getByLabelText("Saved layout name");
    await act(async () => {
      fireEvent.change(field, { target: { value: "Christmas Eve" } });
    });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
      fireEvent.keyDown(field, { key: "Enter" });
    });
    await settle();
    assert.equal(posts("/api/presets/import").length, 1, "two layouts of the same name were saved");
    assert.equal(presets.length, 1);
  });
});

describe("importing a saved layout from a file", () => {
  async function importFile(text: string, name = "layout.json") {
    await mount();
    await click(screen.getByRole("button", { name: "Saved layouts" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File([text], name, { type: "application/json" })] } });
    });
    await settle();
  }

  test("a file holding null says it has no slots, and imports nothing", async () => {
    await importFile("null");
    assert.ok(document.body.textContent!.includes("That file doesn't contain slots."), "nothing was said");
    assert.equal(posts("/api/presets/import").length, 0);
  });

  test("a name that is not text is not sent: the file's name is", async () => {
    await importFile(JSON.stringify({ name: { evil: true }, slots: board("q") }), "Easter.slots.json");
    assert.equal(JSON.parse(posts("/api/presets/import")[0]!.body!).name, "Easter");
  });
});

describe("a failed board write is on /log, not only in a toast", () => {
  const logged = () => net.logs;
  const line = (start: string) => logged().find((l) => l.tag === "mic-slots" && l.message.startsWith(start));

  test("a board write that was refused (delete)", async () => {
    failing = new Set(["DELETE /api/boards/b-right"]);
    await mount();
    await openMenu(screen.getByRole("button", { name: "Board actions for Right wall" }));
    await choose(screen.getByRole("menuitem", { name: "Delete board…" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete board" }));
    assert.ok(line("could not delete the board"), `no /log line: ${JSON.stringify(logged())}`);
  });

  test("a copy whose source could not be read", async () => {
    upcomingPlans = PLANS_TWO_TYPES();
    failing = new Set(["GET /api/boards/b-left/targets"]);
    await mount();
    await copyEveryBoardFromYouth();
    assert.ok(line("could not read what to copy"), `no /log line: ${JSON.stringify(logged())}`);
  });

  test("a revert some boards refused", async () => {
    planId = "p1";
    overrides = { "b-left": board("o1 | o2") };
    failing = new Set(["DELETE /api/boards/b-left/override/p1"]);
    await mount();
    await openMenu(screen.getByRole("button", { name: "Plan board actions" }));
    await choose(screen.getByRole("menuitem", { name: /^Revert/ }));
    await click(within(alertDialog()).getByRole("button", { name: "Revert" }));
    await settle();
    assert.ok(line("could not revert every board"), `no /log line: ${JSON.stringify(logged())}`);
  });
});
