// servicecue-deploy-section.test.tsx — "Keep the page up to date", inside the Public link card.
//
// Driven through the real card with a stubbed fetch that keeps the server's own state: a write
// changes what the next read answers, as the routes do. The words are the approved mockup's for the
// states it draws, and the rest are asserted as written because the card's wording is the spec.
//
// What jsdom cannot see — the dot's colour, the section's spacing, the layout at 390 px wide, the
// dialog over the page — is not unit-tested here; it was driven in a browser against a real server.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND (node:assert inspects `actual` to build its
// message, and inspecting a live jsdom element does not finish in any useful time).

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { alerts, reply, stubFetchWithLog, ok } from "../../test-fixtures/fetch-log.js";
import { DEPLOY_NOW_TIMEOUT_MS } from "../../../main/types/servicecue-deploy.js";
import type { DeployStatus, PublishSettingsDTO } from "../../../main/types/servicecue-publish-status.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent, act, within } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const React = await import("react");
const { PublicLinkCard } = await import("./servicecue-public-link.js");
const { setDisplayHourCycle, setDisplayTimeZone } = await import("../../lib/clock-format.js");
const { ConfirmHost } = await import("../../components/ui/confirm-dialog.js");
const { TooltipProvider } = await import("../../components/ui/index.js");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { routerAt } = await import("../../test-fixtures/router.js");
const { FORM_MASK, MASK } = await import("../../../main/services/mask.js");

/** A secret field showing a stored secret: empty, with the mask as its placeholder, never as its value. */
const STORED = { value: "", placeholder: FORM_MASK };
const shown = (el: HTMLInputElement) => ({ value: el.value, placeholder: el.placeholder });

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  await settle();
  cleanup();
});

const ORIGIN = "https://servicecue.example-account.example";
const NOW = 1_800_000_000_000;
/** 21 Oct 2026, 13:14 UTC: 8:14 AM in Chicago. */
const DEPLOYED_AT = Date.UTC(2026, 9, 21, 13, 14);
const ACCOUNT = "0123456789abcdef0123456789abcdef";
/** What a person would paste: never in anything the server sends back, so never in anything the card draws. */
const TOKEN = "cf-token-canary-0123456789abcdefABCDEF_-0123";

const deployOf = (over: Partial<DeployStatus> = {}): DeployStatus => ({
  state: "current",
  accountId: ACCOUNT,
  token: MASK,
  bundle: { build: "3f2a91c", version: "1.28.0" },
  noBundle: null,
  runningVersion: "1.28.0",
  page: { build: "3f2a91c", version: "1.28.0", at: DEPLOYED_AT },
  files: { uploaded: 2, held: 21 },
  waitingFor: null,
  waitingUntil: null,
  liveReasons: null,
  error: null,
  now: NOW,
  ...over,
});

const NO_TOKEN = (): DeployStatus => deployOf({ state: "off", accountId: "", token: "", page: null, files: null });

const dtoOf = (deploy: DeployStatus): PublishSettingsDTO => ({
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
  },
  deploy,
  generating: null,
});

interface Server {
  dto: PublishSettingsDTO;
  /** Every POST, as [path, body]. */
  posts: [string, Record<string, unknown>][];
  /** What the next "Update the page now" answers, in order; the last is kept. A status of 0 is the request running out of time. */
  deployAnswers: { status: number; json: unknown }[];
  /** The signal each "Update the page now" went with. */
  deploySignals: (AbortSignal | null | undefined)[];
  /** What a credentials write answers: the new status, from the body. */
  credentials: (body: Record<string, unknown>) => DeployStatus;
  /** What a settings write answers, from the body. */
  save: (body: Record<string, unknown>) => PublishSettingsDTO;
  /** How many reads of the settings have been made, and how long each takes to answer. */
  reads: number;
  slowRead: number;
  /** What the next "Generate new token" answers, in order; the last is kept. Answers once `generateHeld` resolves. */
  generateAnswers: { status: number; json: unknown }[];
  generateHeld: Promise<void> | null;
}

let server: Server;
let restore: () => void;

beforeEach(() => {
  // The mockup writes "8:14 AM"; the card follows the operator's own clock format, so the test says which.
  setDisplayHourCycle("12h");
  server = {
    dto: dtoOf(deployOf()),
    posts: [],
    deployAnswers: [],
    deploySignals: [],
    credentials: (body) => {
      if (body.token === "") return NO_TOKEN();
      return deployOf({ accountId: typeof body.accountId === "string" ? body.accountId : ACCOUNT });
    },
    save: (body) => ({ ...server.dto, ...(typeof body.url === "string" ? { url: body.url } : {}) }),
    reads: 0,
    slowRead: 0,
    generateAnswers: [],
    generateHeld: null,
  };
  const f = stubFetchWithLog(async (url, init) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      if (url === "/api/servicecue/publish/deploy-credentials") {
        server.posts.push(["credentials", body]);
        server.dto = { ...server.dto, deploy: server.credentials(body) };
        return ok(server.dto);
      }
      if (url === "/api/servicecue/publish") {
        server.posts.push(["save", body]);
        server.dto = server.save(body);
        return ok(server.dto);
      }
      if (url === "/api/servicecue/publish/generate-token") {
        server.posts.push(["generate", body]);
        await server.generateHeld;
        const answer = server.generateAnswers.length > 1 ? server.generateAnswers.shift()! : (server.generateAnswers[0] ?? { status: 200, json: { ...server.dto, generate: { kind: "ok", at: DEPLOYED_AT } } });
        return reply(answer.status, answer.json);
      }
      if (url === "/api/servicecue/publish/deploy") {
        server.posts.push(["deploy", body]);
        server.deploySignals.push(init.signal);
        const answer = server.deployAnswers.length > 1 ? server.deployAnswers.shift()! : (server.deployAnswers[0] ?? { status: 200, json: server.dto });
        if (answer.status === 0) throw new DOMException("signal timed out", "TimeoutError");
        return reply(answer.status, answer.json);
      }
    }
    if (url === "/api/servicecue/publish") {
      server.reads += 1;
      // What the server held when the read was made, delivered later: a read in flight across a write.
      const held = server.dto;
      if (server.slowRead > 0) return new Promise((resolve) => setTimeout(() => resolve(ok(held)), server.slowRead));
      return ok(held);
    }
    if (url === "/api/update/status") return ok({ branch: "beta" });
    return ok({});
  });
  restore = f.restore;
});
afterEach(() => {
  restore();
  setDisplayHourCycle(null);
  setDisplayTimeZone(null);
});

const NAMES = { typeNames: ["Weekend"], layoutNames: ["Audio"] };

