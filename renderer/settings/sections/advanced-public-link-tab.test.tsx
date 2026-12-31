// advanced-public-link-tab.test.tsx — the Public link card on Settings > Advanced.
//
// The card's own states and controls are covered in servicecue-public-link.test.tsx. What is
// asked here is that the Advanced page draws it on its own tab, mounted alone (nothing from the
// ServiceCue layouts page feeds it), that its switch writes, that "what the public sees" names
// the service types and layouts it publishes, and that Search finds it.
//
// NOT unit-tested here, driven in a browser instead (jsdom loads no stylesheet and lays
// nothing out): the card's padding inside the Advanced frame, and the tab's place in the bar.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: see servicecue-public-link.test.tsx.

import { strict as assert } from "node:assert";
import { after, afterEach, test, type TestContext } from "node:test";

import { fakeNetwork, reply } from "@main/services/fixtures/fake-network.js";
import { eventually, installRenderDom, settle, resetClientCaches } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { idleReads } from "../../test-fixtures/idle-reads.js";
import { serviceCueSettingsServer } from "../../test-fixtures/servicecue-server.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import type { ServiceCueLayout } from "../../../main/types/pco.js";
import type { SectionHandlers } from "../types.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, screen, fireEvent, client, act } = await appProviders();
const React = await import("react");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { routerAt } = await import("../../test-fixtures/router.js");
const { AdvancedSection } = await import("./advanced-section.js");
const { ADVANCED_TABS } = await import("./advanced-settings.js");

after(teardown);
afterEach(async () => {
  await settle();
  await resetClientCaches();
});

/** `eventually` already polls inside act; a second scope around it would nest every one of its own. */
const waitFor = (check: () => unknown) => eventually(check);

const LAYOUTS: ServiceCueLayout[] = [
  { id: "l-audio", name: "Audio", order: 0, columnRoles: [] },
  { id: "l-light", name: "Lighting", order: 1, columnRoles: [] },
];
const TYPES = [{ id: "sun", name: "Sunday Morning" }, { id: "wed", name: "Wednesday Night" }];
let typesNow: (() => unknown) | null = null;
afterEach(() => void (typesNow = null));
const HOST_NAMES = "GET /api/security/host-names";
const ORIGIN = "https://servicecue.example-account.example";

/** The server's publish settings, which a write changes as the real route does. `refuse` are the reads that fail,
 *  `hostNames` what the page's host names read answers, `ticked` the landing page's service types. */
function publishServer(t: TestContext, refuse: readonly ("layouts" | "config" | "types" | "types-unanswered")[] = [], hostNames: unknown = idleReads(HOST_NAMES)[HOST_NAMES], ticked: string[] = ["sun"], pcoConfigured = true) {
  let dto = { enabled: false, url: "", token: "", status: { enabled: false, state: "off", lastSentAt: null, lastError: null, sourceProblem: null, counts: { types: 0, plans: 0, layouts: 0 }, now: 0 }, deploy: { state: "off" } };
  const saves: Record<string, unknown>[] = [];
  const server = serviceCueSettingsServer({ layouts: LAYOUTS, shown: ticked, types: TYPES, pcoConfigured });
  const net = fakeNetwork(
    {
      ...server.routes,
      // The list, answered as a test says from `typesNow` on (an account change).
      "GET /api/service-types": () => typesNow?.() ?? TYPES,
      // What the Advanced page reads beside the card it shows.
      ...idleReads("GET /api/update/status"),
      [HOST_NAMES]: () => hostNames,
      ...Object.fromEntries(refuse.filter((read) => read !== "types-unanswered").map((read) => [read === "types" ? "GET /api/service-types" : `GET /api/servicecue/${read}`, () => reply(500, { error: "boom" })])),
      ...(refuse.includes("types-unanswered") ? { "GET /api/service-types": () => new Promise(() => {}) } : {}),
      "POST /api/servicecue/publish/test": { ok: true, message: "Reached the page." },
      "GET /api/servicecue/publish": () => dto,
      "POST /api/servicecue/publish": (req) => {
        const body = req.body as Record<string, unknown>;
        saves.push(body);
        dto = {
          ...dto,
          url: typeof body.url === "string" ? body.url : dto.url,
          token: typeof body.token === "string" ? "••••" : dto.token,
          enabled: typeof body.enabled === "boolean" ? body.enabled : dto.enabled,
        };
        dto.status = { ...dto.status, enabled: dto.enabled, state: dto.enabled ? "publishing" : "off" };
        return dto;
      },
    },
    t,
  );
  return { saves, net };
}

/** With a router, as in the app: a note on the card can carry an in-app link. */
function mount(tab: string, onTabChange?: (t: string) => void) {
  const section = React.createElement(AdvancedSection, {
    tab,
    onTabChange,
    stageState: { pcoConfigured: true } as never,
    updateStatus: null,
    handlers: {} as unknown as SectionHandlers,
  });
  render(React.createElement(RouterContextProvider, { router: routerAt("/settings/advanced", "/settings/advanced", "/servicecue/presets"), children: section } as never));
}

const sw = () => screen.getByRole("switch", { name: "Publish ServiceCue to the web" }) as HTMLButtonElement;

test("the tab is after Network, at /settings/advanced/public-link", () => {
  const ids = ADVANCED_TABS.map((t) => t.id);
  assert.equal(ids[ids.indexOf("network") + 1], "public-link");
});

