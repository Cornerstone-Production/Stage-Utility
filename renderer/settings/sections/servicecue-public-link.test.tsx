// servicecue-public-link.test.tsx — the "Public link" card, in the three states the
// approved mockup draws, and the controls that move between them.
//
// Driven through the real component with the network stood in for, a server that keeps its
// own state: a write changes what the next read answers, as the real routes do. The
// words are the mockup's, asserted as written, because they are the spec.
//
// What jsdom cannot see — that the card matches the mockup's spacing, type and
// colour in light and dark — is not unit-tested here; it was driven in a browser.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects `actual`
// to build its failure message, and inspecting a live jsdom element does not finish
// in any useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply, type FakeNetwork } from "@main/services/fixtures/fake-network";
import { eventually, installRenderDom, settle, mountInAct } from "../../test-dom.js";
import { alerts } from "../../test-fixtures/alerts.js";
import { idleReads } from "../../test-fixtures/idle-reads.js";

const teardown = installRenderDom();

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { render, screen, cleanup, fireEvent, act, within } = await appProviders();
const React = await import("react");
const { PublicLinkCard, PublicLinkStatusRow, ProblemText, sentAgo } = await import("./servicecue-public-link.js");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { routerAt } = await import("../../test-fixtures/router.js");
const { FORM_MASK, MASK } = await import("../../../main/services/mask.js");

/** A secret field showing a stored secret: empty, with the mask as its placeholder, never as its value. */
const STORED = { value: "", placeholder: FORM_MASK };
const shown = (el: HTMLInputElement) => ({ value: el.value, placeholder: el.placeholder });
const { checkPublishToken } = await import("../../../main/services/servicecue-publish-rules.js");
import type { DeployStatus } from "../../../main/types/servicecue-publish-status.js";

after(teardown);

const ORIGIN = "https://servicecue.example-account.example";
const NOW = 1_800_000_000_000;

type Dto = {
  enabled: boolean;
  url: string;
  token: string;
  status: {
    enabled: boolean;
    state: "off" | "publishing" | "problem";
    lastSentAt: number | null;
    lastError: { kind: string; status?: number; message: string } | null;
    sourceProblem: { message: string } | null;
    counts: { types: number; plans: number; layouts: number };
    now: number;
  };
  deploy: DeployStatus;
  dropped?: { ok: true } | { ok: false; message: string };
};

/** Keeping the page up to date, with no API token: what every fixture carries unless it says otherwise. */
const NO_DEPLOY: DeployStatus = {
  state: "off",
  accountId: "",
  token: "",
  bundle: { build: "3f2a91c", version: "1.28.0" },
  noBundle: null,
  runningVersion: "1.28.0",
  page: null,
  files: null,
  waitingFor: null,
  waitingUntil: null,
  liveReasons: null,
  error: null,
  now: NOW,
};

const off = (): Dto => ({
  enabled: false,
  url: "",
  token: "",
  status: { enabled: false, state: "off", lastSentAt: null, lastError: null, sourceProblem: null, counts: { types: 0, plans: 0, layouts: 0 }, now: NOW },
  deploy: NO_DEPLOY,
});

const publishing = (over: Partial<Dto["status"]> = {}): Dto => ({
  enabled: true,
  url: ORIGIN,
  token: MASK,
  status: {
    enabled: true,
    state: "publishing",
    lastSentAt: NOW - 8_000,
    lastError: null,
    sourceProblem: null,
    counts: { types: 4, plans: 11, layouts: 4 },
    now: NOW,
    ...over,
  },
  deploy: NO_DEPLOY,
});

const AUTH_PROBLEM = { kind: "auth", status: 401, message: "The page answered 401: it did not accept the publishing token." };
const problem = (): Dto =>
  publishing({ state: "problem", lastSentAt: NOW - 6 * 60_000, lastError: AUTH_PROBLEM });

interface Server {
  dto: Dto;
  /** Every POST, as [what, body], in order. */
  readonly posts: [string, Record<string, unknown>][];
  /** What the connection test answers. */
  test: unknown;
  /** What a settings write answers, from the body it was sent. */
  save: (body: Record<string, unknown>) => Dto;
  failRead: boolean;
  /** When set, a settings write fails as a dead network does. */
  dropSave: boolean;
  /** How many reads of the settings have been made, and how long each takes to answer. */
  readonly reads: number;
  slowRead: number;
  /** How long a settings write takes to land: the server changes what it holds only when it does. */
  slowSave: number;
  /** When set, a settings write is refused with this message, as the route refuses a bad token or address. */
  refuseSave: string | null;
  /** When set, a Cloudflare credentials write is refused with this message. */
  refuseCredentials: string | null;
  /** When set, Generate token is refused with this status and outcome. */
  generateRefusal: { status: number; generate: { kind: string; [k: string]: unknown } } | null;
}

let server: Server;
let net: FakeNetwork;

/** The writes the card makes, by what each is. */
const WRITES = {
  "POST /api/servicecue/publish/test": "test",
  "POST /api/servicecue/publish/deploy-credentials": "credentials",
  "POST /api/servicecue/publish/generate-token": "generate",
  "POST /api/servicecue/publish": "save",
} as const;

beforeEach((t) => {
  server = {
    dto: off(),
    get posts() {
      return net.requests.flatMap((r) => (r.route && r.route in WRITES ? [[WRITES[r.route as keyof typeof WRITES], (r.body ?? {}) as Record<string, unknown>] as [string, Record<string, unknown>]] : []));
    },
    test: { ok: true, message: "Reached the page: it holds 0 documents and 0 images." },
    save: (body) => {
      const token = typeof body.token === "string" ? MASK : server.dto.token;
      const url = typeof body.url === "string" ? body.url : server.dto.url;
      const enabled = typeof body.enabled === "boolean" ? body.enabled : server.dto.enabled;
      return enabled ? { ...publishing(), url, token } : { ...off(), url, token };
    },
    failRead: false,
    dropSave: false,
    get reads() {
      return net.sent("GET /api/servicecue/publish").length;
    },
    slowRead: 0,
    slowSave: 0,
    refuseSave: null,
    refuseCredentials: null,
    generateRefusal: null,
  };
  net = fakeNetwork(
    {
      "POST /api/servicecue/publish/test": () => server.test,
      "POST /api/servicecue/publish/deploy-credentials": (req) => {
        if (server.refuseCredentials) return reply(400, { error: server.refuseCredentials });
        server.dto = { ...server.dto, deploy: { ...NO_DEPLOY, state: "unchecked", accountId: String((req.body as Record<string, unknown>).accountId), token: MASK } };
        return server.dto;
      },
      "POST /api/servicecue/publish/generate-token": () => {
        if (server.generateRefusal) return reply(server.generateRefusal.status, { ...server.dto, generate: server.generateRefusal.generate, error: "refused", code: server.generateRefusal.generate.kind });
        server.dto = { ...server.dto, token: MASK };
        return { ...server.dto, generate: { kind: "ok", at: NOW } };
      },
      "POST /api/servicecue/publish": (req) => {
        if (server.dropSave) throw new TypeError("fetch failed");
        const body = req.body as Record<string, unknown>;
        if (server.refuseSave) return reply(400, { error: server.refuseSave });
        if (server.slowSave > 0) {
          return new Promise((resolve) => setTimeout(() => {
            server.dto = server.save(body);
            resolve(server.dto);
          }, server.slowSave));
        }
        server.dto = server.save(body);
        return server.dto;
      },
      "GET /api/servicecue/publish": () => {
        if (server.failRead) throw new TypeError("fetch failed");
        // What the server held when the read was made, delivered later: a read in flight across a write.
        const held = server.dto;
        return server.slowRead > 0 ? new Promise((resolve) => setTimeout(() => resolve(held), server.slowRead)) : held;
      },
      "GET /api/update/status": { ...idleReads("GET /api/update/status")["GET /api/update/status"], branch: "beta" },
    },
    t,
  );
});