async function mount(over: Partial<React.ComponentProps<typeof PublicLinkCard>> = {}): Promise<void> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const router = routerAt("/servicecue/manage", "/servicecue/manage", "/settings/integrations");
  render(
    React.createElement(RouterContextProvider, {
      router,
      children: React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(TooltipProvider, null, React.createElement(PublicLinkCard, { ...NAMES, timeZone: "America/Chicago", ...over }), React.createElement(ConfirmHost)),
      ),
    } as never),
  );
  await eventually(() => assert.ok(screen.getByRole("switch", { name: "Publish ServiceCue to the web" })));
  await settle();
  // Behind "Cloudflare connection", as the card keeps it.
  if (!autoOpened()) {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cloudflare connection" }));
      await settle();
    });
  }
}

/** Is "Cloudflare connection" open without anyone having opened it? */
const autoOpened = () => screen.getByRole("button", { name: "Cloudflare connection" }).getAttribute("aria-expanded") === "true";

/** The status line's words, as a person reads them. */
const status = () => (screen.getByRole("status").textContent ?? "").replace(/\s+/g, " ").trim();
const section = () => screen.getByRole("heading", { name: "Keep the page up to date" }).parentElement!.parentElement!;
const sectionText = () => (section().textContent ?? "").replace(/\s+/g, " ").trim();
const updateButton = () => screen.queryByRole("button", { name: "Update the page now" }) as HTMLButtonElement | null;
/** The same button while a service is under way: the update lock's look and words. */
const lockedButton = () => screen.queryByRole("button", { name: "Update anyway" }) as HTMLButtonElement | null;
const acctField = () => screen.getByLabelText("Cloudflare account ID") as HTMLInputElement;
const tokField = () => screen.getByLabelText("API token") as HTMLInputElement;
const type = (el: HTMLInputElement, value: string) => fireEvent.change(el, { target: { value } });
const leave = async (el: HTMLInputElement) => {
  await act(async () => {
    fireEvent.blur(el);
    await settle();
  });
};

async function with_(deploy: DeployStatus, over: Partial<React.ComponentProps<typeof PublicLinkCard>> = {}) {
  server.dto = dtoOf(deploy);
  await mount(over);
}

describe("Generate new token", () => {
  const button = () => screen.queryByRole("button", { name: /^Generate new token$|^Generating$/ }) as HTMLButtonElement | null;
  const press = async () => {
    await act(async () => {
      fireEvent.click(button()!);
      await settle();
    });
  };
  const choose = async (name: string) => {
    const d = await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(within(d).getByRole("button", { name }));
      await settle();
    });
  };
  const block = () => button()?.closest("[aria-live]") ?? screen.getByText(/You never copy it|Needs the Cloudflare connection/).closest("[aria-live]")!;
  /** The block's words as a person reads them: one space between pieces of markup, none before punctuation. */
  const blockText = () => {
    const walker = document.createTreeWalker(block(), NodeFilter.SHOW_TEXT);
    const words: string[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) words.push(n.textContent ?? "");
    return words.join(" ").replace(/\s+/g, " ").replace(/ ([:.,;)])/g, "$1").replace(/\( /g, "(").trim();
  };
  const pill = () => (screen.getByRole("switch").parentElement!.firstElementChild!.textContent ?? "").trim();
  const refusal = (status: number, generate: Record<string, unknown>) => ({ status, json: { ...server.dto, generate, error: "refused", code: generate.kind } });

  test("sits under the publishing token, and without a Cloudflare connection is disabled and says why", async () => {
    await with_(NO_TOKEN());
    assert.equal(button()!.disabled, true);
    assert.equal(
      blockText(),
      "Generate new token Needs the Cloudflare connection: enter the account ID and API token under Keep the page up to date below.",
    );
    assert.equal(button()!.getAttribute("aria-describedby"), "pl-gen-why");
    // Under the token field: the field comes first in reading order.
    assert.ok(screen.getByLabelText(/^Publishing token/).compareDocumentPosition(button()!) & Node.DOCUMENT_POSITION_FOLLOWING);
  });

  test("with a connection, says what it does, and asks first while a token is saved; keeping it sends nothing", async () => {
    await with_(deployOf());
    assert.equal(button()!.disabled, false);
    assert.equal(blockText(), "Generate new token Makes a new token, sets it on the page with your Cloudflare token and saves it here. You never copy it.");
    await press();
    const d = await screen.findByRole("alertdialog");
    assert.match(d.textContent ?? "", /Replace the publishing token\?/);
    assert.match(
      d.textContent ?? "",
      /The current token stops working as soon as the page has the new one\. Anything else publishing to this page with it, such as another server, stops too\. The new token is never shown, so another server needs its own Cloudflare connection to publish again\./,
    );
    await choose("Keep the current token");
    assert.deepEqual(server.posts, []);
  });

  test("on Replace, follows the server's steps, then says when the new token was set", async () => {
    await with_(deployOf());
    let release!: () => void;
    server.generateHeld = new Promise((resolve) => (release = resolve));
    await press();
    await choose("Replace the token");
    assert.equal(button()!.disabled, true);
    assert.match(blockText(), /^Generating /);
    // The server's own word on where it is, read on the next poll.
    server.dto = { ...server.dto, generating: { step: "check", tries: 2 } };
    await eventually(() => assert.match(blockText(), /Set on the Worker The page takes it \(try 2 of 5\) Saved here$/), 4_000);
    assert.equal(screen.getByLabelText(/^Publishing token/).hasAttribute("disabled"), true, "the token field can be typed in while a token is made");
    server.dto = { ...server.dto, generating: null };
    await act(async () => {
      release();
      await settle();
    });
    await eventually(() =>
      assert.ok(blockText().endsWith("Set on the Worker The page takes it Saved here New token set at 8:14 AM. The old one stopped working; ServiceCue and StagePlots publish with the new one."), blockText()),
    );
    assert.deepEqual(server.posts, [["generate", {}]]);
    assert.equal(pill(), "Publishing");
  });

  test("a refusal from Cloudflare changes nothing, says so with the step and code, and Try again asks again", async () => {
    await with_(deployOf());
    server.generateAnswers = [refusal(502, { kind: "refused", message: "Authentication error", step: "set the secret", code: 10000, unsure: false })];
    await press();
    await choose("Replace the token");
    await eventually(() =>
      assert.ok(
        blockText().endsWith(
          "Cloudflare refused the API token, so nothing changed: the current token still works and publishing carries on. Check the token has the Workers Editor role on the servicecue Worker. (set the secret, Cloudflare code 10000) Try again",
        ),
        blockText(),
      ),
    );
    assert.equal(button(), null, "the button stays beside the note's own");
    assert.equal(pill(), "Publishing");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await settle();
    });
    await choose("Replace the token");
    await eventually(() => assert.equal(server.posts.length, 2));
  });

  test("a page that never takes it, and a save that fails, say publishing is stopped, and the pill says so too", async () => {
    const cases: [{ status: number; json: unknown }, string][] = [
      [
        refusal(502, { kind: "not-accepted", tries: 5, afterSec: 30, reached: true }),
        "Cloudflare set the new token, but the page still refused it after 30 s, so it was not saved here. Publishing is stopped: the page no longer takes the old token. Generate again to set and check a fresh one. Generate again",
      ],
      [
        refusal(500, { kind: "save-failed", reason: "The server's disk is full. The log page has the cause." }),
        "The page took the new token, but saving it here failed twice: The server's disk is full. The log page has the cause. Publishing is stopped until a token is saved. Generate again once it can be saved. Generate again",
      ],
    ];
    for (const [answer, words] of cases) {
      server.generateAnswers = [answer];
      await with_(deployOf());
      await press();
      await choose("Replace the token");
      await eventually(() => assert.ok(blockText().endsWith(words), blockText()));
      assert.equal(pill(), "Not reaching the page");
      cleanup();
    }
  });

  test("what the last press came to goes with the Cloudflare connection it was made with", async () => {
    await with_(deployOf());
    await press();
    await choose("Replace the token");
    await eventually(() => assert.match(blockText(), /New token set at/));
    fireEvent.keyDown(tokField(), { key: "Backspace" });
    await leave(tokField());
    await choose("Delete the token");
    await eventually(() =>
      assert.equal(blockText(), "Generate new token Needs the Cloudflare connection: enter the account ID and API token under Keep the page up to date below."),
    );
  });

  test("a refusal with no note of its own is said, and the button stays", async () => {
    await with_(deployOf());
    server.generateAnswers = [{ status: 409, json: { ...server.dto, generate: { kind: "busy" }, error: "A new token is being made already.", code: "busy" } }];
    await press();
    await choose("Replace the token");
    await eventually(() => assert.ok(alerts().includes("A new token is being made already."), alerts()));
    assert.equal(button()!.disabled, false);
  });
});