test("the Public link tab draws the card alone, and its switch publishes", async (t) => {
  const s = publishServer(t);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  assert.equal(screen.getByRole("tab", { selected: true }).textContent?.trim(), "Public link");
  assert.equal(sw().disabled, true, "the switch waits for an address and a token");
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  assert.equal(sw().disabled, false);
  fireEvent.click(sw());
  await waitFor(() => assert.equal(sw().getAttribute("aria-checked"), "true"));
  assert.equal(s.saves.some((b) => b.enabled === true && b.url === ORIGIN), true, "the switch never wrote");
});

test("what the public sees names the landing page's types and the layouts, read by the tab itself", async (t) => {
  publishServer(t);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  const region = () => (screen.getByRole("region", { name: "Public link" }).textContent ?? "");
  await waitFor(() => assert.ok(region().includes("Sunday Morning · follows Landing page"), region()));
  assert.ok(region().includes("Audio, Lighting, All columns · every ServiceCue layout"), region());
});

test("a ticked type Planning Center no longer lists is named, and is not among what the public sees", async (t) => {
  publishServer(t, [], undefined, ["99", "sun"]);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  const region = () => (screen.getByRole("region", { name: "Public link" }).textContent ?? "");
  await waitFor(() => assert.ok(region().includes("Ticked on the landing page: 99 (not in Planning Center)."), region()));
  assert.ok(region().includes("Sunday Morning · follows Landing page"), region());
});

test("a list of service types that could not be read calls no ticked type gone", async (t) => {
  publishServer(t, ["types"], undefined, ["99", "sun"]);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  const region = () => (screen.getByRole("region", { name: "Public link" }).textContent ?? "");
  await waitFor(() => assert.ok(region().includes("Couldn't load the service types"), region()));
  assert.doesNotMatch(region(), /not in Planning Center/);
});

test("the switch still publishes when the page's host names cannot be read", async (t) => {
  // An answer without its lists is a failed read (host-names-query.ts), and it is not this tab's business.
  const s = publishServer(t, [], {});
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  await waitFor(() => assert.ok(s.net.sent(HOST_NAMES).length > 0));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  await waitFor(() => assert.equal(sw().getAttribute("aria-checked"), "true"));
  assert.equal(s.saves.some((b) => b.enabled === true && b.url === ORIGIN), true, "the switch never wrote");
});

test("Search finds the Public link card", async (t) => {
  publishServer(t);
  mount("search");
  await waitFor(() => screen.getByRole("searchbox"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "cloudflare" } });
  await waitFor(() => assert.ok(sw()));
});

/** Turns the card on against a server that refuses `refuse`, and says what "what the public sees" holds. */
async function publishingWithout(t: TestContext, refuse: ("layouts" | "config" | "types-unanswered")[]): Promise<string> {
  publishServer(t, refuse);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  const region = () => screen.getByRole("region", { name: "Public link" }).textContent ?? "";
  await waitFor(() => assert.ok(region().includes("What the public sees"), region()));
  return region();
}

test("a layouts read that fails says so, and the layouts line is not drawn as if there were none", async (t) => {
  const summary = await publishingWithout(t, ["layouts"]);
  assert.ok(summary.includes("Couldn't load the layouts, so this list is incomplete."), summary);
  assert.equal(summary.includes("every ServiceCue layout"), false, "the layouts line was drawn from a failed read");
  assert.ok(summary.includes("Sunday Morning"), "the service types line went with it");
});

test("service types still being read are not drawn as none yet", async (t) => {
  const summary = await publishingWithout(t, ["types-unanswered"]);
  assert.ok(summary.includes("Loading service types…"), summary);
  assert.equal(summary.includes("No service types yet"), false, "the types line was drawn before the read answered");
});

test("with Planning Center off, the types line is not left loading", async (t) => {
  publishServer(t, [], undefined, ["sun"], false);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  const region = () => screen.getByRole("region", { name: "Public link" }).textContent ?? "";
  await waitFor(() => assert.ok(region().includes("What the public sees"), region()));
  assert.equal(region().includes("Loading service types"), false);
  assert.ok(region().includes("No service types yet"), region());
});

test("when the account changes, a ticked type is not called gone on the old list while the new one is read", async (t) => {
  publishServer(t, [], undefined, ["99", "sun"]);
  mount("public-link");
  await waitFor(() => assert.ok(sw()));
  fireEvent.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
  fireEvent.change(screen.getByLabelText(/^Publishing token/), { target: { value: "t".repeat(40) } });
  fireEvent.click(sw());
  const region = () => screen.getByRole("region", { name: "Public link" }).textContent ?? "";
  await waitFor(() => assert.ok(region().includes("99 (not in Planning Center)"), region()));
  let land: (types: unknown) => void = () => {};
  typesNow = () => new Promise((resolve) => (land = resolve));
  await act(async () => void client().invalidateQueries({ queryKey: ["stage:listServiceTypes"] }));
  await waitFor(() => assert.equal(region().includes("not in Planning Center"), false, region()));
  await act(async () => land([...TYPES, { id: "99", name: "Ninety-nine" }]));
  await waitFor(() => assert.ok(region().includes("Ninety-nine"), region()));
  assert.equal(region().includes("not in Planning Center"), false, region());
});

test("a service types read that fails says so, and the types line is not drawn as if there were none", async (t) => {
  const summary = await publishingWithout(t, ["config"]);
  assert.ok(summary.includes("Couldn't load the service types, so this list is incomplete."), summary);
  assert.equal(summary.includes("No service types yet"), false, "the types line was drawn from a failed read");
  assert.equal(summary.includes("follows Landing page"), false);
  assert.ok(summary.includes("every ServiceCue layout"), "the layouts line went with it");
});