const NAMES = {
  typeNames: ["Weekend", "Salt", "Youth", "Special Events"],
  layoutNames: ["Audio", "Video", "Lighting"],
};

const INTEGRATIONS = "/settings/integrations";
let router: ReturnType<typeof routerAt>;

/** The card with a router for its link. */
function inApp(card: React.ReactElement): React.ReactElement {
  router = routerAt("/servicecue/manage", "/servicecue/manage", INTEGRATIONS);
  return React.createElement(RouterContextProvider, { router, children: card } as never);
}

async function mount(over: Partial<React.ComponentProps<typeof PublicLinkCard>> = {}): Promise<void> {
  await mountInAct(render, inApp(React.createElement(PublicLinkCard, { ...NAMES, ...over })));
  await eventually(() => assert.ok(screen.getByRole("switch", { name: "Publish ServiceCue to the web" })));
  await settle();
}

/** Every event is fired inside an awaited act, so what it sets going (a test of the page, a save, a refetch) lands
 *  inside it. A bare fireEvent leaves those updates outside, as an act() warning. */
const fire = {
  click: (el: Element) => act(async () => void fireEvent.click(el)),
  change: (el: Element, init: Parameters<typeof fireEvent.change>[1]) => act(async () => void fireEvent.change(el, init)),
  blur: (el: Element, init?: Parameters<typeof fireEvent.blur>[1]) => act(async () => void fireEvent.blur(el, init)),
  focus: (el: Element) => act(async () => void fireEvent.focus(el)),
  keyDown: (el: Element, init: Parameters<typeof fireEvent.keyDown>[1]) => act(async () => void fireEvent.keyDown(el, init)),
};

const card = () => screen.getByRole("region", { name: "Public link" });
const sw = () => screen.getByRole("switch", { name: "Publish ServiceCue to the web" }) as HTMLButtonElement;
/** Which of the three states the card is drawn in. */
const stateOf = () => card().getAttribute("data-state");
/** The card's words in reading order, the way a person would read them: one space
 *  between the pieces of markup, none before punctuation. */
function text(): string {
  const walker = document.createTreeWalker(card(), NodeFilter.SHOW_TEXT);
  const words: string[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) words.push(n.textContent ?? "");
  return words.join(" ").replace(/\s+/g, " ").replace(/ ([:.,;])/g, "$1").trim();
}
/** What the card says before the setup fields, in reading order: its title, the one line
 *  that warns what a public page shows (finding 4), then the pill naming its state. */
const WARNING = "Every note on these plans is public to anyone with the link.";
const head = (pill: string) => `Public link ${WARNING} ${pill}`;
/** A token the card accepts: the rule is 32 characters, so a short one is padded out. */
const long = (token: string) => token.padEnd(32, "x");
/** A field by its label, which also holds its hint: "Page address" + "Your Cloudflare Worker". */
const input = (label: string) => screen.getByLabelText(new RegExp(`^${label}`)) as HTMLInputElement;

/** What the server says to a token under 32 characters (servicecue-publish-routes.ts). */
const SHORT_TOKEN = "The publishing token has to be at least 32 characters: the page treats a shorter one as not set.";

const AUTH_TEXT =
  "Cloudflare answered 401: the publishing token doesn't match the one set on the page. Enter it again below. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.";

/** The words of the first mockup paragraph, as written there. */
const LEAD =
  "Anyone with the link sees ServiceCue as it is here: every service type on the landing page, every layout, the live item and countdown. No login. Editing stays in the building.";