describe("the section", () => {
  test("is the mockup's: its title, description, fields, help and the link to the guide", async () => {
    await with_(deployOf());
    assert.ok(sectionText().includes("Keep the page up to date"));
    assert.ok(
      sectionText().includes(
        "This server is linked to the page, so after each update it puts its own copy of the page on Cloudflare, and the public page always matches what is here. Never while a service is under way, unless you override it. Clear the API token to stop.",
      ),
    );
    assert.ok(sectionText().includes("A token with the Workers Editor role on the servicecue Worker only. It cannot touch DNS, domains or anything else."));
    const guide = screen.getByRole("link", { name: "How to make one" }) as HTMLAnchorElement;
    assert.match(guide.href, /\/docs\/ops\/servicecue-on-the-web\.md#keeping-it-up-to-date$/);
    assert.equal(acctField().value, ACCOUNT);
    // A stored token shows as the mask, as it always did; the mockup's placeholder is what an empty one shows.
    assert.deepEqual(shown(tokField()), STORED);
    cleanup();
    await with_(NO_TOKEN());
    assert.equal(tokField().placeholder, "Paste a token to turn updating on");
  });

  test("the API token field is masked and asks the browser not to offer it to a password manager", async () => {
    await with_(deployOf());
    assert.equal(tokField().type, "password");
    assert.equal(tokField().autocomplete, "new-password", "autoComplete=off is ignored on a password field, so the token can land in the password manager");
  });

  test("has no switch of its own: the card's one switch is the only one", async () => {
    await with_(deployOf());
    assert.equal(screen.getAllByRole("switch").length, 1);
  });
});

describe("the status line, by state", () => {
  test("off: the no-token sentence, and no button", async () => {
    await with_(NO_TOKEN());
    assert.equal(
      status(),
      "Not updating: with no API token, the page stays on the build it has until someone runs npm run servicecue:deploy from a computer.",
    );
    assert.equal(updateButton() === null, true);
    assert.equal(tokField().value, "");
  });

  test("current: build, version and the time it went live, in the app's zone", async () => {
    await with_(deployOf());
    assert.equal(status(), "Up to date: build 3f2a91c (1.28.0), deployed 21 Oct, 8:14 AM");
    assert.equal(updateButton()?.disabled, false);
  });

  test("updating: how many files go up and how many Cloudflare holds, and the button is disabled", async () => {
    await with_(deployOf({ state: "updating", files: { uploaded: 2, held: 21 } }));
    assert.equal(status(), "Updating the page… 2 files to upload, 21 already on Cloudflare");
    assert.equal(updateButton()?.disabled, true);
  });

  test("updating, with one file, and with the count not known yet", async () => {
    await with_(deployOf({ state: "updating", files: { uploaded: 1, held: 0 } }));
    assert.equal(status(), "Updating the page… 1 file to upload, 0 already on Cloudflare");
    cleanup();
    await with_(deployOf({ state: "updating", files: null }));
    assert.equal(status(), "Updating the page…");
  });

  test("waiting for a live service: says so, what the build is, and what a deploy now would interrupt; the button is an override", async () => {
    await with_(deployOf({ state: "waiting", waitingFor: "live", liveReasons: ["A PCO service is live", "SPL is recording"], page: { build: "9c41e07", version: "1.27.0", at: DEPLOYED_AT } }));
    assert.equal(status(), "Waiting for the service to end, then updating to build 3f2a91c (1.28.0)");
    assert.ok(sectionText().includes("Updating the page now would interrupt: A PCO service is live, SPL is recording. It is left alone until the service ends."), sectionText());
    // Guarded, not disabled: the app's own Update now is the same.
    assert.equal(updateButton() === null, true, "the button reads as an ordinary update during a service");
    assert.equal(lockedButton()?.disabled, false);
  });

  test("waiting for the service window: says when it closes, in the app's zone, and Update the page now can be pressed", async () => {
    // NOW is 2:00 AM on a Friday in Chicago. Later the same day: the time alone.
    await with_(deployOf({ state: "waiting", waitingFor: "window", waitingUntil: NOW + 3 * 60 * 60_000 }));
    assert.equal(status(), "Waiting for the service window to close at 5:00 AM, then updating to build 3f2a91c (1.28.0)");
    assert.ok(sectionText().includes("it waits out the time around a service, as the app's own updates do"));
    assert.equal(updateButton()?.disabled, false);
  });

  test("waiting for the service window to close on another day: names the day, in the app's zone", async () => {
    await with_(deployOf({ state: "waiting", waitingFor: "window", waitingUntil: NOW + 2 * 86_400_000 + 3 * 60 * 60_000 }));
    assert.equal(status(), "Waiting for the service window to close at 5:00 AM Sunday, then updating to build 3f2a91c (1.28.0)");
  });

  test("waiting to hear whether one is live: says that, and that Update the page now goes ahead when it is merely unknown", async () => {
    await with_(deployOf({ state: "waiting", waitingFor: "unknown" }));
    assert.equal(status(), "Waiting to hear whether a service is live, then updating");
    assert.ok(sectionText().includes("Update the page now goes ahead when the state is merely unknown."));
    assert.ok(!sectionText().includes("would interrupt"));
    // Allowed when the state is merely unknown, so it can be pressed.
    assert.equal(updateButton()?.disabled, false);
  });

  test("failed, refused: the token is named, the page is unchanged, and the fix is to paste a new one", async () => {
    await with_(
      deployOf({
        state: "failed",
        error: { message: "Invalid API Token", code: 1000, status: 401, step: "verify the token", at: NOW - 1000, refused: true, retryAt: null },
      }),
    );
    assert.equal(status(), "Couldn't update the page: Cloudflare refused the API token. The page is unchanged.");
    assert.ok(sectionText().includes("The token may have been deleted or its role changed. Make a new one and paste it above."));
    // Never promises a retry the server will not make.
    assert.ok(!sectionText().includes("Tries again"));
  });

  test("failed with no answer and nothing read since: does not claim the page is unchanged", async () => {
    await with_(
      deployOf({
        state: "failed",
        error: { message: "other side closed", code: null, status: null, step: "upload the Worker", at: NOW - 1000, refused: false, retryAt: null, unsure: true },
      }),
    );
    assert.equal(status(), "Couldn't update the page: other side closed (upload the Worker). Whether the page took it is not known.");
  });

  test("failed, retrying: Cloudflare's code and words, and when it tries again, counted from the server's clock", async () => {
    await with_(
      deployOf({
        state: "failed",
        error: { message: "Service unavailable.", code: 10013, status: 503, step: "upload the files", at: NOW - 1000, refused: false, retryAt: NOW + 5 * 60_000 },
      }),
    );
    assert.equal(status(), "Couldn't update the page: Service unavailable (upload the files, Cloudflare code 10013). The page is unchanged.");
    assert.ok(sectionText().includes("Tries again in about 5 min."));
  });

  test("failed, with a retry time already gone by: tries again shortly; with none: says it will not on its own", async () => {
    const e = { message: "x", code: null, status: null, step: "upload the files", at: NOW, refused: false };
    await with_(deployOf({ state: "failed", error: { ...e, retryAt: NOW - 1 } }));
    assert.ok(sectionText().includes("Tries again shortly."));
    cleanup();
    await with_(deployOf({ state: "failed", error: { ...e, retryAt: null } }));
    assert.ok(sectionText().includes("It is not tried again on its own. Update the page now tries once more."));
  });

  test("the retry time is in seconds, minutes or hours, rounded up", async () => {
    const e = { message: "x", code: null, status: null, step: "upload the files", at: NOW, refused: false };
    for (const [ms, said] of [[20_000, "20 s"], [150_000, "3 min"], [9_000_000, "3 h"]] as const) {
      await with_(deployOf({ state: "failed", error: { ...e, retryAt: NOW + ms } }));
      assert.ok(sectionText().includes(`Tries again in about ${said}.`), said);
      cleanup();
    }
  });

  test("newer: names both versions", async () => {
    await with_(deployOf({ state: "newer", page: { build: "9c41e07", version: "1.29.0-beta.2", at: DEPLOYED_AT } }));
    assert.equal(status(), "The page runs build 9c41e07 (1.29.0-beta.2), newer than this server's 1.28.0");
    assert.ok(sectionText().includes("This server never rolls the page back by itself."));
  });

  test("other-build: the same version, another build", async () => {
    await with_(deployOf({ state: "other-build", page: { build: "9c41e07", version: "1.28.0", at: DEPLOYED_AT } }));
    assert.equal(status(), "The page runs build 9c41e07 of this server's own version (1.28.0), deployed by another server");
  });

  test("no-bundle: says so, gives the reason and points at the log; the button cannot be pressed", async () => {
    await with_(deployOf({ state: "no-bundle", bundle: null, noBundle: "The build ran without the page's copy (build/servicecue/deploy.json is missing)." }));
    assert.equal(status(), "This server's build has no copy of the page");
    assert.ok(sectionText().includes("The build ran without the page's copy (build/servicecue/deploy.json is missing). The reason is in the log."));
    assert.equal((screen.getByRole("link", { name: "log" }) as HTMLAnchorElement).getAttribute("href"), "/log");
    assert.equal(updateButton()?.disabled, true);
  });

  test("unchecked (a token, publishing not yet at the page): says the build has not been read", async () => {
    await with_(deployOf({ state: "unchecked", page: null, files: null }));
    assert.equal(status(), "Updating is on. The page's build has not been read yet.");
  });

  test("the time is written in the app's zone, not this machine's, and in the operator's clock format", async () => {
    for (const [zone, said] of [["America/Chicago", "21 Oct, 8:14 AM"], ["UTC", "21 Oct, 1:14 PM"], ["Asia/Tokyo", "21 Oct, 10:14 PM"]] as const) {
      await with_(deployOf(), { timeZone: zone });
      assert.equal(status(), `Up to date: build 3f2a91c (1.28.0), deployed ${said}`, zone);
      cleanup();
    }
    setDisplayHourCycle("24h");
    await with_(deployOf(), { timeZone: "America/Chicago" });
    assert.ok(status().endsWith("deployed 21 Oct, 08:14"));
  });

  test("a month is three letters whatever the locale calls it: September is Sep, not Sept", async () => {
    await with_(deployOf({ page: { build: "3f2a91c", version: "1.28.0", at: Date.UTC(2026, 8, 4, 13, 14) } }), { timeZone: "UTC" });
    assert.equal(status(), "Up to date: build 3f2a91c (1.28.0), deployed 4 Sep, 1:14 PM");
  });

  test("a zone Intl does not know is the host's, never an error in the card", async () => {
    await with_(deployOf(), { timeZone: "Mars/Olympus_Mons" });
    assert.ok(status().startsWith("Up to date: build 3f2a91c (1.28.0), deployed 21 Oct"));
  });
});

describe("a zone the card is not given is the app's, for the date as well as the time", () => {
  // The date half used a bare Intl.DateTimeFormat (the browser's zone) while the time
  // half took the app's: the browser's day beside the app's hour. Opposite sides of UTC.
  for (const [zone, said] of [["Pacific/Auckland", "22 Oct, 2:14 AM"], ["America/Los_Angeles", "21 Oct, 6:14 AM"]] as const) {
    test(zone, async () => {
      setDisplayTimeZone({ timezone: zone });
      await with_(deployOf(), { timeZone: "Mars/Olympus_Mons" });
      assert.equal(status(), `Up to date: build 3f2a91c (1.28.0), deployed ${said}`);
    });
  }
});

describe("the Cloudflare connection disclosure", () => {
  const opened = () => screen.getByRole("button", { name: "Cloudflare connection" }).getAttribute("aria-expanded");
  const mountRaw = async (deploy: DeployStatus, pollMs = 5_000, setDto = true) => {
    if (setDto) server.dto = dtoOf(deploy);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const router = routerAt("/servicecue/manage", "/servicecue/manage", "/settings/integrations");
    render(
      React.createElement(RouterContextProvider, {
        router,
        children: React.createElement(QueryClientProvider, { client }, React.createElement(TooltipProvider, null, React.createElement(PublicLinkCard, { ...NAMES, timeZone: "UTC", pollMs }))),
      } as never),
    );
    await eventually(() => assert.ok(screen.getByRole("button", { name: "Cloudflare connection" })));
    await settle();
  };

  test("opens by itself for a failed update and for a build with no page, so neither hides", async () => {
    await mountRaw(deployOf({ state: "failed", error: { message: "x", code: null, status: null, step: "upload the files", at: NOW, refused: false, retryAt: null } }));
    assert.equal(opened(), "true");
    assert.ok(status().startsWith("Couldn't update the page"));
    cleanup();
    await mountRaw(deployOf({ state: "no-bundle", bundle: null, noBundle: "none" }));
    assert.equal(opened(), "true");
  });

  test("stays open when the update is fixed after it failed, until the operator shuts it", async () => {
    await mountRaw(deployOf({ state: "failed", error: { message: "x", code: null, status: null, step: "upload the files", at: NOW, refused: false, retryAt: NOW + 60_000 } }), 40);
    assert.equal(opened(), "true");
    server.dto = dtoOf(deployOf());
    await eventually(() => assert.ok(status().startsWith("Up to date:")));
    assert.equal(opened(), "true");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cloudflare connection" }));
      await settle();
    });
    assert.equal(opened(), "false");
  });

  test("a publish answer with no deploy status opens the disclosure without throwing", async () => {
    server.dto = { ...dtoOf(deployOf()), deploy: undefined } as unknown as PublishSettingsDTO;
    await mountRaw(deployOf(), 5_000, false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cloudflare connection" }));
      await settle();
    });
    assert.equal(opened(), "true");
    assert.equal(screen.queryByRole("heading", { name: "Keep the page up to date" }) === null, true);
  });

  test("stays shut for the states that need nothing, and the operator can still shut an open one", async () => {
    for (const state of ["current", "updating", "waiting", "newer", "off"] as const) {
      await mountRaw(deployOf({ state }));
      assert.equal(opened(), "false", state);
      cleanup();
    }
    await mountRaw(deployOf({ state: "no-bundle", bundle: null, noBundle: "none" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cloudflare connection" }));
      await settle();
    });
    assert.equal(opened(), "false");
  });
});

describe("the API token", () => {
  test("is never shown: a stored one reads as the mask, and nothing the card draws holds it", async () => {
    await with_(deployOf());
    assert.deepEqual(shown(tokField()), STORED);
    assert.equal(tokField().type, "password");
    assert.ok(!(document.body.textContent ?? "").includes(TOKEN));
  });

  test("a pasted one is sent once, and what the card holds afterwards is the mask", async () => {
    await with_(NO_TOKEN());
    type(acctField(), ACCOUNT);
    type(tokField(), TOKEN);
    assert.equal(tokField().type, "password");
    await leave(tokField());
    assert.deepEqual(server.posts, [["credentials", { accountId: ACCOUNT, token: TOKEN }]]);
    await eventually(() => assert.deepEqual(shown(tokField()), STORED));
    assert.ok(!(document.body.textContent ?? "").includes(TOKEN));
    assert.equal(status(), "Up to date: build 3f2a91c (1.28.0), deployed 21 Oct, 8:14 AM");
  });

  const dialog = () => screen.findByRole("alertdialog");
  const answer = async (name: string) => {
    const d = await dialog();
    await act(async () => {
      fireEvent.click(within(d).getByRole("button", { name }));
      await settle();
    });
  };

  test("clearing it asks first, and on yes sends an empty token, and updating is off", async () => {
    await with_(deployOf());
    fireEvent.keyDown(tokField(), { key: "Backspace" });
    await leave(tokField());
    const d = await dialog();
    assert.ok((d.textContent ?? "").includes("Stop keeping the page up to date?"));
    assert.ok((d.textContent ?? "").includes("The token is deleted from this server; to turn updating on again you will need a new token from Cloudflare."));
    // Nothing is deleted while the question is open.
    assert.deepEqual(server.posts, []);
    await answer("Delete the token");
    await eventually(() => assert.deepEqual(server.posts, [["credentials", { token: "" }]]));
    await eventually(() => assert.equal(updateButton() === null, true));
    assert.ok(status().startsWith("Not updating:"));
  });

  test("saying no to that puts the mask back and sends nothing", async () => {
    await with_(deployOf());
    fireEvent.keyDown(tokField(), { key: "Backspace" });
    await leave(tokField());
    await answer("Cancel");
    await settle();
    assert.deepEqual(server.posts, []);
    assert.deepEqual(shown(tokField()), STORED);
    assert.ok(status().startsWith("Up to date:"));
  });

  test("emptying the account ID with a token stored asks the same question, and on yes clears both", async () => {
    await with_(deployOf());
    type(acctField(), "");
    await leave(acctField());
    const d = await dialog();
    assert.ok((d.textContent ?? "").includes("Stop keeping the page up to date?"));
    assert.deepEqual(server.posts, []);
    await answer("Delete the token");
    await eventually(() => assert.deepEqual(server.posts, [["credentials", { token: "" }]]));
    await eventually(() => assert.ok(status().startsWith("Not updating:")));
  });

  test("saying no to that puts the stored account ID back and sends nothing", async () => {
    await with_(deployOf());
    type(acctField(), "");
    await leave(acctField());
    await answer("Cancel");
    await settle();
    assert.deepEqual(server.posts, []);
    assert.equal(acctField().value, ACCOUNT);
    assert.deepEqual(shown(tokField()), STORED);
    assert.ok(status().startsWith("Up to date:"));
  });

  test("a save the route refuses leaves nothing typed behind: the mask and the stored account are back, and the next blur sends nothing", async () => {
    const f = stubFetchWithLog((url, init) => {
      if (init?.method === "POST" && url.endsWith("/deploy-credentials")) {
        server.posts.push(["credentials", JSON.parse(String(init.body))]);
        return reply(400, { error: "Cloudflare did not accept that account ID." });
      }
      if (url === "/api/servicecue/publish") return ok(server.dto);
      return ok({});
    });
    try {
      await with_(deployOf());
      type(acctField(), "fedcba9876543210fedcba9876543210");
      type(tokField(), TOKEN);
      await leave(tokField());
      await eventually(() => assert.ok(sectionText().includes("Cloudflare did not accept that account ID.")));
      assert.deepEqual(shown(tokField()), STORED);
      assert.equal(acctField().value, ACCOUNT);
      await leave(tokField());
      await leave(acctField());
      assert.equal(server.posts.length, 1, "the typed token was sent again");
    } finally {
      f.restore();
    }
  });

  test("leaving the mask as it is sends nothing", async () => {
    await with_(deployOf());
    await leave(tokField());
    await leave(acctField());
    assert.deepEqual(server.posts, []);
  });

  test("an account ID typed with no token waits for one: the route wants both, so nothing is sent", async () => {
    await with_(NO_TOKEN());
    type(acctField(), ACCOUNT);
    await leave(acctField());
    assert.deepEqual(server.posts, []);
  });

  test("a token with no account ID is said at once, and nothing is sent", async () => {
    await with_(NO_TOKEN());
    type(tokField(), TOKEN);
    await leave(tokField());
    assert.deepEqual(server.posts, []);
    assert.ok(sectionText().includes("Enter the Cloudflare account ID with the token."));
  });

  test("a new account ID beside a stored token is sent alone, and the token is left", async () => {
    await with_(deployOf());
    type(acctField(), "fedcba9876543210fedcba9876543210");
    await leave(acctField());
    assert.deepEqual(server.posts, [["credentials", { accountId: "fedcba9876543210fedcba9876543210" }]]);
  });

  test("Tab from an edited account ID reaches the token field: nothing is saved, or disabled, until focus leaves both", async () => {
    await with_(deployOf());
    type(acctField(), "fedcba9876543210fedcba9876543210");
    await act(async () => {
      fireEvent.blur(acctField(), { relatedTarget: tokField() });
      await settle();
    });
    assert.deepEqual(server.posts, [], "a save started on the way to the token field");
    assert.equal(tokField().disabled, false, "the token field was disabled as Tab moved to it");
    await act(async () => {
      fireEvent.blur(tokField(), { relatedTarget: acctField() });
      await settle();
    });
    assert.deepEqual(server.posts, [], "a save started on the way back");
    await leave(tokField());
    assert.deepEqual(server.posts, [["credentials", { accountId: "fedcba9876543210fedcba9876543210" }]]);
  });

  test("a token that reads as the mask is not a token: put back over the mask, it is not sent", async () => {
    await with_(deployOf());
    type(tokField(), "x");
    // The operator undoes the keystroke: the field holds the bullets again, now as a draft.
    type(tokField(), FORM_MASK);
    await leave(tokField());
    assert.deepEqual(server.posts, [], "the mask was sent as a token");
  });

  test("drops a read that was in flight when a save began, instead of putting back what the save changed", async () => {
    await with_(NO_TOKEN(), { pollMs: 30 });
    server.slowRead = 150;
    // A poll is on its way, carrying what the server holds now: no token.
    const before = server.reads;
    await eventually(() => assert.ok(server.reads >= before + 1, `reads: ${server.reads}`));
    type(acctField(), ACCOUNT);
    type(tokField(), TOKEN);
    await leave(tokField());
    await eventually(() => assert.ok(status().startsWith("Up to date:"), status()));
    // Watch for the stale answer landing: it would put "Not updating" back until the next poll corrects it.
    const seen: string[] = [];
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      seen.push(status().slice(0, 12));
    }
    assert.equal(seen.some((s) => s.startsWith("Not updating")), false, `the card went back to no token: ${seen.join(",")}`);
  });

  test("a refusal from the route is shown where the operator is looking, not swallowed", async () => {
    server.credentials = () => {
      throw new Error("never reached");
    };
    const f = stubFetchWithLog((url, init) => {
      if (init?.method === "POST" && url.endsWith("/deploy-credentials")) return reply(400, { error: "The Cloudflare account ID is 32 hexadecimal digits." });
      if (url === "/api/servicecue/publish") return ok(server.dto);
      return ok({});
    });
    try {
      await with_(NO_TOKEN());
      type(acctField(), "nope");
      type(tokField(), TOKEN);
      await leave(tokField());
      await eventually(() => assert.ok(sectionText().includes("The Cloudflare account ID is 32 hexadecimal digits.")));
    } finally {
      f.restore();
    }
  });
});