describe("Not set up", () => {
  test("is the mockup: Off, the setup fields, and a switch that waits for both", async () => {
    await mount();
    assert.ok(text().startsWith(head("Off")), text());
    assert.equal(stateOf(), "off");
    assert.ok(text().includes(LEAD));
    assert.equal(sw().getAttribute("aria-checked"), "false");
    assert.equal(sw().disabled, true);

    assert.ok(screen.getByText("Your Cloudflare Worker"));
    assert.ok(screen.getByText("The same one set on the page"));
    assert.equal(input("Page address").getAttribute("placeholder"), "https://servicecue.your-account.workers.dev");
    assert.equal(input("Publishing token").getAttribute("placeholder"), "Paste the token");
    assert.equal(input("Publishing token").type, "password");
    assert.ok(text().includes("The switch turns on once both are filled in. Setting up the page takes one command; the guide walks through it."));

    // None of what a card that is publishing shows.
    for (const absent of ["Copy", "QR code", "What the public sees", "Cloudflare connection", "Last sent"]) {
      assert.equal(text().includes(absent), false, `"${absent}" is shown before anything is set up`);
    }
    assert.equal(alerts(), "");
  });

  test("links to the setup guide on the branch this build came from", async () => {
    await mount();
    const a = await eventually(() => {
      const el = screen.getByRole("link", { name: "Setup guide" }) as HTMLAnchorElement;
      assert.equal(el.href, "https://github.com/Cornerstone-Production/Stage-Utility/blob/beta/docs/ops/servicecue-on-the-web.md");
      return el;
    });
    assert.equal(a.target, "_blank");
    assert.match(a.rel, /noreferrer/);
  });

  test("the publishing token field is masked and asks the browser not to offer it to a password manager", async () => {
    await mount();
    const el = input("Publishing token");
    assert.equal(el.type, "password");
    assert.equal(el.autocomplete, "new-password", "autoComplete=off is ignored on a password field, so the token can land in the password manager");
  });

  test("puts a stored token back when its field is emptied and left, so the switch can still turn on", async () => {
    server.dto = { ...off(), url: ORIGIN, token: MASK };
    await mount();
    assert.equal(sw().disabled, false);
    await fire.keyDown(input("Publishing token"), { key: "Backspace" });
    assert.equal(sw().disabled, true, "an emptied field is not the stored token while it is being edited");
    await fire.blur(input("Publishing token"));
    await settle();
    assert.deepEqual(shown(input("Publishing token")), STORED, "the field stayed blank with the token still stored");
    assert.equal(sw().disabled, false, "the switch stayed off with a token stored");
    assert.deepEqual(server.posts, []);
  });

  test("a stored token does not turn the switch on for an address it was not saved for, and says why", async () => {
    server.dto = { ...off(), url: ORIGIN, token: MASK };
    await mount();
    assert.equal(sw().disabled, false);
    await fire.change(input("Page address"), { target: { value: "https://another.example-account.example" } });
    assert.equal(sw().disabled, true, "the server refuses a saved token for another address");
    assert.match(text(), /A different address needs its token: paste it again\./);
    await fire.change(input("Page address"), { target: { value: ORIGIN } });
    assert.equal(sw().disabled, false, "the saved address has its token back");
  });

  test("turns on once both fields are filled, and not before", async () => {
    await mount();
    await fire.change(input("Page address"), { target: { value: ORIGIN } });
    assert.equal(sw().disabled, true, "the switch turned on with an address and no token");
    await fire.change(input("Publishing token"), { target: { value: "  " } });
    assert.equal(sw().disabled, true, "a token of spaces counts as a token");
    await fire.change(input("Publishing token"), { target: { value: long("tok-typed") } });
    assert.equal(sw().disabled, false);
    await fire.change(input("Page address"), { target: { value: "" } });
    assert.equal(sw().disabled, true, "the switch stayed on with the address cleared");
  });

  test("tests the page first, then saves and publishes: the switch is the connection test", async () => {
    await mount();
    await fire.change(input("Page address"), { target: { value: ORIGIN } });
    await fire.change(input("Publishing token"), { target: { value: long("tok-typed") } });
    await fire.click(sw());
    await eventually(() => assert.ok(text().startsWith(head("Publishing")), text()));
    assert.deepEqual(server.posts, [
      ["test", { url: ORIGIN, token: long("tok-typed") }],
      ["save", { url: ORIGIN, token: long("tok-typed"), enabled: true }],
    ]);
    // Typed over, then read back: the token is not on the page, only that one is stored.
    assert.equal(sw().getAttribute("aria-checked"), "true");
    assert.equal(text().includes("tok-typed"), false);
  });

  // [when, what the connection test answers, the token typed, what the card says]
  const REFUSED: [string, Record<string, unknown>, string, RegExp][] = [
    ["the page does not accept the token", { ok: false, kind: "auth", status: 401, message: "m" }, "tok-wrong", /^Cloudflare answered 401: the publishing token doesn't match/],
    // The page treats a token under 32 characters as none and answers 503 to everything, so the server refuses
    // one at the connection test and the card says what it said.
    ["the server still refuses a token the card let through", { ok: false, kind: "config", message: SHORT_TOKEN }, "too-short", new RegExp(`^${SHORT_TOKEN}$`)],
    ["the page has no token of its own", { ok: false, kind: "no-token", status: 503, message: "m" }, "tok-unset-on-page", /^The page answered 503: it has no token set, or one under 32 characters/],
    ["nobody answers at the address", { ok: false, kind: "unreachable", message: "getaddrinfo ENOTFOUND nowhere.example" }, "tok", /^This server couldn't reach the page: getaddrinfo ENOTFOUND nowhere\.example\. Check the address below/],
  ];
  for (const [when, answer, token, says] of REFUSED) {
    test(`stays off, saves nothing and says why, when ${when}`, async () => {
      server.test = answer;
      await mount();
      await fire.change(input("Page address"), { target: { value: ORIGIN } });
      await fire.change(input("Publishing token"), { target: { value: long(token) } });
      await fire.click(sw());
      await eventually(() => assert.match(alerts(), says));
      assert.deepEqual(server.posts.map(([p]) => p), ["test"], "an address that failed its test was saved and switched on");
      assert.ok(text().startsWith(head("Off")), text());
      assert.equal(input("Page address").value, ORIGIN, "what was typed is kept for another try");
    });
  }

  test("shows a write that failed instead of letting the switch sit where it was", async () => {
    await mount();
    server.dropSave = true;
    await fire.change(screen.getByLabelText(/^Page address/), { target: { value: ORIGIN } });
    await fire.change(screen.getByLabelText(/^Publishing token/), { target: { value: long("tok") } });
    await fire.click(sw());
    await eventually(() => assert.ok(alerts().length > 0, "nothing says the switch did not take"));
    assert.ok(text().startsWith(head("Off")));
  });
});

describe("Not set up, making the token here", () => {
  const ACCOUNT = "0123456789abcdef0123456789abcdef";
  const CF_TOKEN = "cf-token-typed-0123456789abcdef";
  const openIt = () => fire.click(screen.getByRole("button", { name: "Or make one here" }));
  const heading = () => screen.queryByRole("heading", { name: "Make the token from this server" });

  test("Or make one here opens the Cloudflare fields and Generate token, and Paste a token instead puts the link back", async () => {
    await mount();
    assert.equal(heading(), null);
    await openIt();
    assert.ok(heading());
    assert.ok(
      text().includes(
        "Make the token from this server Connect the page's Cloudflare Worker and this server makes the publishing token, sets it on the page and saves it. The same connection keeps the page up to date after each update. Clear the API token to stop.",
      ),
      text(),
    );
    assert.equal(document.activeElement?.id, "pl-cf-acct", "the account ID does not take focus");
    // Disabled, with the reason, until both are filled.
    const button = () => screen.getByRole("button", { name: "Generate token" }) as HTMLButtonElement;
    assert.ok(text().includes("Generate token Needs the Cloudflare account ID and API token above."), text());
    assert.equal(button().disabled, true);
    assert.equal(button().getAttribute("aria-describedby"), "pl-gen-why");
    await fire.change(screen.getByLabelText("Cloudflare account ID"), { target: { value: ACCOUNT } });
    assert.equal(button().disabled, true, "enabled with the API token still empty");
    await fire.change(screen.getByLabelText("API token"), { target: { value: CF_TOKEN } });
    assert.equal(button().disabled, false);
    assert.ok(text().includes("Generate token Makes a token, sets it on the page with the Cloudflare token below and saves it here. You never copy it."), text());
    assert.equal(screen.queryByRole("button", { name: "Or make one here" }), null);
    await fire.click(screen.getByRole("button", { name: "Paste a token instead" }));
    assert.equal(heading(), null);
    assert.ok(screen.getByRole("button", { name: "Or make one here" }));
    assert.deepEqual(server.posts, []);
  });

  test("Generate token saves the address, then the credentials, then makes the token, asks nothing, and the switch can turn on", async () => {
    await mount();
    await fire.change(input("Page address"), { target: { value: ORIGIN } });
    await openIt();
    await fire.change(screen.getByLabelText("Cloudflare account ID"), { target: { value: ACCOUNT } });
    await fire.change(screen.getByLabelText("API token"), { target: { value: CF_TOKEN } });
    assert.equal(sw().disabled, true);
    await fire.click(screen.getByRole("button", { name: "Generate token" }));
    await eventually(() => assert.match(text(), /Token made, set on the page and saved here at .+\. Turn publishing on above\./));
    assert.deepEqual(server.posts, [
      ["save", { url: ORIGIN }],
      ["credentials", { accountId: ACCOUNT, token: CF_TOKEN }],
      ["generate", {}],
    ]);
    assert.equal(screen.queryByRole("alertdialog"), null);
    assert.ok(text().includes("Saved. The page takes it."), text());
    assert.deepEqual(shown(input("Publishing token")), STORED);
    assert.deepEqual(shown((screen.getByLabelText("API token") as HTMLInputElement)), STORED, "the API token saved still shows as typed, not as stored");
    assert.equal(sw().disabled, false, "the switch cannot be turned on with the token made here");
    assert.equal(screen.queryByRole("button", { name: "Paste a token instead" }), null);
    assert.equal(text().includes(CF_TOKEN), false);
  });

  test("asks first when a token is already saved, though publishing is off, and keeping it sends nothing", async () => {
    server.dto = { ...off(), url: ORIGIN, token: MASK };
    await mount();
    await openIt();
    await fire.change(screen.getByLabelText("Cloudflare account ID"), { target: { value: ACCOUNT } });
    await fire.change(screen.getByLabelText("API token"), { target: { value: CF_TOKEN } });
    await fire.click(screen.getByRole("button", { name: "Generate token" }));
    const d = await screen.findByRole("alertdialog");
    assert.match(d.textContent ?? "", /Replace the publishing token\?/);
    await act(async () => {
      fireEvent.click(within(d).getByRole("button", { name: "Keep the current token" }));
      await settle();
    });
    assert.deepEqual(server.posts, [], "the saved token was replaced without asking");
  });

  // Nothing was publishing in setup: its notes do not say the current token still works, or that publishing stopped.
  const SETUP_NOTES: [number, Record<string, unknown>, string][] = [
    [
      502,
      { kind: "refused", message: "Authentication error", step: "set the secret", code: 10000, status: 403, unsure: false },
      "Cloudflare refused the API token, so nothing changed: no token was set. Check the token has the Workers Editor role on the servicecue Worker. (set the secret, Cloudflare code 10000) Try again",
    ],
    [
      502,
      { kind: "cloudflare", message: "bad binding", step: "set the secret", code: 10021, status: 400, unsure: false },
      "Cloudflare couldn't set the new token, so nothing changed: no token was set. bad binding. (set the secret, Cloudflare code 10021) Try again",
    ],
    [
      502,
      { kind: "not-accepted", tries: 5, afterSec: 30, reached: false },
      "Cloudflare set the new token, but the page could not be reached in 30 s, so it was not saved here. Generate again to set and check a fresh one. Generate again",
    ],
    [
      500,
      { kind: "save-failed", reason: "The server's disk is full. The log page has the cause." },
      "The page took the new token, but saving it here failed twice: The server's disk is full. The log page has the cause. Generate again once it can be saved. Generate again",
    ],
  ];
  for (const [status, generate, words] of SETUP_NOTES) {
    test(`says a ${String(generate.kind)} failure in setup without what is only true while publishing`, async () => {
      server.generateRefusal = { status, generate: generate as { kind: string } };
      await mount();
      await fire.change(input("Page address"), { target: { value: ORIGIN } });
      await openIt();
      await fire.change(screen.getByLabelText("Cloudflare account ID"), { target: { value: ACCOUNT } });
      await fire.change(screen.getByLabelText("API token"), { target: { value: CF_TOKEN } });
      await fire.click(screen.getByRole("button", { name: "Generate token" }));
      await eventually(() => assert.ok(text().includes(words), text()));
    });
  }

  test("for a new address, asks to move off the old one, and waits for credentials typed for the new one", async () => {
    // Publishing off, the old address still holding its token and its Cloudflare connection.
    server.dto = { ...off(), url: ORIGIN, token: MASK, deploy: { ...NO_DEPLOY, state: "unchecked", accountId: ACCOUNT, token: MASK } };
    const MOVED = "https://servicecue.moved.example";
    await mount();
    await fire.change(input("Page address"), { target: { value: MOVED } });
    await openIt();
    const button = () => screen.getByRole("button", { name: "Generate token" }) as HTMLButtonElement;
    assert.equal((screen.getByLabelText("API token") as HTMLInputElement).value, "", "the old address's API token is offered for the new one");
    assert.equal(button().disabled, true, "the old address's Cloudflare connection counts for the new one");
    await fire.change(screen.getByLabelText("Cloudflare account ID"), { target: { value: ACCOUNT } });
    await fire.change(screen.getByLabelText("API token"), { target: { value: CF_TOKEN } });
    await fire.click(button());
    const d = await screen.findByRole("alertdialog");
    assert.match(d.textContent ?? "", /Remove the Cloudflare connection\?/);
    await act(async () => {
      fireEvent.click(within(d).getByRole("button", { name: "Change the address" }));
      await settle();
    });
    await eventually(() => assert.match(text(), /Token made, set on the page and saved here at/));
    assert.deepEqual(server.posts, [
      ["save", { url: MOVED }],
      ["credentials", { accountId: ACCOUNT, token: CF_TOKEN }],
      ["generate", {}],
    ]);
  });

  test("a refused Cloudflare connection is said in the block, and no token is made", async () => {
    server.refuseCredentials = "The Cloudflare account ID is 32 letters and digits (Workers & Pages, on the right of the page).";
    await mount();
    await fire.change(input("Page address"), { target: { value: ORIGIN } });
    await openIt();
    await fire.change(screen.getByLabelText("Cloudflare account ID"), { target: { value: "abc" } });
    await fire.change(screen.getByLabelText("API token"), { target: { value: CF_TOKEN } });
    await fire.click(screen.getByRole("button", { name: "Generate token" }));
    await eventually(() => assert.ok(alerts().includes(server.refuseCredentials!), alerts()));
    assert.deepEqual(server.posts.map(([p]) => p), ["save", "credentials"]);
    assert.ok(screen.getByRole("button", { name: "Generate token" }), "the button went with the refusal");
  });
});

describe("Publishing", () => {
  beforeEach(() => {
    server.dto = publishing();
  });

  test("is the mockup: the link, what was sent, and what the public sees", async () => {
    await mount();
    assert.ok(text().startsWith(head("Publishing")), text());
    assert.equal(stateOf(), "publishing");
    assert.equal(sw().getAttribute("aria-checked"), "true");
    assert.equal(sw().disabled, false);
    assert.ok(text().includes(LEAD));
    assert.ok(text().includes(`${ORIGIN}/servicecue`));
    assert.ok(text().includes("Last sent 8 s ago"), text());
    assert.ok(text().includes("4 service types"));
    assert.ok(text().includes("11 plans in the next 60 days"));
    assert.ok(text().includes("4 layouts"));
    assert.ok(text().includes("What the public sees"));
    assert.ok(text().includes('Weekend, Salt, Youth, Special Events · follows Landing page'), text());
    assert.ok(text().includes("Audio, Video, Lighting, All columns · every ServiceCue layout"));
    assert.ok(text().includes("The live item, countdown and clock · as they change"));
    assert.equal(alerts(), "");
    // Not the setup fields: they are for a card that is not set up.
    assert.ok(screen.queryByLabelText(/^Page address/) === null, "the setup fields are drawn on a card that is already publishing");
  });

  test("says one service type, one plan and one layout in the singular", async () => {
    server.dto = publishing({ counts: { types: 1, plans: 1, layouts: 1 } });
    await mount();
    assert.ok(text().includes("1 service type"));
    assert.equal(text().includes("1 service types"), false);
    assert.ok(text().includes("1 plan in the next 60 days"));
    assert.ok(text().includes("1 layout"));
    assert.equal(text().includes("1 layouts"), false);
  });

  test("says the first copy is on its way before anything has been sent", async () => {
    server.dto = publishing({ lastSentAt: null, counts: { types: 0, plans: 0, layouts: 0 } });
    await mount();
    assert.ok(text().includes("Sending the first copy"));
    assert.equal(text().includes("Last sent"), false);
  });

  test("lists the landing page's types and the layouts as the page around it says them", async () => {
    await mount({ typeNames: ["Only One"], layoutNames: [] });
    assert.ok(text().includes('Only One · follows Landing page'));
    assert.ok(text().includes("All columns · every ServiceCue layout"));
    cleanup();
    await mount({ typeNames: [], layoutNames: ["A"] });
    assert.ok(text().includes("No service types yet"));
  });

  test("counts the time since the last send on its own, off the server's stamps", async () => {
    await mount();
    assert.ok(text().includes("Last sent 8 s ago"));
    // A second on, with no new answer from the server: 9 s. The browser's own clock
    // is never compared with the server's, only with itself.
    await eventually(() => assert.ok(text().includes("Last sent 9 s ago"), text()), 4000);
  });

  test("a copy that did not land says so on /log, and does not read as copied", async () => {
    // Plain HTTP with no copy command: copyText answers false, as it does in a browser that refuses.
    const nav = globalThis.navigator as unknown as { clipboard?: unknown };
    const hadClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
    delete nav.clipboard;
    const doc = globalThis.document as unknown as { execCommand?: unknown };
    const hadExec = Object.getOwnPropertyDescriptor(doc, "execCommand");
    Object.defineProperty(doc, "execCommand", { configurable: true, value: () => false });
    try {
      await mount();
      await act(async () => {
        await fire.click(screen.getByRole("button", { name: "Copy" }));
      });
      await eventually(() => assert.deepEqual(net.logs, [{ tag: "servicecue", message: "could not copy to the clipboard" }]));
      assert.equal(screen.queryByRole("button", { name: "Copied" }), null, "a failed copy read as copied");
    } finally {
      if (hadClipboard) Object.defineProperty(nav, "clipboard", hadClipboard);
      if (hadExec) Object.defineProperty(doc, "execCommand", hadExec);
      else delete doc.execCommand;
    }
  });

  test("copies the link, and says so", async () => {
    const copied: string[] = [];
    const nav = globalThis.navigator as unknown as { clipboard?: unknown };
    const hadClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
    Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
    const win = globalThis.window as unknown as { isSecureContext: boolean };
    const hadSecure = win.isSecureContext;
    Object.defineProperty(win, "isSecureContext", { configurable: true, value: true });
    try {
      await mount();
      await act(async () => {
        await fire.click(screen.getByRole("button", { name: "Copy" }));
      });
      await eventually(() => assert.ok(screen.getByRole("button", { name: "Copied" })));
      assert.deepEqual(copied, [`${ORIGIN}/servicecue`]);
    } finally {
      if (hadClipboard) Object.defineProperty(nav, "clipboard", hadClipboard);
      else delete nav.clipboard;
      Object.defineProperty(win, "isSecureContext", { configurable: true, value: hadSecure });
    }
  });

  describe("the QR code", () => {
    // jsdom has no canvas. What colour the code is drawn in is held in qr-hint.test.tsx.
    const proto = (window as unknown as { HTMLCanvasElement: { prototype: { getContext: unknown } } }).HTMLCanvasElement.prototype;
    const real = proto.getContext;
    beforeEach(() => {
      proto.getContext = () => ({
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        putImageData() {},
        clearRect() {},
        fillRect() {},
      });
    });
    afterEach(() => {
      proto.getContext = real;
    });

    test("opens on its own button, with the mockup's words, and closes again", async () => {
      await mount();
      const button = screen.getByRole("button", { name: "QR code" });
      assert.equal(button.getAttribute("aria-expanded"), "false");
      assert.equal(text().includes("Print it for the green room"), false);
      await fire.click(button);
      assert.equal(button.getAttribute("aria-expanded"), "true");
      assert.ok(
        text().includes(
          "Print it for the green room or the band area. Volunteers scan once and keep the bookmark. The links work exactly like they do here: /servicecue/weekend/audio, ?plan=, text size.",
        ),
        text(),
      );
      await fire.click(button);
      assert.equal(text().includes("Print it for the green room"), false);
    });
  });

  test("keeps the connection fields behind 'Cloudflare connection', with the token masked", async () => {
    await mount();
    const toggle = screen.getByRole("button", { name: "Cloudflare connection" });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.ok(screen.queryByLabelText(/^Page address/) === null, "the connection fields are open before they were asked for");
    await fire.click(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(input("Page address").value, ORIGIN);
    assert.equal(input("Publishing token").type, "password");
    assert.deepEqual(shown(input("Publishing token")), STORED);
  });

  test("saves a token typed over the mask, to the same address, when the field is left", async () => {
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Publishing token"), { target: { value: "tok-new" } });
    await fire.blur(input("Publishing token"));
    await eventually(() => assert.equal(server.posts.length, 1));
    await settle();
    assert.deepEqual(server.posts[0], ["save", { token: "tok-new" }], "the address was sent with a token for the same address");
    await eventually(() => assert.deepEqual(shown(input("Publishing token")), STORED));
  });

  test("says so when the server refuses a token typed in the connection fields, and stays publishing", async () => {
    server.refuseSave = SHORT_TOKEN;
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Publishing token"), { target: { value: "too-short" } });
    await fire.blur(input("Publishing token"));
    await eventually(() => assert.equal(alerts(), SHORT_TOKEN));
    assert.equal(stateOf(), "publishing", "a refused token took the card out of Publishing");
    assert.equal(server.dto.token, MASK, "the stored token was touched by a write the server refused");
  });

  test("puts the stored token back when its field is emptied and left, and sends nothing", async () => {
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.keyDown(input("Publishing token"), { key: "Backspace" });
    await fire.blur(input("Publishing token"));
    await settle();
    assert.deepEqual(shown(input("Publishing token")), STORED, "the field stayed blank while the server still holds the token");
    assert.deepEqual(server.posts, []);
  });

  test("does not save the mask back as a token", async () => {
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.focus(input("Publishing token"));
    await fire.blur(input("Publishing token"));
    await fire.blur(input("Page address"));
    await settle();
    assert.deepEqual(server.posts, [], "nothing was changed and something was saved");
  });

  test("asks for the token again before it moves to a new address, instead of sending half of it", async () => {
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Page address"), { target: { value: "https://another.example-account.example" } });
    await fire.blur(input("Page address"));
    await settle();
    assert.deepEqual(server.posts, [], "a new address was sent with the token it was not saved for");
    assert.ok(text().includes("A different address needs its token: paste it again."));
    await fire.change(input("Publishing token"), { target: { value: "tok-for-it" } });
    await fire.blur(input("Publishing token"));
    await eventually(() => assert.equal(server.posts.length, 1));
    await settle();
    assert.deepEqual(server.posts[0], ["save", { url: "https://another.example-account.example", token: "tok-for-it" }]);
  });

  test("keeps a token typed while the saved address is empty, sends nothing, and says why", async () => {
    // Publishing with no address is a file the editor never writes (a restore, a hand edit), and the card must
    // not drop the token typed to repair it: the server would refuse a token with no address, so nothing is sent.
    server.dto = { ...server.dto, url: "" };
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Publishing token"), { target: { value: long("tok-typed") } });
    await fire.blur(input("Publishing token"));
    await settle();
    assert.deepEqual(server.posts, [], "a token was sent with no address to be saved for");
    assert.equal(input("Publishing token").value, long("tok-typed"), "the typed token was dropped");
    assert.ok(text().includes("Enter the page address with the token: a token is saved for one address."), text());
  });

  test("clears the address without a token: the server takes an empty address, and switches publishing off with it", async () => {
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Page address"), { target: { value: "" } });
    await fire.blur(input("Page address"));
    await eventually(() => assert.equal(server.posts.length, 1));
    assert.deepEqual(server.posts[0], ["save", { url: "" }]);
    assert.ok(!text().includes("A different address needs its token"), "told an emptied address needs a token");
  });

  test("Tab from a new address to the token field saves nothing and says nothing until the pair is left", async () => {
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Page address"), { target: { value: "https://another.example-account.example" } });
    await fire.blur(input("Page address"), { relatedTarget: input("Publishing token") });
    await settle();
    assert.ok(!text().includes("A different address needs its token"), "told it needs a token on the way to typing one");
    assert.equal(input("Publishing token").disabled, false);
    await fire.change(input("Publishing token"), { target: { value: "tok-for-it" } });
    await fire.blur(input("Publishing token"));
    await eventually(() => assert.equal(server.posts.length, 1));
    assert.deepEqual(server.posts[0], ["save", { url: "https://another.example-account.example", token: "tok-for-it" }]);
  });

  test("switches off with the switch, and goes back to the setup fields with what is stored in them", async () => {
    await mount();
    await fire.click(sw());
    await eventually(() => assert.ok(text().startsWith(head("Off")), text()));
    assert.deepEqual(server.posts, [["save", { enabled: false }]]);
    assert.equal(input("Page address").value, ORIGIN);
    assert.deepEqual(shown(input("Publishing token")), STORED);
    assert.equal(sw().disabled, false, "both fields are stored, so it can be switched straight back on");
    assert.ok(screen.queryByText(/may still show the last rundown/) === null, "a note about the page's copy with nothing to say");
  });

  test("tells the operator when the page could not be asked to forget its copy", async () => {
    server.save = (body) => ({ ...off(), url: ORIGIN, token: MASK, dropped: { ok: false, message: "No answer from the page within 10 seconds." }, ...(body ? {} : {}) });
    await mount();
    await fire.click(sw());
    await eventually(() => assert.match(alerts(), /Publishing is off, but the page didn't answer/));
    assert.match(alerts(), /may still show the last rundown it was sent\. No answer from the page within 10 seconds\./);
  });

  test("says so when the old page could not be asked to forget its copy after the address changed", async () => {
    const MOVED = "https://another.example-account.example";
    server.save = (body) => ({ ...publishing(), url: String(body.url ?? ORIGIN), token: MASK, dropped: { ok: false, message: "No answer from the page within 10 seconds." } });
    await mount();
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    await fire.change(input("Page address"), { target: { value: MOVED } });
    await fire.change(input("Publishing token"), { target: { value: "tok-for-it" } });
    await fire.blur(input("Publishing token"));
    await eventually(() => assert.match(alerts(), /The address changed, but the page didn't answer/));
    assert.equal(stateOf(), "publishing", "the card left Publishing for an address that was saved");
  });

  test("drops a read that was in flight when a write began, instead of putting back what the write changed", async () => {
    server.slowRead = 150;
    await mount({ pollMs: 30 });
    // A poll is on its way, carrying what the server holds now: Publishing.
    await eventually(() => assert.ok(server.reads >= 2, `reads: ${server.reads}`));
    await fire.click(sw());
    await eventually(() => assert.ok(text().startsWith(head("Off")), text()));
    // Watch for the stale answer landing: it would put Publishing back until the next poll corrects it.
    const seen: string[] = [];
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      seen.push(stateOf() ?? "");
    }
    assert.equal(seen.includes("publishing"), false, `the card went back to Publishing: ${seen.join(",")}`);
  });

  test("drops a read that began during a write and lands after it, instead of putting the old copy back", async () => {
    // The poll starts inside the write's own window (after the write cancelled what was running), carries the
    // copy from before the save, and lands after the answer was adopted.
    await mount({ pollMs: 20 });
    server.slowRead = 150;
    server.slowSave = 60;
    await fire.click(sw());
    const seen: string[] = [];
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      seen.push(stateOf() ?? "");
    }
    const saved = seen.findIndex((x) => x !== "publishing");
    assert.ok(saved >= 0, `the save never showed: ${seen.join(",")}`);
    assert.equal(seen.slice(saved).includes("publishing"), false, `the saved switch looked undone: ${seen.join(",")}`);
  });

  test("follows the server while the page is open", async () => {
    await mount({ pollMs: 40 });
    assert.ok(text().startsWith(head("Publishing")));
    server.dto = problem();
    await eventually(() => assert.ok(text().startsWith(head("Not reaching the page")), text()), 3000);
    server.dto = publishing();
    await eventually(() => assert.ok(text().startsWith(head("Publishing")), text()), 3000);
  });
});

describe("Problem", () => {
  beforeEach(() => {
    server.dto = problem();
  });

  test("is the mockup: Not reaching the page, how old the last send is, and why", async () => {
    await mount();
    assert.ok(text().startsWith(head("Not reaching the page")), text());
    assert.equal(stateOf(), "problem");
    assert.ok(text().includes("Last sent 6 min ago"), text());
    assert.equal(alerts(), AUTH_TEXT);
    // Switched on still, and still the card's own link and facts.
    assert.equal(sw().getAttribute("aria-checked"), "true");
    assert.ok(text().includes(`${ORIGIN}/servicecue`));
    assert.ok(text().includes("What the public sees"));
  });

  test("has the connection fields open already when the fix is in them, so it does not say 'below' over nothing", async () => {
    await mount();
    assert.equal(screen.getByRole("button", { name: "Cloudflare connection" }).getAttribute("aria-expanded"), "true");
    assert.ok(input("Publishing token"));
    // And the operator can still shut them.
    await fire.click(screen.getByRole("button", { name: "Cloudflare connection" }));
    assert.ok(screen.queryByLabelText(/^Page address/) === null);
  });

  // [kind, whether the fix is in the connection fields]
  const OPENS: [string, boolean][] = [
    ["auth", true],
    ["rejected", true],
    ["redirect", true],
    ["unreachable", true],
    ["intercepted", false],
    ["config", true],
    ["blocked", false],
    ["limited", false],
    ["no-token", false],
    ["server", false],
    ["protocol", false],
  ];
  for (const [kind, opens] of OPENS) {
    test(`${kind}: the connection fields are ${opens ? "open" : "left shut"}`, async () => {
      server.dto = publishing({ state: "problem", lastError: { kind, status: 500, message: "m" } });
      await mount();
      assert.equal(screen.getByRole("button", { name: "Cloudflare connection" }).getAttribute("aria-expanded"), String(opens));
    });
  }

  test("takes the token again where it says to, and recovers", async () => {
    await mount();
    await fire.change(input("Publishing token"), { target: { value: "tok-fixed" } });
    await fire.blur(input("Publishing token"));
    await eventually(() => assert.equal(server.posts.length, 1));
    await settle();
    await eventually(() => assert.ok(text().startsWith(head("Publishing")), text()));
    assert.equal(alerts(), "");
  });

  test("can still be switched off", async () => {
    await mount();
    await fire.click(sw());
    await eventually(() => assert.ok(text().startsWith(head("Off")), text()));
  });
});

describe("Planning Center can't be read", () => {
  const PCO = "PCO auth failed — check App ID/Secret in Integrations settings";
  const PCO_TEXT = `Publishing, but Planning Center can't be read: ${PCO}. The public page keeps what it last received. Open Integrations`;

  test("is the mockup: Can't read Planning Center, why, and the way to Integrations", async () => {
    server.dto = publishing({ sourceProblem: { message: PCO }, counts: { types: 0, plans: 0, layouts: 6 } });
    await mount();
    assert.ok(text().startsWith(head("Can't read Planning Center")), text());
    assert.equal(stateOf(), "source");
    assert.equal(alerts(), PCO_TEXT);
    // The page is reached: still switched on, still the link and what was sent.
    assert.equal(sw().getAttribute("aria-checked"), "true");
    assert.ok(text().includes("0 service types"), text());
    assert.ok(text().includes("6 layouts"), text());

    const link = screen.getByRole("link", { name: "Open Integrations" });
    assert.equal(link.getAttribute("href"), INTEGRATIONS);
    await fire.click(link);
    await eventually(() => assert.equal(router.state.location.pathname, INTEGRATIONS));
  });

  test("with the page not reached too: that keeps the pill, and both notes show, the page's first", async () => {
    server.dto = publishing({ state: "problem", lastSentAt: NOW - 6 * 60_000, lastError: AUTH_PROBLEM, sourceProblem: { message: PCO } });
    await mount();
    assert.ok(text().startsWith(head("Not reaching the page")), text());
    assert.equal(alerts(), `${AUTH_TEXT} | ${PCO_TEXT}`);
  });

  test("goes when Planning Center can be read again", async () => {
    server.dto = publishing({ sourceProblem: { message: PCO } });
    await mount({ pollMs: 50 });
    server.dto = publishing();
    await eventually(() => assert.ok(text().startsWith(head("Publishing")), text()));
    assert.equal(alerts(), "");
  });
});

describe("a ticked type that has gone from Planning Center", () => {
  test("is named, with the way to untick it, and the page still reads as publishing", async () => {
    server.dto = publishing();
    await mountInAct(render, inApp(React.createElement(PublicLinkCard, { ...NAMES, goneTypeNames: ["99 (not in Planning Center)"] })));
    await eventually(() => assert.ok(text().startsWith(head("Publishing")), text()));
    assert.equal(alerts(), "Ticked on the landing page: 99 (not in Planning Center). The public page doesn't list it. Untick under Landing page");
    assert.equal(screen.getByRole("link", { name: "Untick under Landing page" }).getAttribute("href"), "/servicecue/presets#landing");
  });

  test("is not mentioned while publishing is off", async () => {
    await mountInAct(render, inApp(React.createElement(PublicLinkCard, { ...NAMES, goneTypeNames: ["99 (not in Planning Center)"] })));
    await eventually(() => assert.ok(text().startsWith(head("Off")), text()));
    assert.equal(alerts(), "");
  });
});

describe("a read that fails", () => {
  test("says so, instead of drawing a card that is off", async () => {
    server.failRead = true;
    await mountInAct(render, inApp(React.createElement(PublicLinkCard, NAMES)));
    await eventually(() => assert.match(alerts(), /Couldn't load the public link settings\./));
    assert.ok(screen.queryByRole("switch") === null, "a switch was drawn for settings that were never read");
    assert.ok(net.logs.some((l) => l.tag === "servicecue" && /public link/.test(l.message)), "the failure did not reach /log");
    // And it comes back by itself when the server does.
    server.failRead = false;
    cleanup();
    await mount();
    assert.equal(alerts(), "");
  });
});

describe("the one-line summary on the layouts page", () => {
  test("a failed read says Couldn't load and reaches /log, as the card does", async () => {
    server.failRead = true;
    await mountInAct(render, inApp(React.createElement(PublicLinkStatusRow)));
    await eventually(() => assert.match(document.body.textContent ?? "", /Couldn't load/));
    assert.ok(
      net.logs.some((l) => l.tag === "servicecue" && /public link status/.test(l.message)),
      `the summary's failed read did not reach /log: ${JSON.stringify(net.logs)}`,
    );
  });
});

describe("the problem text", () => {
  /** The text of one problem, rendered. */
  function say(p: { kind: string; status?: number; message: string }): string {
    const { container } = render(React.createElement("div", null, React.createElement(ProblemText, { problem: p as never })));
    const t = (container.textContent ?? "").replace(/\s+/g, " ").trim();
    cleanup();
    return t;
  }

  test("says each cause in its own words, and the token one as the mockup does", () => {
    assert.equal(say(AUTH_PROBLEM), AUTH_TEXT);
    assert.equal(
      say({ kind: "blocked", status: 403, message: "m" }),
      "Cloudflare answered 403: a rule on the account blocked this server. Check the firewall and access rules for the page's address, then save the connection again. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
    assert.equal(
      say({ kind: "limited", status: 429, message: "m" }),
      "Cloudflare answered 429: the page is being asked too often. This server keeps trying, a little less often each time. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
    assert.equal(
      say({ kind: "server", status: 502, message: "m" }),
      "Cloudflare answered 502: the page had a problem of its own. This server keeps trying, a little less often each time. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
    assert.equal(
      say({ kind: "rejected", status: 404, message: "m" }),
      "The address answered 404, which isn't what the ServiceCue page says. Check the address below. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
    assert.equal(
      say({ kind: "redirect", message: "m" }),
      "The address answered with a redirect, and a redirect is never followed. Use the address the page was deployed at, below. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
    assert.equal(
      say({ kind: "unreachable", message: "getaddrinfo ENOTFOUND x.example" }),
      "This server couldn't reach the page: getaddrinfo ENOTFOUND x.example. Check the address below, and that this server can get to the internet. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
    const FIREWALL = "Something on this network is intercepting the connection to servicecue.io, usually a firewall or web filter blocking the address. Ask whoever runs the firewall to allow servicecue.io.";
    assert.equal(
      say({ kind: "intercepted", message: FIREWALL }),
      `${FIREWALL} Until then the public page keeps showing the rundown it last got, with a note saying how old it is.`,
    );
    assert.equal(say({ kind: "config", message: "No publishing token is set." }), "No publishing token is set.");
    assert.equal(say({ kind: "protocol", message: "The page speaks protocol 2 and this server speaks 1. Update whichever is older." }), "The page speaks protocol 2 and this server speaks 1. Update whichever is older.");
  });

  test("says a 503 to the first request is the page having no token set, or one under 32 characters", () => {
    // The page answers 503 to every request, a correct token included, while its own token is missing
    // or under 32 characters. That is the operator's to fix, and "a problem of its own" would not say so.
    assert.equal(
      say({ kind: "no-token", status: 503, message: "m" }),
      "The page answered 503: it has no token set, or one under 32 characters. Set it on the page, as the setup guide shows. This server keeps trying, a little less often each time. Until then the public page keeps showing the rundown it last got, with a note saying how old it is.",
    );
  });

  test("does not add a second full stop to an unreachable message that has one", () => {
    assert.match(say({ kind: "unreachable", message: "connect ECONNREFUSED." }), /ECONNREFUSED\. Check the address below/);
  });

  test("names the status the page answered", () => {
    assert.match(say({ kind: "auth", status: 401, message: "m" }), /^Cloudflare answered 401:/);
  });
});

describe("how long ago", () => {
  test("is seconds, then minutes, then hours", () => {
    assert.equal(sentAgo(0), "0 s");
    assert.equal(sentAgo(8_400), "8 s");
    assert.equal(sentAgo(59_000), "59 s");
    assert.equal(sentAgo(60_000), "1 min");
    assert.equal(sentAgo(6 * 60_000), "6 min");
    assert.equal(sentAgo(59 * 60_000), "59 min");
    assert.equal(sentAgo(2 * 3_600_000), "2 h");
    assert.equal(sentAgo(-5_000), "0 s", "a server stamp ahead of the clock is never negative");
  });
});

// ── Finding 4: the one fact the card never said ─────────────────────────────

describe("The public warning", () => {
  const warning = () => screen.queryByText(WARNING);

  test("is on the card in every state, and comes before the switch in reading order", async () => {
    const states: [string, Dto][] = [
      ["off", off()],
      ["publishing", publishing()],
      ["a page that cannot be reached", problem()],
      ["a source that cannot be read", publishing({ sourceProblem: { message: "Planning Center did not answer." } })],
    ];
    for (const [name, dto] of states) {
      server.dto = dto;
      await mount();
      assert.equal(!!warning(), true, `no warning when ${name}`);
      // Document order, as a boolean: the switch FOLLOWS the warning.
      assert.equal((warning()!.compareDocumentPosition(sw()) & 4) !== 0, true, `the warning is below the switch when ${name}`);
      cleanup();
    }
  });
});

// ── Finding 9: the switch takes a token the server will take ────────────────

describe("The token's length", () => {
  const line = () => document.getElementById("pl-tokline")?.textContent ?? "";
  const fill = async (address: string, token: string) => {
    await fire.change(input("Page address"), { target: { value: address } });
    await fire.change(input("Publishing token"), { target: { value: token } });
  };

  test("a short token keeps the switch off and counts what is typed, under the field", async () => {
    await mount();
    await fill(ORIGIN, "k3j9x0q2m8vb");
    assert.equal(sw().disabled, true);
    assert.equal(line(), "The token needs at least 32 characters (12 so far).");
    // The switch points at the reason, for a screen reader.
    assert.equal(sw().getAttribute("aria-describedby"), "pl-tokline");
    assert.equal(document.getElementById(sw().getAttribute("aria-describedby")!) !== null, true);
    await fire.change(input("Publishing token"), { target: { value: "k3j9x0q2m8vbk3j9x0q2m8vbk3j9x0q" } });
    assert.equal(line(), "The token needs at least 32 characters (31 so far).");
    assert.equal(sw().disabled, true);
    await fire.change(input("Publishing token"), { target: { value: "k3j9x0q2m8vbk3j9x0q2m8vbk3j9x0q2" } });
    assert.equal(line(), "The token is long enough.");
    assert.equal(sw().disabled, false);
  });

  test("the length is counted after trimming, as the field is sent", async () => {
    await mount();
    await fill(ORIGIN, `  ${"a".repeat(31)}  `);
    assert.equal(line(), "The token needs at least 32 characters (31 so far).");
    assert.equal(sw().disabled, true);
  });

  test("until both fields are filled the existing hint stays, whatever the token is", async () => {
    await mount();
    const HINT = "The switch turns on once both are filled in. Setting up the page takes one command; the guide walks through it.";
    assert.equal(line(), HINT);
    await fire.change(input("Publishing token"), { target: { value: "short" } });
    assert.equal(line(), HINT, "a reason was given for a token with no address beside it");
    await fire.change(input("Page address"), { target: { value: ORIGIN } });
    assert.match(line(), /^The token needs at least 32 characters \(5 so far\)\.$/);
    await fire.change(input("Page address"), { target: { value: "" } });
    assert.equal(line(), HINT);
  });

  test("a space or a character outside printable ASCII gets the server's own sentence", async () => {
    await mount();
    await fill(ORIGIN, `${"a".repeat(20)} ${"b".repeat(20)}`);
    assert.equal(line(), "The publishing token can only use letters, digits and punctuation, with no spaces.");
    assert.equal(sw().disabled, true);
    await fire.change(input("Publishing token"), { target: { value: "é".repeat(40) } });
    assert.equal(line(), "The publishing token can only use letters, digits and punctuation, with no spaces.");
    assert.equal(sw().disabled, true);
  });

  test("the card allows exactly what the server's rule allows", async () => {
    // Driven against the server's own function, so the two cannot drift: any token the
    // server refuses leaves the switch off, and any it accepts turns it on.
    const tokens = ["a", "a".repeat(31), "a".repeat(32), "a".repeat(64), `${"a".repeat(31)} `, `a b${"c".repeat(40)}`, `${"a".repeat(31)}\t`, "é".repeat(40), `${"a".repeat(31)}~`, `${"a".repeat(31)}!`, `${"a".repeat(30)}\u00a0a`];
    await mount();
    const seen: string[] = [];
    for (const t of tokens) {
      await fill(ORIGIN, t);
      const accepted = checkPublishToken(t.trim()) === null;
      assert.equal(sw().disabled, !accepted, `${JSON.stringify(t)}: the server ${accepted ? "takes" : "refuses"} it`);
      seen.push(`${accepted ? "on " : "off"} ${JSON.stringify(t)}`);
    }
    assert.equal(seen.filter((l) => l.startsWith("on ")).length > 0, true, "no token in the list was accepted");
  });

  test("a stored token still turns the switch on with nothing typed", async () => {
    server.dto = { ...off(), url: ORIGIN, token: MASK };
    await mount();
    assert.equal(sw().disabled, false);
  });
});