describe("Update the page now", () => {
  const dialog = () => screen.findByRole("alertdialog");
  const press = async (name: string) => {
    const d = await dialog();
    await act(async () => {
      fireEvent.click(within(d).getByRole("button", { name }));
      await settle();
    });
  };
  const click = async () => {
    await act(async () => {
      fireEvent.click(updateButton()!);
      await settle();
    });
  };

  const NEWER = {
    status: 409,
    json: {
      error: "The page was deployed from 1.29.0-beta.2, which is newer than this server's 1.28.0.",
      code: "newer",
      pageVersion: "1.29.0-beta.2",
      runningVersion: "1.28.0",
      deploy: deployOf({ state: "newer", page: { build: "9c41e07", version: "1.29.0-beta.2", at: DEPLOYED_AT } }),
    },
  };

  test("waits as long as a deploy may take, not the 15 s every other request gets", async () => {
    // Each timeout signal made, with its length; none is live, so nothing outlives the test.
    const made = new Map<AbortSignal, number>();
    const real = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => {
      const signal = new AbortController().signal;
      made.set(signal, ms);
      return signal;
    };
    try {
      await with_(deployOf({ page: { build: "0ldbuild", version: "1.27.0", at: DEPLOYED_AT }, state: "failed", error: null }));
      await click();
      const signal = server.deploySignals[0];
      assert.ok(signal, "the request went with no signal");
      assert.equal(made.get(signal), DEPLOY_NOW_TIMEOUT_MS);
    } finally {
      AbortSignal.timeout = real;
    }
  });

  test("a deploy that outlasts the request is still going, not a failure: the status line carries the outcome", async () => {
    await with_(deployOf({ page: { build: "0ldbuild", version: "1.27.0", at: DEPLOYED_AT }, state: "failed", error: null }));
    server.deployAnswers = [{ status: 0, json: null }];
    await click();
    await eventually(() => assert.ok(sectionText().includes("Still updating. The status above says when it is done."), sectionText()));
    assert.ok(!/timed out/.test(sectionText()), "a deploy still under way was reported as timed out");
  });

  test("posts with no body when nothing needs confirming, and takes the answer as the new status", async () => {
    await with_(deployOf({ page: { build: "0ldbuild", version: "1.27.0", at: DEPLOYED_AT }, state: "failed", error: null }));
    server.deployAnswers = [{ status: 200, json: dtoOf(deployOf()) }];
    await click();
    assert.deepEqual(server.posts, [["deploy", {}]]);
    await eventually(() => assert.ok(status().startsWith("Up to date:")));
  });

  test("a newer page asks first, naming both versions, and replaces it only on yes, with confirmDowngrade", async () => {
    await with_(deployOf({ state: "newer", page: { build: "9c41e07", version: "1.29.0-beta.2", at: DEPLOYED_AT } }));
    server.deployAnswers = [NEWER, { status: 200, json: dtoOf(deployOf()) }];
    await click();
    const d = await dialog();
    assert.ok((d.textContent ?? "").includes("1.29.0-beta.2"));
    assert.ok((d.textContent ?? "").includes("1.28.0"));
    // Nothing is replaced while the question is open.
    assert.deepEqual(server.posts, [["deploy", {}]]);
    await press("Replace the page");
    await eventually(() => assert.deepEqual(server.posts, [["deploy", {}], ["deploy", { confirmDowngrade: true }]]));
    await eventually(() => assert.ok(status().startsWith("Up to date:")));
  });

  test("saying no to the question leaves the page alone: no second request", async () => {
    await with_(deployOf({ state: "newer", page: { build: "9c41e07", version: "1.29.0-beta.2", at: DEPLOYED_AT } }));
    server.deployAnswers = [NEWER];
    await click();
    await press("Leave it");
    await settle();
    assert.deepEqual(server.posts, [["deploy", {}]]);
    assert.equal(screen.queryByRole("alertdialog") === null, true);
    assert.ok(status().startsWith("The page runs build 9c41e07"));
    assert.equal(updateButton()?.disabled, false);
  });

  test("another build of the same version asks too, naming that build", async () => {
    await with_(deployOf({ state: "other-build", page: { build: "9c41e07", version: "1.28.0", at: DEPLOYED_AT } }));
    server.deployAnswers = [
      {
        status: 409,
        json: {
          error: "The page is build 9c41e07 of this server's own version 1.28.0.",
          code: "other-build",
          pageBuild: "9c41e07",
          pageVersion: "1.28.0",
          deploy: deployOf({ state: "other-build", page: { build: "9c41e07", version: "1.28.0", at: DEPLOYED_AT } }),
        },
      },
      { status: 200, json: dtoOf(deployOf()) },
    ];
    await click();
    const d = await dialog();
    assert.ok((d.textContent ?? "").includes("9c41e07"));
    await press("Replace the page");
    await eventually(() => assert.deepEqual(server.posts.at(-1), ["deploy", { confirmDowngrade: true }]));
  });

  test("asked again after yes, a refusal is shown rather than asked in a loop", async () => {
    await with_(deployOf({ state: "newer", page: { build: "9c41e07", version: "1.29.0-beta.2", at: DEPLOYED_AT } }));
    server.deployAnswers = [NEWER];
    await click();
    await press("Replace the page");
    await eventually(() => assert.equal(server.posts.length, 2));
    await settle();
    assert.equal(server.posts.length, 2);
    assert.equal(screen.queryByRole("alertdialog") === null, true);
    assert.ok(sectionText().includes("newer than this server's 1.28.0"));
  });

  test("too soon (429): says how many seconds, and the button waits", async () => {
    await with_(deployOf());
    server.deployAnswers = [{ status: 429, json: { error: "The page was updated a moment ago. Try again in 41 seconds.", code: "too-soon", retryAfterSec: 41, deploy: deployOf() } }];
    await click();
    await eventually(() => assert.ok(sectionText().includes("Try again in 41 s.")));
    assert.equal(updateButton()?.disabled, true);
  });

  describe("while a service is under way", () => {
    const LIVE = ["A PCO service is live", "SPL is recording"];
    const pressLocked = async () => {
      const locked = lockedButton();
      assert.equal(locked !== null, true, "the button does not read as an override during a service");
      await act(async () => {
        fireEvent.click(locked!);
        await settle();
      });
    };
    const SERVICE_LIVE = (reasons: string[]) => ({
      status: 409,
      json: { error: `Updating the page now would interrupt: ${reasons.join(", ")}.`, code: "service-live", reasons, deploy: deployOf({ state: "waiting", waitingFor: "live", liveReasons: reasons }) },
    });

    test("the button is locked, asks first naming what it would interrupt, and sends override only after yes", async () => {
      await with_(deployOf({ state: "waiting", waitingFor: "live", liveReasons: LIVE }));
      server.deployAnswers = [{ status: 200, json: dtoOf(deployOf()) }];
      await pressLocked();
      const d = await dialog();
      assert.ok((d.textContent ?? "").includes("Service in progress"));
      assert.ok((d.textContent ?? "").includes("would interrupt: A PCO service is live, SPL is recording"), d.textContent ?? "");
      assert.deepEqual(server.posts, [], "a request went before the operator said yes");
      await press("Override & update anyway");
      await eventually(() => assert.deepEqual(server.posts, [["deploy", { override: true }]]));
      await eventually(() => assert.ok(status().startsWith("Up to date:")));
    });

    test("saying no sends nothing", async () => {
      await with_(deployOf({ state: "unchecked", liveReasons: LIVE }));
      await pressLocked();
      await press("Cancel");
      await settle();
      assert.deepEqual(server.posts, []);
      assert.equal(lockedButton() !== null, true, "a page not yet read is still guarded");
    });

    test("a page already on this build is not guarded: there is nothing to upload", async () => {
      await with_(deployOf({ liveReasons: LIVE }));
      assert.equal(lockedButton() === null, true, "a page already on this build is guarded");
      assert.equal(updateButton()?.disabled, false);
    });

    test("a service the status had not seen yet: the server's refusal asks the same question, with its reasons, then overrides", async () => {
      await with_(deployOf({ page: { build: "0ldbuild", version: "1.27.0", at: DEPLOYED_AT }, state: "failed", error: null }));
      server.deployAnswers = [SERVICE_LIVE(["Attendance is recording"]), { status: 200, json: dtoOf(deployOf()) }];
      await click();
      const d = await dialog();
      assert.ok((d.textContent ?? "").includes("would interrupt: Attendance is recording"), d.textContent ?? "");
      assert.deepEqual(server.posts, [["deploy", {}]]);
      await press("Override & update anyway");
      await eventually(() => assert.deepEqual(server.posts, [["deploy", {}], ["deploy", { override: true }]]));
    });

    test("refused again after the override, the refusal is shown rather than asked in a loop", async () => {
      await with_(deployOf({ state: "waiting", waitingFor: "live", liveReasons: LIVE }));
      server.deployAnswers = [SERVICE_LIVE(LIVE)];
      await pressLocked();
      await press("Override & update anyway");
      await eventually(() => assert.equal(server.posts.length, 1));
      await settle();
      assert.equal(server.posts.length, 1);
      assert.equal(screen.queryByRole("alertdialog") === null, true);
      assert.ok(sectionText().includes("Updating the page now would interrupt"));
    });

    test("composes with the downgrade question: a newer page during a service needs both, and the second request carries both", async () => {
      await with_(deployOf({ state: "newer", liveReasons: LIVE, page: { build: "9c41e07", version: "1.29.0-beta.2", at: DEPLOYED_AT } }));
      server.deployAnswers = [NEWER, { status: 200, json: dtoOf(deployOf()) }];
      await pressLocked();
      await press("Override & update anyway");
      await eventually(() => assert.deepEqual(server.posts, [["deploy", { override: true }]]));
      await press("Replace the page");
      await eventually(() => assert.deepEqual(server.posts, [["deploy", { override: true }], ["deploy", { confirmDowngrade: true, override: true }]]));
    });
  });

  test("already current: says so", async () => {
    await with_(deployOf());
    server.deployAnswers = [{ status: 200, json: { ...dtoOf(deployOf()), already: "current" } }];
    await click();
    await eventually(() => assert.ok(sectionText().includes("Already up to date.")));
  });

  test("gone ahead with the service state unknown: says that it did", async () => {
    await with_(deployOf({ state: "waiting" }));
    server.deployAnswers = [{ status: 200, json: { ...dtoOf(deployOf()), serviceState: "unknown" } }];
    await click();
    await eventually(() =>
      assert.ok(sectionText().includes("Updated the page. Planning Center had not said whether a service is live, so this went ahead without knowing.")),
    );
  });

  test("a live service (409) refused past the override and a failed deploy (502) say the server's words, and the status is the one the refusal carried", async () => {
    await with_(deployOf({ state: "waiting" }));
    const words = "Updating the page now would interrupt: A PCO service is live. It updates when the service ends, or send override: true to update it anyway.";
    server.deployAnswers = [
      { status: 409, json: { error: words, code: "service-live", reasons: ["A PCO service is live"], deploy: deployOf({ state: "waiting", waitingFor: "live", liveReasons: ["A PCO service is live"] }) } },
    ];
    await click();
    await press("Override & update anyway");
    await eventually(() => assert.ok(sectionText().includes(words), sectionText()));
    assert.equal(status(), "Waiting for the service to end, then updating to build 3f2a91c (1.28.0)", "the status is not the one the refusal carried");

    server.deployAnswers = [
      {
        status: 502,
        json: {
          error: "The page could not be updated: Service unavailable. It is unchanged.",
          code: "failed",
          deploy: deployOf({
            state: "failed",
            error: { message: "Service unavailable.", code: null, status: 503, step: "upload the files", at: NOW, refused: false, retryAt: NOW + 60_000 },
          }),
        },
      },
    ];
    // The refusal's status says a service is under way: the button is now the override, and asks again.
    await act(async () => {
      fireEvent.click(lockedButton()!);
      await settle();
    });
    await press("Override & update anyway");
    await eventually(() => assert.ok(status().startsWith("Couldn't update the page: Service unavailable")));
    assert.ok(sectionText().includes("The page could not be updated: Service unavailable. It is unchanged."));
  });
});

describe("a change of the page's address", () => {
  const MOVED = "https://another.example-account.example";
  const addrField = () => screen.getByLabelText(/^Page address/) as HTMLInputElement;
  const pubTokField = () => screen.getByLabelText(/^Publishing token/) as HTMLInputElement;
  const move = async () => {
    type(addrField(), MOVED);
    type(pubTokField(), "tok-for-the-other-page-0123456789abcdef");
    await leave(pubTokField());
  };
  const answer = async (name: string) => {
    const d = await screen.findByRole("alertdialog");
    assert.match(d.textContent ?? "", /Cloudflare account ID and API token are saved for/);
    await act(async () => {
      fireEvent.click(within(d).getByRole("button", { name }));
      await settle();
    });
  };

  test("asks first when Cloudflare credentials are stored, and kept, sends nothing and puts the address back", async () => {
    await with_(deployOf());
    await move();
    await answer("Keep the address");
    assert.deepEqual(server.posts, [], "the address went before the operator said yes");
    assert.equal(addrField().value, ORIGIN);
  });

  test("on yes, sends it, and says the credentials went with the old address", async () => {
    await with_(deployOf());
    server.save = (body) => ({ ...server.dto, url: String(body.url), deploy: NO_TOKEN(), deployRemoved: true });
    await move();
    await answer("Change the address");
    await eventually(() => assert.deepEqual(server.posts.map(([what]) => what), ["save"]));
    await eventually(() => assert.match(alerts(), /The Cloudflare account ID and API token went with the old address/));
  });

  test("asks at the switch too, when publishing is off and a new address is switched on", async () => {
    server.dto = { ...dtoOf(deployOf()), enabled: false, status: { ...dtoOf(deployOf()).status, enabled: false, state: "off" } };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const router = routerAt("/servicecue/manage", "/servicecue/manage", "/settings/integrations");
    render(
      React.createElement(RouterContextProvider, {
        router,
        children: React.createElement(QueryClientProvider, { client }, React.createElement(TooltipProvider, null, React.createElement(PublicLinkCard, { ...NAMES }), React.createElement(ConfirmHost))),
      } as never),
    );
    await eventually(() => assert.ok(screen.getByRole("switch", { name: "Publish ServiceCue to the web" })));
    await settle();
    type(addrField(), MOVED);
    type(pubTokField(), "tok-for-the-other-page-0123456789abcdef");
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Publish ServiceCue to the web" }));
      await settle();
    });
    await answer("Keep the address");
    assert.deepEqual(server.posts, [], "the switch sent a new address before the operator said yes");
  });

  test("does not ask when no Cloudflare credentials are stored", async () => {
    await with_(NO_TOKEN());
    await move();
    await eventually(() => assert.deepEqual(server.posts.map(([what]) => what), ["save"]));
    assert.equal(screen.queryByRole("alertdialog"), null);
  });
});

describe("live status", () => {
  test("moves from updating to current on the card's own poll, with no reload and no extra request of its own", async () => {
    await with_(deployOf({ state: "updating" }), { pollMs: 40 });
    assert.ok(status().startsWith("Updating the page"));
    server.dto = dtoOf(deployOf());
    await eventually(() => assert.ok(status().startsWith("Up to date:")));
    assert.equal(updateButton()?.disabled, false);
  });
});
