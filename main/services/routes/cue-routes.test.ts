// Calling a cue: the gate, the guards, and the answers a voice assistant reads.
//
// Everything here runs the REAL route module against the real engine through
// route-harness, so these are the bytes a caller gets. The only stub is
// Companion's own HTTP API — a test that presses a button turns something on in
// a building.
//
// Four things are guarded that have no other check anywhere:
//
//  - a call with no token is 401. Without it, "anyone who can reach the port"
//    can turn the projectors off during a service from a phone on the guest wifi.
//  - `call.by-name` never fires from the bus. A cue that fired itself because a
//    snapshot changed is the failure this whole feature must not have.
//  - the cooldown applies to a CALL, not just to a triggered fire. A voice
//    assistant that mishears "again" is a double press.
//  - `POST /api/action/invoke` with no Origin needs a token, while the app's own
//    same-origin page still works. Half of that is easy to break silently.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, describe, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("cue-routes-", { home: true });

const { cueRoutes } = await import("./cue-routes.js");
const { automationRoutes } = await import("./automation-routes.js");
const { callRoute } = await import("./route-harness.js");
const { captureConsole } = await import("../fixtures/capture-console.js");
const { automationEngine } = await import("../automation-engine.js");
const { automationLog } = await import("../automation-log.js");
const { cueTokens } = await import("../cue-tokens.js");
const { secretsStore } = await import("../secrets.js");
const { handlerErrorStatus } = await import("../remote-server.js");
const { BodyTooLargeError, MAX_JSON_BODY_BYTES } = await import("./context.js");
const { errorMessage } = await import("../errors.js");
const { companionApi, companionDeps } = await import("../companion-api.js");
const { companionExportFixture, FIXTURE_PAGES, FIXTURE_PAGE_IDS, fixtureActionId } = await import(
  "../fixtures/companion-export.js"
);
type CompanionButton = import("../companion-export.js").CompanionButton;
const { stageController } = await import("../stage-controller.js");
const { integrationManager } = await import("../integration-manager.js");
const { AUTOMATION_TRIGGERS } = await import("../automation-triggers.js");
const { CALL_TRIGGER_ID } = await import("../cue-aliases.js");
const { fingerprintParams, readFingerprint } = await import("../companion-fingerprint.js");
const { runCompanionReconcile } = await import("../companion-reconcile.js");
const { cueStates, SETTLE_MS } = await import("../cue-states.js");
const { __resetWatches, stateProbeDeps } = await import("../companion-state-probe.js");
const { learnAgainParams } = await import("../companion-state-learn.js");
const { reaperDeps, reaperService } = await import("../reaper-service.js");
const { builtinCuesDeps, __resetBuiltinCues } = await import("../builtin-cues.js");
const { onceStore } = await import("../automation-once-store.js");

// ── Fixtures ──────────────────────────────────────────────────────────────────

/** Every press the stubbed Companion received. */
let presses: string[] = [];

/**
 * What the stubbed Companion's custom variables hold, and every read of one.
 *
 * A name that is not a key here answers 404, which is Companion's own answer
 * for a variable that does not exist.
 */
let variables: Record<string, string> = {};
let variableReads: string[] = [];

/**
 * A live PCO service, or none.
 *
 * stageController has no setter for this — nothing in production sets it from
 * outside — so the private fields are written directly. The alternative is a
 * production seam that exists only for a test, which is worse.
 */
function setPco(live: Record<string, unknown> | null, planTitle: string | null = null): void {
  const c = stageController as unknown as { lastLive: unknown; state: Record<string, unknown> };
  c.lastLive = live;
  c.state = { ...c.state, planTitle };
}

/** PCO answering, with nothing on. The baseline every cue needs to run. */
const setQuiet = () => setPco({ mode: "none", serviceTimeId: null, targetAt: null, serviceTimeStartsAt: null });
/** A plan item live (item mode always carries the item's id); `over` changes what the test is about. */
const setLive = (planTitle: string, over: Record<string, unknown> = {}) => setPco({ mode: "item", currentItemId: "i1", serviceTimeId: "st-1", ...over }, planTitle);

/**
 * Whether the Planning Center integration counts as set up.
 *
 * `service.is-not-live` fails closed only when PCO is CONFIGURED — an install
 * with no Planning Center at all must not have every cue refused forever — so
 * every case here has to say which it is. The manager has no setter for it
 * (nothing in production sets it from outside), so getStates is wrapped.
 */
type State = ReturnType<typeof integrationManager.getStates>[number];
const realGetStates = integrationManager.getStates.bind(integrationManager);
function setPcoConfigured(configured: boolean): void {
  integrationManager.getStates = () => {
    const states = realGetStates();
    // The manager reports nothing at all until it is initialised, which in this
    // suite it never is — so the row is added rather than patched.
    if (!states.some((s) => s.id === "planning-center")) {
      return [...states, { id: "planning-center", connection: "disconnected", configured } as State];
    }
    return states.map((s) => (s.id === "planning-center" ? { ...s, configured } : s));
  };
}

/**
 * A configured Companion row on the integration manager, for the duration of
 * one case.
 *
 * `integrationManager.test(id)` throws "Unknown integration" until the manager
 * has been initialised, and initialising it here would start every service in
 * the app. The row is seeded directly instead — the same reason the PCO state
 * above is written directly rather than through a production seam that exists
 * only for a test. Returns its own undo.
 */
function withCompanionRow(): () => void {
  const states = (integrationManager as unknown as { states: Map<string, unknown> }).states;
  const had = states.has("companion");
  const before = states.get("companion");
  states.set("companion", {
    id: "companion",
    connection: "disconnected",
    message: null,
    enabled: true,
    configured: true,
    config: { host: "10.0.0.5", port: 8000 },
  });
  return () => {
    if (had) states.set("companion", before);
    else states.delete("companion");
  };
}

let TOKEN = "";

/**
 * The default Companion stub: the export, a press, and a custom variable read.
 *
 * A function rather than an inline assignment because two describes below
 * replace `companionDeps.fetch` in their own `before` and never put it back —
 * so a describe that needs the variable read has to reinstall this. Found by a
 * custom-variable read being answered with the whole export document.
 */
function installCompanionStub(): void {
  companionDeps.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/press")) {
      presses.push(url);
      return new Response("ok", { status: 200 });
    }
    const variable = /\/api\/custom-variable\/([^/]+)\/value$/.exec(url);
    if (variable) {
      const name = decodeURIComponent(variable[1]!);
      variableReads.push(name);
      const value = variables[name];
      return value === undefined
        ? new Response("Not found", { status: 404 })
        : new Response(value, { status: 200 });
    }
    // A MODULE variable, which Companion serves at its own path. Held in the
    // same map under `<label>:<name>` — the spelling a binding uses — so a test
    // that binds one reads it back through the real dispatch rather than
    // through a second stub that could answer for a URL nothing builds.
    const moduleVariable = /\/api\/variable\/([^/]+)\/([^/]+)\/value$/.exec(url);
    if (moduleVariable) {
      const ref = `${decodeURIComponent(moduleVariable[1]!)}:${decodeURIComponent(moduleVariable[2]!)}`;
      variableReads.push(ref);
      const value = variables[ref];
      return value === undefined
        ? new Response("Not found", { status: 404 })
        : new Response(value, { status: 200 });
    }
    return Response.json(companionExportFixture());
  };
}

before(async () => {
  companionDeps.getTarget = async () => ({ host: "10.0.0.5", port: 8000 });
  installCompanionStub();
  await automationEngine.init();
  await automationEngine.setSettings({ simulate: false, disarmed: false });
  TOKEN = (await cueTokens.mint("Home Assistant")).secret;
});

/** A function, not a constant: TOKEN is minted in `before`, which runs after
 *  module scope. Captured as a constant it is "Bearer " and every case 401s. */
const auth = (): Record<string, string> => ({ authorization: `Bearer ${TOKEN}` });
/** What a browser on this server's own page sends on a POST or DELETE over plain
 *  HTTP on a LAN address: an Origin, and NO Sec-Fetch-Site — browsers send the
 *  Fetch-metadata headers only to HTTPS or localhost. This is what the operator's
 *  browser actually sends to a real install. */
const browser = {
  origin: "http://stage.local:8788",
  host: "stage.local:8788",
};

/** Wipe the rules and the log, then install one cue. */
async function withCue(over: Record<string, unknown> = {}): Promise<string> {
  for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
  await automationLog.clear();
  const rule = await automationEngine.addRule({
    name: "Projectors ON",
    enabled: true,
    trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on", says: "the projectors" } },
    conditions: [{ id: "service.is-not-live", params: {} }],
    action: { id: "companion.press", params: { page: 17, row: 2, col: 6, label: "Projectors ON" } },
    cooldownSec: 0,
    oncePerService: false,
    ...over,
  });
  return rule.id;
}

/** A button offer's slug, as a string. */
const slugOf = (b: Record<string, unknown>): string => String(b.slug ?? "");

const call = (name: string, opts: Record<string, unknown> = {}) =>
  callRoute(cueRoutes, `/api/cues/${name}`, { method: "POST", headers: auth(), ...opts });

beforeEach(() => {
  presses = [];
  variables = {};
  variableReads = [];
  cueStates.invalidate();
  // A real press in the previous case is remembered for eight seconds, and the
  // next case's first call would be compared against IT rather than against the
  // variable it sets up. Cancels the settle re-read with it.
  cueStates.__resetSettle();
  setQuiet();
  setPcoConfigured(true);
  companionApi.invalidate();
});

// ── The gate ──────────────────────────────────────────────────────────────────

describe("the token gate on a call", () => {
  test("no Authorization header is 401", async () => {
    await withCue();
    const r = await callRoute(cueRoutes, "/api/cues/projectors_on", { method: "POST" });
    assert.equal(r.status, 401);
    assert.equal(presses.length, 0, "nothing may be pressed before the caller is known");
  });

  test("a wrong token is 401, not 403 — we do not confirm the cue exists", async () => {
    await withCue();
    const r = await call("projectors_on", { headers: { authorization: "Bearer su_wrong" } });
    assert.equal(r.status, 401);
  });

  test("the refusal line says WHICH header problem it was", async () => {
    // Three refusals that read identically as a 401 and are fixed in three
    // different places. The log used to say "no valid token" for all of them.
    await withCue();
    const warns: string[] = [];
    const real = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(" ")); };
    try {
      await callRoute(cueRoutes, "/api/cues/projectors_on", { method: "POST" });
      await call("projectors_on", { headers: { authorization: "su_bare_no_scheme" } });
      await call("projectors_on", { headers: { authorization: "Bearer su_wrong" } });
    } finally {
      console.warn = real;
    }
    const refusals = warns.filter((w) => w.includes("[cues] refused"));
    assert.equal(refusals.length, 3, `expected three refusal lines, got ${JSON.stringify(warns)}`);
    assert.match(refusals[0]!, /no Authorization header/);
    assert.match(refusals[1]!, /not "Bearer <token>"/);
    assert.match(refusals[2]!, /not recognised/);
    assert.equal(refusals.some((w) => w.includes("su_wrong") || w.includes("su_bare")), false, "a refusal line carried the token");
  });

  test("a same-origin browser calls a cue as the console, no token", async () => {
    // The premise this route was built on — no operator-at-the-console case —
    // stopped being true when a cue button became a layout object. A browser on
    // this origin can already press the same gear through /api/action/invoke
    // and edit the rule itself, so this grants nothing new. See the header.
    await withCue();
    const r = await callRoute(cueRoutes, "/api/cues/projectors_on", {
      method: "POST",
      headers: browser,
    });
    assert.equal(r.status, 200);
  });

  test("the console is who the log says pressed it", async () => {
    // "the settings page", the label the management routes use, is wrong on a
    // panel in the auditorium — an operator reading /log has to be able to tell
    // a cue button from a Test press.
    await withCue();
    await callRoute(cueRoutes, "/api/cues/projectors_on", { method: "POST", headers: browser });
    assert.equal(automationLog.list()[0]?.caller, "console");
  });

  test("no Origin still needs a token", async () => {
    await withCue();
    const r = await callRoute(cueRoutes, "/api/cues/projectors_on", { method: "POST", headers: {} });
    assert.equal(r.status, 401);
  });

  test("simulate mode answers 200 but SAYS it was simulated", async () => {
    // Simulate is on by default on a fresh install. A plain 200 here is a Home
    // Assistant switch that flips with the projectors still off.
    await withCue();
    await automationEngine.setSettings({ simulate: true });
    const lines: string[] = [];
    const real = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    let r;
    try {
      r = await call("projectors_on");
    } finally {
      console.log = real;
    }
    await automationEngine.setSettings({ simulate: false });

    assert.equal(r.status, 200);
    const body = r.json as { ok: boolean; detail: string; simulated?: true };
    assert.equal(body.simulated, true);
    assert.match(body.detail, /^would press/);
    assert.equal(presses.length, 0);
    // The LOG says so too. It used to read a bare "dispatched", identical to a
    // real press, so an operator reading /log with the projectors dark had
    // nothing to go on; only the response body carried the flag.
    const verdict = lines.find((l) => l.includes("[cues] projectors_on by"));
    assert.ok(verdict, `no verdict line: ${JSON.stringify(lines)}`);
    assert.match(verdict!, /dispatched \(simulated\)/);
  });

  test("a valid token fires it", async () => {
    await withCue();
    const r = await call("projectors_on");
    assert.equal(r.status, 200);
    assert.deepEqual((r.json as { ok: boolean }).ok, true);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/17/2/6/press"]);
  });
});

// ── What the token path does when the secrets file will not cooperate ────────
//
// Three documented invariants in cue-tokens.ts with nothing asserting them.
// Each was reintroduced against the whole suite and each stayed green, which is
// how they got here.
//
//  - `touch` RETURNS its failure rather than logging it away, and the caller
//    carries it into the answer. Mutated to `{ ok: true, detail: "" }`, every
//    Home Assistant call succeeds while `lastUsedAt` never advances — the token
//    page shows a token as unused while it is being used hourly, and an
//    operator revokes a working one.
//  - an unreadable token LIST rethrows, so the route answers 500 rather than
//    "your token is wrong". Replaced with `return []`, a corrupt secrets.bin
//    answers 401 "token not recognised — minted on another server, revoked, or
//    mistyped" to every caller: a sentence that sends somebody re-minting
//    tokens on a Sunday morning over a file that will not parse.
//  - `bearerOf` is case-insensitive per RFC 7235. `Authorization: bearer su_x`
//    is legal and is what a hand-written Home Assistant `rest_command` header
//    emits, which is the documented integration path.

describe("the secrets file will not take the write", () => {
  const realUpdateSecret = secretsStore.updateSecret.bind(secretsStore);

  test("the cue still fires, and BOTH fields of touch's answer are the failure", async () => {
    // The unit half: two fields, and the detail is the operator's whole
    // evidence. `{ ok: false }` with an empty detail is a line in the log that
    // says nothing.
    const minted = await cueTokens.mint("Read-only disk");
    secretsStore.updateSecret = async () => {
      throw new Error("EROFS: read-only file system, open 'secrets.bin'");
    };
    try {
      const touched = await cueTokens.touch(minted.token.id);
      assert.equal(touched.ok, false);
      assert.match(touched.detail, /could not record token use: EROFS: read-only file system/);
    } finally {
      secretsStore.updateSecret = realUpdateSecret;
    }
  });

  test("the route answers 200 with the failure in `detail`, and says so on the log", async () => {
    await withCue();
    const minted = await cueTokens.mint("Read-only disk 2");
    const warns: string[] = [];
    const realWarn = console.warn;
    let r;
    try {
      secretsStore.updateSecret = async () => {
        throw new Error("ENOSPC: no space left on device");
      };
      console.warn = (...a: unknown[]) => void warns.push(a.map(String).join(" "));
      r = await call("projectors_on", { headers: { authorization: `Bearer ${minted.secret}` } });
    } finally {
      console.warn = realWarn;
      secretsStore.updateSecret = realUpdateSecret;
    }

    // The cue FIRED. A write that failed must never stop a projector turning on.
    assert.equal(r.status, 200);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/17/2/6/press"]);
    // And the caller was told, in the body and on the log.
    assert.match(
      String((r.json as { detail: string }).detail),
      /could not record token use: ENOSPC: no space left on device/,
    );
    assert.ok(
      warns.some((w) => w.includes("could not record token use") && w.includes("ENOSPC")),
      `the failure never reached the log: ${JSON.stringify(warns)}`,
    );

    // WHAT IS NOT ASSERTED HERE, and why. The obvious next line is that
    // `lastUsedAt` has not advanced — and it is only true of the stub. Driven
    // against a real server with the data directory chmod 555, the token list
    // reads the NEW timestamp until the process restarts, and null after it:
    //
    //   POST /api/cues/projectors_off  ->  200, detail carries EACCES
    //   GET  /api/cues/tokens          ->  lastUsedAt 2026-09-14T15:51:00.491Z
    //   restart, GET /api/cues/tokens  ->  lastUsedAt null
    //
    // secretsStore.setSecret mutates the in-memory blob and THEN persists, and
    // nothing rolls the cache back when the persist throws — so a failed save
    // reads as saved until the next restart, for every secret in the app and
    // not only this one. That is a defect in secrets.ts with a blast radius
    // across every integration credential, not something to pin here: a stub
    // that throws before the mutation would let this file assert a property the
    // real server does not have.
    //
    // What the operator actually has either way is the two things above: the
    // `detail` in the answer and the [cues] line in the log.
  });
});

// ── Two token writes at once ──────────────────────────────────────────────────
//
// mint, revoke and touch each rewrite the whole list. Built from a read taken
// before an await, a touch landing after a revoke wrote the revoked token back,
// and one landing after a mint wrote the new token out. Each test holds touch's
// read of the list open while the other write lands, then lets it finish.

/** Hold the next read of the secrets until the returned function is called. */
function holdNextSecretsRead(): () => void {
  const real = secretsStore.getSecrets.bind(secretsStore);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let armed = true;
  secretsStore.getSecrets = async (id) => {
    const value = await real(id);
    if (armed) {
      armed = false;
      await held;
    }
    return value;
  };
  return () => {
    release();
    secretsStore.getSecrets = real;
  };
}

describe("a touch landing beside another token write", () => {
  test("a token revoked while a call with it records its use stays revoked", async () => {
    const minted = await cueTokens.mint("Being revoked");
    const release = holdNextSecretsRead();
    let touching: Promise<{ ok: boolean; detail: string }>;
    try {
      touching = cueTokens.touch(minted.token.id);
      assert.equal(await cueTokens.revoke(minted.token.id), true);
    } finally {
      release();
    }
    await touching;
    assert.equal(await cueTokens.verify(minted.secret), null, "the revoked token works again");
  });

  test("a token minted while a call records its use is still there", async () => {
    const using = await cueTokens.mint("In use");
    const release = holdNextSecretsRead();
    let touching: Promise<{ ok: boolean; detail: string }>;
    let fresh: Awaited<ReturnType<typeof cueTokens.mint>>;
    try {
      touching = cueTokens.touch(using.token.id);
      fresh = await cueTokens.mint("Minted meanwhile");
    } finally {
      release();
    }
    assert.deepEqual(await touching, { ok: true, detail: "" });
    assert.equal((await cueTokens.verify(fresh.secret))?.label, "Minted meanwhile", "the minted token was lost");
    assert.notEqual((await cueTokens.list()).find((t) => t.id === using.token.id)?.lastUsedAt, null);
  });
});

describe("the token list will not parse", () => {
  const LIST_MARKER = "PLAINTEXT-MARKER-123";
  test("a call is 500 saying the list will not parse, NOT 401 'your token is wrong', and quotes none of it", async () => {
    await withCue();
    // Unquoted where the parse fails, so JSON.parse's own message quotes it:
    // that message once rode the thrown error, and its cause, to the log.
    await secretsStore.setSecret("companion", "cueTokens", `[{"hash":${LIST_MARKER}}]`);
    try {
      // callRoute stops at the route — the mapping from an unlabelled throw to a
      // status lives in remote-server's dispatcher — so the status is asserted
      // through that dispatcher's own exported rule rather than a second copy of
      // it here. `assert.rejects` is the half that was broken: `return []` makes
      // this answer 401 and never throw at all.
      let thrown: unknown = null;
      await assert.rejects(
        () => call("projectors_on"),
        (err: unknown) => {
          thrown = err;
          return /command tokens are unreadable/.test(errorMessage(err));
        },
      );
      assert.equal(handlerErrorStatus(thrown), 500);
      assert.match(errorMessage(thrown), /not valid JSON/);
      const shown = inspect(thrown, { depth: null });
      const pieces = Array.from({ length: LIST_MARKER.length - 5 }, (_, i) => LIST_MARKER.slice(i, i + 6));
      assert.deepEqual(pieces.filter((p) => shown.includes(p)), [], `the stored list reached the error:\n${shown}`);
      assert.equal(presses.length, 0, "nothing may be pressed when the caller cannot be identified");
    } finally {
      await secretsStore.setSecret("companion", "cueTokens", "[]");
      TOKEN = (await cueTokens.mint("Home Assistant")).secret;
    }
  });

  test("and the token LIST route surfaces it too, rather than showing no tokens", async () => {
    // GET /api/cues/tokens is the page an operator opens to work out what is
    // wrong. An empty list there reads as "somebody revoked them all".
    await secretsStore.setSecret("companion", "cueTokens", "]]]");
    try {
      await assert.rejects(
        () => callRoute(cueRoutes, "/api/cues/tokens", { method: "GET" }),
        /command tokens are unreadable/,
      );
    } finally {
      await secretsStore.setSecret("companion", "cueTokens", "[]");
      TOKEN = (await cueTokens.mint("Home Assistant")).secret;
    }
  });
});

describe("the Authorization scheme is case-insensitive, per RFC 7235", () => {
  // `bearer` in lower case is what a hand-written Home Assistant rest_command
  // header emits, and that is the documented integration path. The regex has
  // always carried /i and nothing has ever exercised it: /^Bearer (.*)$/ passes
  // every other test in the suite.
  // The header parse itself is asserted in cue-refusal-reason.test.ts, beside
  // the other pure facts about cue-tokens. This is the end of the path: the
  // real route, the real engine, a real press.
  test("a lower-case scheme fires the cue end to end", async () => {
    await withCue();
    const r = await call("projectors_on", { headers: { authorization: `bearer ${TOKEN}` } });
    assert.equal(r.status, 200);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/17/2/6/press"]);
  });
});

// ── The same-origin exemption on the management writes ────────────────────────

describe("the browser exemption is an Origin naming this server", () => {
  // Two mistakes, in order. First the exemption accepted `Sec-Fetch-Site:
  // same-origin` ALONE, and curl with that header minted a token. Then it
  // required Sec-Fetch-Site AND Origin — and a real operator's browser on a
  // plain-HTTP LAN install never sends Sec-Fetch-Site at all (browsers send it
  // only to HTTPS or localhost), so the settings page answered 401 to its own
  // import. The rule now: an Origin naming this server, and if Sec-Fetch-Site
  // is present it must agree.
  const mint = (headers: Record<string, string>) =>
    callRoute(cueRoutes, "/api/cues/tokens", {
      method: "POST",
      headers,
      body: { label: "curl" },
    });

  test("Sec-Fetch-Site alone is 401", async () => {
    const r = await mint({ "sec-fetch-site": "same-origin", host: "stage.local:8788" });
    assert.equal(r.status, 401);
  });

  test("a matching Origin with no Sec-Fetch-Site is allowed — that is a browser on plain HTTP", async () => {
    const r = await mint(browser);
    assert.equal(r.status, 201, "the settings page on a LAN install answered 401 to its own write");
    await callRoute(cueRoutes, `/api/cues/tokens/${(r.json as { token: { id: string } }).token.id}`, {
      method: "DELETE",
      headers: browser,
    });
  });

  test("a matching Origin with Sec-Fetch-Site: same-origin is allowed — a browser on localhost or HTTPS", async () => {
    const r = await mint({ ...browser, "sec-fetch-site": "same-origin" });
    assert.equal(r.status, 201);
    await callRoute(cueRoutes, `/api/cues/tokens/${(r.json as { token: { id: string } }).token.id}`, {
      method: "DELETE",
      headers: browser,
    });
  });

  test("an Origin naming somebody else is 401 here, and 403 before it ever arrives", async () => {
    // remote-server refuses a cross-origin write with 403 before routing (see
    // remote-server.test.ts for that matrix). This is the second line: even if it
    // did arrive, the exemption does not apply to it.
    const r = await mint({
      "sec-fetch-site": "same-origin",
      origin: "https://evil.example",
      host: "stage.local:8788",
    });
    assert.equal(r.status, 401);
  });

  test("a browser that says cross-site is believed, whatever its Origin says", async () => {
    const r = await mint({
      "sec-fetch-site": "cross-site",
      origin: "http://stage.local:8788",
      host: "stage.local:8788",
    });
    assert.equal(r.status, 401);
  });

  test("`same-site` is not `same-origin`", async () => {
    const r = await mint({
      "sec-fetch-site": "same-site",
      origin: "http://stage.local:8788",
      host: "stage.local:8788",
    });
    assert.equal(r.status, 401);
  });

  test("the same rule covers revoke, import-pairs and buttons/refresh", async () => {
    const half = { "sec-fetch-site": "same-origin", host: "stage.local:8788" };
    assert.equal(
      (await callRoute(cueRoutes, "/api/cues/tokens/whatever", { method: "DELETE", headers: half })).status,
      401,
    );
    assert.equal(
      (await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: half })).status,
      401,
    );
    assert.equal(
      (await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: half,
        body: { pairs: [] },
      })).status,
      401,
    );
    // And each of them works for the app's own page.
    assert.equal(
      (await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser })).status,
      200,
    );
  });
});

// ── The guards ────────────────────────────────────────────────────────────────

describe("guards on a call", () => {
  test("an unknown name is 404", async () => {
    await withCue();
    const r = await call("nothing_by_that_name");
    assert.equal(r.status, 404);
    assert.equal((r.json as { reason: string }).reason, "unknown");
  });

  test("Live parked past SERVICE END is not a live service: the teardown cue runs", async () => {
    // The engine reads the controller's live reading through live-service-gate.ts
    // serviceRunning, as the recorders do. Parked on the trailing item below
    // SERVICE END the service is over, and every cue carrying "no service is
    // live" was refused until somebody moved Live.
    await withCue();
    setLive("The Gospel Way", { currentItemId: "buffer", serviceEnded: true });
    const r = await call("projectors_on");
    assert.equal(r.status, 200, `refused: ${JSON.stringify(r.json)}`);
    assert.equal(presses.length, 1);
  });

  test("a live service is 409, with a sentence an assistant can say", async () => {
    await withCue();
    setLive("The Gospel Way");
    const r = await call("projectors_on");
    assert.equal(r.status, 409);
    const body = r.json as { error: string; reason: string; plan: string };
    assert.equal(body.reason, "service-live");
    assert.equal(body.error, "The Gospel Way is live");
    assert.equal(body.plan, "The Gospel Way");
    assert.equal(presses.length, 0);
  });

  test("a disabled rule is 409, not 404 — the cue exists, it is switched off", async () => {
    await withCue({ enabled: false });
    const r = await call("projectors_on");
    assert.equal(r.status, 409);
    assert.equal((r.json as { reason: string }).reason, "disabled");
  });

  test("THE COOLDOWN: a second call inside it is 409 and presses nothing", async () => {
    await withCue({ cooldownSec: 60 });
    assert.equal((await call("projectors_on")).status, 200);

    const second = await call("projectors_on");
    assert.equal(second.status, 409, "a repeat inside the cooldown must be refused");
    assert.equal((second.json as { reason: string }).reason, "cooldown");
    assert.match((second.json as { error: string }).error, /try again in \d+ seconds?/);
    assert.equal(presses.length, 1, "exactly one press reached Companion");
    assert.deepEqual(second.json, { error: "projectors_on just ran — try again in 60 seconds", reason: "cooldown" });
  });

  test("disarmed refuses everything, cue or not", async () => {
    await withCue();
    await automationEngine.setSettings({ disarmed: true });
    const r = await call("projectors_on");
    await automationEngine.setSettings({ disarmed: false });
    assert.equal(r.status, 409);
    assert.equal((r.json as { reason: string }).reason, "disarmed");
  });
});

describe("what Planning Center says, and failing closed", () => {
  // The condition every imported cue carries. It was `mode !== "item"`, which
  // held ten minutes before a service and held whenever PCO could not be read —
  // the two moments a lighting shutdown is most likely to be asked for by
  // mistake. A wrong cue during setup is worse than a cue that does not fire.
  const HOUR = 60 * 60_000;

  test("preservice inside the hour is 409, and says so", async () => {
    await withCue();
    setPco(
      { mode: "preservice", serviceTimeId: "st-1", targetAt: new Date(Date.now() + 10 * 60_000).toISOString() },
      "The Gospel Way",
    );
    const r = await call("projectors_on");
    assert.equal(r.status, 409);
    const body = r.json as { reason: string; error: string; plan: string };
    assert.equal(body.reason, "service-live");
    assert.equal(body.error, "The Gospel Way is about to start");
    assert.equal(body.plan, "The Gospel Way");
    assert.equal(presses.length, 0);
  });

  test("preservice for a service days away still runs — PCO reports it all week", async () => {
    await withCue();
    setPco(
      { mode: "preservice", serviceTimeId: "st-1", targetAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString() },
      "Next Sunday",
    );
    assert.equal((await call("projectors_on")).status, 200);
  });

  test("no PCO state at all, with Planning Center configured, is 409", async () => {
    await withCue();
    setPco(null);
    const r = await call("projectors_on");
    assert.equal(r.status, 409);
    assert.equal((r.json as { reason: string }).reason, "planning-center-unknown");
    assert.match((r.json as { error: string }).error, /Planning Center is not answering/);
    assert.equal(presses.length, 0);
  });

  test("no PCO state and no Planning Center configured runs — there is nothing to check", async () => {
    await withCue();
    setPco(null);
    setPcoConfigured(false);
    assert.equal((await call("projectors_on")).status, 200);
  });
});

describe("oncePerService on a CALL", () => {
  test("the second call in the same service occurrence is 409", async () => {
    // Silently ignored before: the flag was read from the rule for a triggered
    // fire and nowhere on this path, so "the announcement, once" ran as often as
    // anybody asked.
    await withCue({ oncePerService: true });
    // Quiet, but with a service occurrence to key on: a Tuesday rehearsal with
    // Sunday's plan loaded is exactly this.
    setPco({
      mode: "preservice",
      serviceTimeId: "st-42",
      targetAt: new Date(Date.now() + 4 * 24 * 60 * 60_000).toISOString(),
    });

    assert.equal((await call("projectors_on")).status, 200);
    const second = await call("projectors_on");
    assert.equal(second.status, 409);
    assert.equal((second.json as { reason: string }).reason, "once-per-service");
    assert.deepEqual(second.json, { error: "projectors_on has already run for this service", reason: "once-per-service" });
    assert.equal(presses.length, 1, "exactly one press reached Companion");
  });

  test("a different service occurrence starts it over", async () => {
    await withCue({ oncePerService: true });
    const at = (id: string) =>
      setPco({
        mode: "preservice",
        serviceTimeId: id,
        targetAt: new Date(Date.now() + 4 * 24 * 60 * 60_000).toISOString(),
      });
    at("st-9am");
    assert.equal((await call("projectors_on")).status, 200);
    at("st-11am");
    assert.equal((await call("projectors_on")).status, 200);
    assert.equal(presses.length, 2);
  });
});

describe("confirmRequired", () => {
  test("the first call is 202 and presses nothing; the second, carrying the token, runs", async () => {
    await withCue({ confirmRequired: true });

    const first = await call("projectors_on");
    assert.equal(first.status, 202);
    const { confirm, expiresInSec } = first.json as { confirm: string; expiresInSec: number };
    assert.ok(confirm, "a confirmation token comes back");
    assert.equal(expiresInSec, 30);
    assert.equal(presses.length, 0);

    const second = await call(`projectors_on?confirm=${confirm}`);
    assert.equal(second.status, 200);
    assert.equal(presses.length, 1);
  });

  test("a wrong confirmation is refused and hands out a fresh one", async () => {
    await withCue({ confirmRequired: true });
    await call("projectors_on");
    const r = await call("projectors_on?confirm=not-the-token");
    assert.equal(r.status, 202);
    assert.equal(presses.length, 0);
  });

  test("a confirmation is SINGLE USE — replaying it hands out a fresh one and presses nothing", async () => {
    // Was untested: deleting the `pendingConfirm.delete` left the whole suite
    // green, so a voice assistant that retried a request (or anybody who read the
    // token out of a log) could fire the cue twice. The answer to a replay is
    // deliberately the same 202-with-a-new-token as any other unconfirmed call:
    // 409 would tell a caller which of its two problems it has, and there is
    // nothing useful it could do differently.
    await withCue({ confirmRequired: true, cooldownSec: 0 });
    const first = await automationEngine.callByName("projectors_on", { caller: "test", now: 1_000 });
    assert.equal(first.status, 202);
    const token = (first.body as { confirm: string }).confirm;

    const used = await automationEngine.callByName("projectors_on", {
      caller: "test",
      confirm: token,
      now: 2_000,
    });
    assert.equal(used.status, 200);
    assert.equal(presses.length, 1);

    const replay = await automationEngine.callByName("projectors_on", {
      caller: "test",
      confirm: token,
      now: 3_000,
    });
    assert.equal(replay.status, 202, "a spent confirmation ran the cue again");
    assert.notEqual((replay.body as { confirm: string }).confirm, token, "the same token came back");
    assert.equal(presses.length, 1, "a replayed confirmation pressed a second time");
  });

  test("a confirmation is compared in constant time, right or wrong", async (t) => {
    // Watched at crypto.timingSafeEqual, as every presented secret is (see
    // secret-compare.test.ts). A bare `===` never calls it.
    await withCue({ confirmRequired: true, cooldownSec: 0 });
    const first = await automationEngine.callByName("projectors_on", { caller: "test", now: 1_000 });
    const spy = t.mock.method(crypto, "timingSafeEqual");
    const wrong = await automationEngine.callByName("projectors_on", { caller: "test", confirm: "not-the-token", now: 2_000 });
    assert.equal(wrong.status, 202);
    assert.notEqual((first.body as { confirm: string }).confirm, (wrong.body as { confirm: string }).confirm);
    // An empty confirmation is no confirmation, and is refused before any compare.
    const empty = await automationEngine.callByName("projectors_on", { caller: "test", confirm: "", now: 2_100 });
    assert.equal(empty.status, 202);
    // The pending token with more after it: a different length, refused rather than thrown at.
    const pending = (empty.body as { confirm: string }).confirm;
    const longer = await automationEngine.callByName("projectors_on", { caller: "test", confirm: `${pending}x`, now: 2_200 });
    assert.equal(longer.status, 202);
    assert.equal(presses.length, 0, "a wrong, empty or longer confirmation pressed");
    const right = await automationEngine.callByName("projectors_on", {
      caller: "test",
      confirm: (longer.body as { confirm: string }).confirm,
      now: 3_000,
    });
    assert.equal(right.status, 200);
    assert.deepEqual(
      spy.mock.calls.map((c) => [(c.arguments[0] as Buffer).length, (c.arguments[1] as Buffer).length]),
      [[32, 32], [32, 32], [32, 32]],
    );
  });

  test("a confirmation EXPIRES after 30 seconds", async () => {
    // Also untested. The window is the whole reason walking away cancels a cue;
    // without it a token minted before the service is still good after it.
    await withCue({ confirmRequired: true, cooldownSec: 0 });
    const first = await automationEngine.callByName("projectors_on", { caller: "test", now: 1_000 });
    const token = (first.body as { confirm: string }).confirm;

    const late = await automationEngine.callByName("projectors_on", {
      caller: "test",
      confirm: token,
      now: 1_000 + 30_001,
    });
    assert.equal(late.status, 202, "a lapsed confirmation still ran the cue");
    assert.equal(presses.length, 0);

    // One millisecond inside the window is still good, so the guard is testing
    // the boundary and not merely "expiry exists".
    const second = await automationEngine.callByName("projectors_on", { caller: "test", now: 100_000 });
    const fresh = (second.body as { confirm: string }).confirm;
    const inTime = await automationEngine.callByName("projectors_on", {
      caller: "test",
      confirm: fresh,
      now: 100_000 + 29_999,
    });
    assert.equal(inTime.status, 200);
    assert.equal(presses.length, 1);
  });

  test("the confirmation may arrive in the body, for Home Assistant", async () => {
    await withCue({ confirmRequired: true });
    const first = await call("projectors_on");
    const { confirm } = first.json as { confirm: string };
    const r = await call("projectors_on", { body: { confirm } });
    assert.equal(r.status, 200);
    assert.equal(presses.length, 1);
  });
});

// ── The log ───────────────────────────────────────────────────────────────────

describe("the activity log", () => {
  test("a fired cue records the caller's token label", async () => {
    await withCue();
    await call("projectors_on");
    const entry = automationLog.list()[0]!;
    assert.equal(entry.caller, "Home Assistant");
    assert.match(entry.detail, /dispatched p17 r2 c6 "Projectors ON"/);
  });

  test("a BLOCKED cue is logged too, with the caller and the reason", async () => {
    await withCue();
    setLive("Sunday Morning");
    await call("projectors_on");
    const entry = automationLog.list()[0]!;
    assert.equal(entry.caller, "Home Assistant");
    assert.equal(entry.outcome, "condition-not-met");
    assert.match(entry.detail, /Sunday Morning is live/);
  });
});

// ── The trigger cannot fire itself ────────────────────────────────────────────

describe("a called cue never fires from an event", () => {
  test("didFire is false for every snapshot pair", async () => {
    const trigger = AUTOMATION_TRIGGERS[CALL_TRIGGER_ID]!;
    const snaps: unknown[] = [null, {}, { mode: "item" }, [{ id: "companion", connection: "connected" }], "x", 0];
    for (const prev of snaps) {
      for (const next of snaps) {
        assert.equal(
          trigger.didFire(prev, next, { name: "projectors_on" }, Date.now()),
          false,
          `didFire fired on ${JSON.stringify(prev)} -> ${JSON.stringify(next)}`,
        );
      }
    }
  });

  test("THE ENGINE refuses it even when didFire says yes", async () => {
    // didFire is the trigger author's discipline; this is the engine's. The
    // override is what makes this a test of the ENGINE rather than a second copy
    // of the one above — remove the CALL_CHANNEL skip in handleBroadcast and
    // this goes red while everything else stays green.
    await withCue();
    const trigger = AUTOMATION_TRIGGERS[CALL_TRIGGER_ID]!;
    const real = trigger.didFire;
    trigger.didFire = () => true;
    try {
      // Two broadcasts: the first seeds the channel, the second is the "edge".
      await automationEngine.__handleBroadcast("cue:call", { a: 1 }, Date.now());
      await automationEngine.__handleBroadcast("cue:call", { a: 2 }, Date.now() + 1000);
    } finally {
      trigger.didFire = real;
    }
    assert.equal(presses.length, 0, "a cue fired itself off the bus");
    assert.equal(automationLog.list().length, 0, "the engine evaluated a call-only rule");
  });
});

// ── Names are unique ──────────────────────────────────────────────────────────

describe("cue names", () => {
  test("a duplicate name is refused with 400", async () => {
    await withCue();
    const r = await callRoute(automationRoutes, "/api/automation/rules", {
      method: "POST",
      body: {
        name: "Another one",
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params: { name: "projectors_on" } },
        conditions: [],
        action: { id: "log.message", params: { message: "x" } },
        cooldownSec: 0,
        oncePerService: false,
      },
    });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /already used/);
    assert.equal(automationEngine.cueRules().length, 1);
  });

  test("a name that is not snake_case is refused", async () => {
    await withCue();
    const r = await callRoute(automationRoutes, "/api/automation/rules", {
      method: "POST",
      body: {
        name: "Shouty",
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params: { name: "Projectors ON!" } },
        conditions: [],
        action: { id: "log.message", params: { message: "x" } },
        cooldownSec: 0,
        oncePerService: false,
      },
    });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /lower_snake_case/);
  });
});

describe("a pair's state binding", () => {
  /** One rule POST, with whatever trigger params the case needs. */
  const post = (params: Record<string, string>) =>
    callRoute(automationRoutes, "/api/automation/rules", {
      method: "POST",
      body: {
        name: "Projectors ON",
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params },
        conditions: [],
        action: { id: "log.message", params: { message: "x" } },
        cooldownSec: 0,
        oncePerService: false,
      },
    });

  test("a variable name Companion could not have is refused with 400", async () => {
    // Accepted, it is a switch that reads unknown forever with nothing saying
    // which rule is wrong — the state route would answer 404 for it every poll.
    await withCue();
    const r = await post({ name: "screens_on", stateVariable: "../../projectors" });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /not a Companion variable/);
    assert.equal(automationEngine.cueRules().length, 1, "the rule was saved anyway");
  });

  test("on and off values that are the same string are refused with 400", async () => {
    await withCue();
    const r = await post({
      name: "screens_on",
      stateVariable: "screens_state",
      stateOnValue: "1",
      stateOffValue: "1",
    });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /could never be read/);
  });

  test("a good binding saves, and comes back on the rule", async () => {
    await withCue();
    const r = await post({ name: "screens_on", stateVariable: "screens_state" });
    assert.equal(r.status, 201);
    const saved = automationEngine.cueRules().find((x) => x.trigger.params.name === "screens_on");
    assert.equal(String(saved?.trigger.params.stateVariable), "screens_state");
  });
});

describe("GET /api/cues/manifest", () => {
  /** A bound pair and a lone cue, on the real engine through the real addRule. */
  async function withACueOfEachKind(): Promise<void> {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
    for (const [name, says, extra, params] of [
      ["projectors_on", "Projectors on", { stateVariable: "projectors_state" }, { page: 1, row: 0, col: 1 }],
      ["projectors_off", "Projectors off", {}, { page: 1, row: 0, col: 2 }],
      ["take_screens", "Take screens", {}, { page: 1, row: 2, col: 3 }],
    ] as const) {
      await automationEngine.addRule({
        name,
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params: { name, says, room: "Room A", ...extra } },
        conditions: [],
        action: { id: "companion.press", params: { ...params } },
        cooldownSec: 0,
        oncePerService: false,
      });
    }
  }

  const manifest = async () => {
    const r = await callRoute(cueRoutes, "/api/cues/manifest");
    assert.equal(r.status, 200);
    return r.json as {
      version: number;
      server: { name: string; lanUrl: string | null };
      switches: { id: string; name: string; on: string; off: string; state: string; available: boolean }[];
      buttons: { id: string; name: string; cue: string; available: boolean; builtin?: true }[];
    };
  };

  test("is an OPEN read, and lists a switch per pair and a button per lone cue", async () => {
    // Open like the states route and the YAML: cue names and on/off, never a
    // token. The thing reading it is an integration that has not been handed
    // one yet — this is how it finds out what to ask for.
    // Planning Center's Next item is offered once it is configured (beforeEach
    // says it is); these cases count what an install with nothing else offers.
    setPcoConfigured(false);
    await withACueOfEachKind();
    variables.projectors_state = "on";
    cueStates.invalidate();
    const m = await manifest();
    assert.deepEqual(
      m.switches.map((x) => `${x.id}|${x.name}|${x.on}|${x.off}|${x.state}|${x.available}`),
      ["projectors|Projectors|projectors_on|projectors_off|on|true"],
    );
    assert.deepEqual(
      // The app's own built-ins are listed too and carry `builtin: true`; this
      // assertion is about the cues the fixture saved. See builtin-cues.ts.
      m.buttons.filter((x) => !x.builtin).map((x) => `${x.id}|${x.name}|${x.cue}|${x.available}`),
      ["take_screens|Take screens|take_screens|true"],
    );
    assert.deepEqual(
      m.buttons.filter((x) => x.builtin).map((x) => x.id),
      ["display_refresh"],
      "the built-ins are not marked, or one appeared for an integration nothing enabled",
    );
    assert.equal(typeof m.server.name, "string");
  });

  test("the version goes up when a rule changes", async () => {
    // The only thing telling an integration to re-read. Frozen, a cue added on
    // a Saturday never appears anywhere.
    await withACueOfEachKind();
    const before = (await manifest()).version;
    await automationEngine.addRule({
      name: "house_lights",
      enabled: true,
      trigger: { id: CALL_TRIGGER_ID, params: { name: "house_lights", says: "House lights" } },
      conditions: [],
      action: { id: "companion.press", params: { page: 2, row: 2, col: 1 } },
      cooldownSec: 0,
      oncePerService: false,
    });
    const after = await manifest();
    assert.equal(String(after.version > before), "true");
    assert.equal(
      after.buttons.some((b) => b.id === "house_lights"),
      true,
    );
  });
});

describe("GET /api/cues/states", () => {
  /** A bound pair on the real engine, through the real addRule. */
  async function withBoundPair(params: Record<string, string> = {}): Promise<void> {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
    for (const [name, extra] of [
      ["projectors_on", { stateVariable: "projectors_state", ...params }],
      ["projectors_off", {}],
    ] as const) {
      await automationEngine.addRule({
        name,
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params: { name, ...extra } },
        conditions: [],
        action: { id: "companion.press", params: { page: 1, row: 0, col: 1 } },
        cooldownSec: 0,
        oncePerService: false,
      });
    }
  }

  const states = async (): Promise<Record<string, Record<string, unknown>>> => {
    const r = await callRoute(cueRoutes, "/api/cues/states");
    assert.equal(r.status, 200);
    return (r.json as { states: Record<string, Record<string, unknown>> }).states;
  };

  test("is an OPEN read — no token, like the YAML and the token list", async () => {
    // The thing polling it is a Home Assistant `rest` sensor, which carries no
    // token, and a same-origin GET sends no Origin to gate on.
    await withBoundPair();
    variables.projectors_state = "on";
    const r = await callRoute(cueRoutes, "/api/cues/states");
    assert.equal(r.status, 200);
  });

  test("answers on for the on value and off for the off value", async () => {
    await withBoundPair();
    variables.projectors_state = "on";
    assert.equal(String((await states()).projectors!.state), "on");

    cueStates.invalidate();
    variables.projectors_state = "off";
    assert.equal(String((await states()).projectors!.state), "off");
  });

  test("a variable Companion does not have is unknown, with the reason", async () => {
    await withBoundPair();
    const row = (await states()).projectors!;
    assert.equal(String(row.state), "unknown");
    assert.equal(String(row.reason), "no such custom variable in Companion");
    assert.equal(row.value, null);
  });

  test("a value that is neither says what it read", async () => {
    await withBoundPair();
    variables.projectors_state = "WARMUP";
    const row = (await states()).projectors!;
    assert.equal(String(row.state), "unknown");
    assert.equal(String(row.reason), 'value "WARMUP" matches neither "on" nor "off"');
  });

  test("an unbound pair is not in the answer at all", async () => {
    await withCue();
    assert.deepEqual(Object.keys(await states()), []);
    assert.deepEqual(variableReads, [], "an unbound pair must not read anything");
  });

  test("a binding saved inside the window is read back through the NEW variable", async () => {
    // The cache is five seconds and nothing dropped it when a rule changed, so
    // the operator saved a binding, the row refreshed, and it still reported the
    // old variable — for up to five seconds, contradicting what they had just
    // typed. No injected clock here on purpose: this is the real engine, the
    // real route and the real cache, inside the real window.
    await withBoundPair();
    variables.projectors_state = "on";
    variables.amps_state = "off";
    assert.equal(String((await states()).projectors!.variable), "projectors_state");

    const on = automationEngine.listRules().find((r) => r.trigger.params.name === "projectors_on")!;
    await automationEngine.updateRule(on.id, {
      trigger: { id: CALL_TRIGGER_ID, params: { ...on.trigger.params, stateVariable: "amps_state" } },
    });

    const row = (await states()).projectors!;
    assert.equal(String(row.variable), "amps_state", "the states answer is five seconds stale after a save");
    assert.equal(String(row.state), "off");
  });

  test("a read that REJECTS is still a 200, with that pair unknown", async () => {
    // getTarget reaches the config store, and its rejection escaped
    // readCustomVariable — which under a batch read of every bound pair was a
    // 500 here, taking out the Home Assistant sensor that covers all of them
    // for one unreadable file.
    await withBoundPair();
    const real = companionDeps.getTarget;
    companionDeps.getTarget = async () => {
      throw new Error("secrets.bin is unreadable");
    };
    try {
      const r = await callRoute(cueRoutes, "/api/cues/states");
      assert.equal(r.status, 200);
      const row = (r.json as { states: Record<string, Record<string, unknown>> }).states.projectors!;
      assert.equal(String(row.state), "unknown");
      assert.equal(String(row.reason), "secrets.bin is unreadable");
    } finally {
      companionDeps.getTarget = real;
    }
  });

  test("the answer is cached, so a second poll does not read Companion again", async () => {
    await withBoundPair();
    variables.projectors_state = "on";
    await states();
    assert.deepEqual(variableReads, ["projectors_state"]);
    await states();
    assert.deepEqual(variableReads, ["projectors_state"], "the second poll went to Companion");
  });
});

describe("a cue's former names", () => {
  /** The cue, renamed, still carrying the name Home Assistant was pasted with. */
  const renamed = () =>
    withCue({
      name: "Screens ON",
      trigger: {
        id: CALL_TRIGGER_ID,
        params: { name: "screens_on", says: "the screens", aliases: "projectors_on" },
      },
    });

  test("a call through a former name presses the button", async () => {
    // The whole point of keeping the old name: the HomeKit switch was created
    // from `rest_command.su_projectors_on` and nobody has re-pasted the YAML.
    await renamed();
    const r = await call("projectors_on");
    assert.equal(r.status, 200);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/17/2/6/press"]);
  });

  test("and the log line says BOTH names, with an arrow", async () => {
    // Otherwise the only trace of a Home Assistant still holding a stale name is
    // a line naming a cue that is not in the rules list under that name.
    await renamed();
    const lines: string[] = [];
    const real = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await call("projectors_on");
    } finally {
      console.log = real;
    }
    assert.ok(
      lines.includes("[cues] projectors_on → screens_on by Home Assistant: dispatched"),
      `no arrow line was logged; got:\n  ${lines.join("\n  ")}`,
    );
  });

  test("a call by the CURRENT name logs one name, not an arrow to itself", async () => {
    await renamed();
    const lines: string[] = [];
    const real = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await call("screens_on");
    } finally {
      console.log = real;
    }
    assert.ok(
      lines.includes("[cues] screens_on by Home Assistant: dispatched"),
      `the plain line is gone; got:\n  ${lines.join("\n  ")}`,
    );
  });

  test("a name that is nobody's, current or former, is still 404", async () => {
    await renamed();
    const r = await call("lobby_tvs_on");
    assert.equal(r.status, 404);
    assert.deepEqual(presses, []);
  });
});

// ── /api/action/invoke ────────────────────────────────────────────────────────

describe("the token gate on /api/action/invoke", () => {
  const invoke = (headers: Record<string, string>) =>
    callRoute(automationRoutes, "/api/action/invoke", {
      method: "POST",
      headers,
      body: { actionId: "log.message", params: { message: "hello" } },
    });

  test("no Origin and no token is 401", async () => {
    const r = await invoke({});
    assert.equal(r.status, 401);
  });

  test("no Origin WITH a token runs", async () => {
    const r = await invoke(auth());
    assert.equal(r.status, 200);
    assert.equal((r.json as { ok: boolean }).ok, true);
  });

  test("a same-origin browser still works, exactly as before", async () => {
    // remote-server has already refused a cross-origin write by the time a
    // request with an Origin reaches this handler, so an Origin here is ours.
    const r = await invoke(browser);
    assert.equal(r.status, 200);
    assert.equal((r.json as { ok: boolean }).ok, true);
  });

  // Before this, a same-origin operator pressing a refused layout button saw a
  // toast and nothing else: this route only ever logged a bearer-token caller,
  // and only who they were — never whether the press did anything. Both
  // callers below must leave the SAME line, generic (log.message, not a
  // baptism action), so the fix is not narrowed to the one feature that found it.
  // Headers as thunks, not values: auth() reads TOKEN, minted in `before` —
  // see the comment on auth() above this describe block.
  for (const [who, headersOf] of [["a same-origin browser", () => browser], ["a bearer token", () => auth()]] as const) {
    test(`${who} refused leaves a line on /log, not only a toast`, async () => {
      const original = console.warn;
      const lines: string[] = [];
      console.warn = (...args: unknown[]) => {
        if (typeof args[0] === "string" && args[0].startsWith("[action]")) lines.push(args[0]);
      };
      let r: Awaited<ReturnType<typeof callRoute>>;
      try {
        r = await callRoute(automationRoutes, "/api/action/invoke", {
          method: "POST",
          headers: headersOf(),
          body: { actionId: "nope.not.a.real.action" },
        });
      } finally {
        console.warn = original;
      }
      assert.equal((r.json as { ok: boolean }).ok, false);
      assert.equal(lines.length, 1, `expected exactly one [action] line, saw ${lines.length}`);
      assert.match(lines[0]!, /^\[action\] nope\.not\.a\.real\.action refused:/);
    });
  }
});

describe("POST /api/action/invoke checks params as a rule save does", () => {
  const invoke = (actionId: string, params: Record<string, unknown>) =>
    callRoute(automationRoutes, "/api/action/invoke", { method: "POST", headers: browser, body: { actionId, params } });

  test("a blank row and column is a 400 and presses nothing, not button p3 r0 c0", async () => {
    const r = await invoke("companion.press", { page: 3, row: "", col: "" });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /Row: Required/);
    assert.deepEqual(presses, []);
  });

  test("a fractional coordinate is a 400", async () => {
    const r = await invoke("companion.press", { page: 3, row: 1.5, col: 0 });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /Row: Must be a whole number/);
    assert.deepEqual(presses, []);
  });

  test("a multi-line or over-long text param is a 400", async () => {
    for (const message of ["one\ntwo", "a".repeat(501)]) {
      const r = await invoke("log.message", { message });
      assert.equal(r.status, 400);
      assert.match((r.json as { error: string }).error, /Message: Must be one line/);
    }
  });

  test("a valid invoke still runs", async () => {
    const r = await invoke("log.message", { message: "fine" });
    assert.equal(r.status, 200);
    assert.equal((r.json as { ok: boolean }).ok, true);
  });

  test("an unknown action is still the 200 that names it", async () => {
    const r = await invoke("nope.not.real", {});
    assert.equal(r.status, 200);
    assert.equal((r.json as { ok: boolean }).ok, false);
  });
});

// ── Tokens ────────────────────────────────────────────────────────────────────

describe("token management", () => {
  test("mint returns the secret once, and the list never carries a hash", async () => {
    const minted = await callRoute(cueRoutes, "/api/cues/tokens", {
      method: "POST",
      headers: browser,
      body: { label: "Kitchen tablet" },
    });
    assert.equal(minted.status, 201);
    const secret = (minted.json as { secret: string }).secret;
    assert.match(secret, /^su_/);

    const listed = await callRoute(cueRoutes, "/api/cues/tokens", { headers: browser });
    const tokens = (listed.json as { tokens: Record<string, unknown>[] }).tokens;
    assert.ok(tokens.some((t) => t.label === "Kitchen tablet"));
    for (const t of tokens) {
      assert.equal("hash" in t, false, "a hash reached a client");
      assert.equal(String(JSON.stringify(t)).includes("su_"), false);
    }

    // The minted token works, and revoking it stops it.
    const id = tokens.find((t) => t.label === "Kitchen tablet")!.id as string;
    await withCue();
    assert.equal((await call("projectors_on", { headers: { authorization: `Bearer ${secret}` } })).status, 200);

    const revoked = await callRoute(cueRoutes, `/api/cues/tokens/${id}`, {
      method: "DELETE",
      headers: browser,
    });
    assert.equal(revoked.status, 200);
    await withCue();
    assert.equal((await call("projectors_on", { headers: { authorization: `Bearer ${secret}` } })).status, 401);
  });

  test("LISTING is an open read, and carries nothing secret", async () => {
    // Deliberately ungated, like every other read in this app. A same-origin GET
    // sends no Origin, so the only thing it could be gated on is a header curl
    // can type — and the list is labels, ids and timestamps. The hashes never
    // leave cue-tokens.ts.
    const r = await callRoute(cueRoutes, "/api/cues/tokens");
    assert.equal(r.status, 200);
    const tokens = (r.json as { tokens: Record<string, unknown>[] }).tokens;
    assert.ok(tokens.length > 0);
    for (const t of tokens) {
      assert.equal("hash" in t, false, "a hash reached a client");
      assert.equal(JSON.stringify(t).includes("su_"), false);
    }
  });

  test("a call records lastUsedAt", async () => {
    await withCue();
    await call("projectors_on");
    const listed = await callRoute(cueRoutes, "/api/cues/tokens", { headers: browser });
    const ha = (listed.json as { tokens: { label: string; lastUsedAt: string | null }[] }).tokens.find(
      (t) => t.label === "Home Assistant",
    )!;
    assert.ok(ha.lastUsedAt, "the token's last use was recorded");
  });

  test("an 80-character label is accepted", async () => {
    const label = "x".repeat(80);
    const r = await callRoute(cueRoutes, "/api/cues/tokens", {
      method: "POST",
      headers: browser,
      body: { label },
    });
    assert.equal(r.status, 201);
    const body = r.json as { token: { id: string; label: string } };
    assert.equal(body.token.label, label);
    await callRoute(cueRoutes, `/api/cues/tokens/${body.token.id}`, {
      method: "DELETE",
      headers: browser,
    });
  });

  for (const [kind, label] of [
    ["an 81-character label", "x".repeat(81)],
    ["a label with a newline", "Kitchen\ntablet"],
    ["a non-string label", 123],
    ["a blank label", "   "],
  ] as const) {
    test(`${kind} is refused with 400`, async () => {
      const r = await callRoute(cueRoutes, "/api/cues/tokens", {
        method: "POST",
        headers: browser,
        body: { label },
      });
      assert.equal(r.status, 400);
      assert.equal(
        (r.json as { error: string }).error,
        "A token label must be a non-empty single line of at most 80 characters.",
      );
    });
  }
});

// ── Companion pickers ─────────────────────────────────────────────────────────

describe("the button and pair endpoints", () => {
  test("buttons come back grouped-ready, from the export", async () => {
    const r = await callRoute(cueRoutes, "/api/companion/buttons");
    assert.equal(r.status, 200);
    const body = r.json as { ok: boolean; buttons: { pageName: string; label: string }[] };
    assert.equal(body.ok, true);
    assert.equal(body.buttons.length, 30);
    assert.ok(body.buttons.some((b) => b.pageName === FIXTURE_PAGES.screens));
  });

  test("the button list carries the page list and colours, and no icon", async () => {
    const r = await callRoute(cueRoutes, "/api/companion/buttons");
    const body = r.json as {
      buttons: (CompanionButton & { icon?: unknown })[];
      pages: { page: number; name: string; labelled: number }[];
    };
    assert.deepEqual(
      body.pages.map((p) => `${p.page}|${p.name}|${p.labelled}`),
      [
        `1|${FIXTURE_PAGES.screens}|6`,
        `2|${FIXTURE_PAGES.lights}|6`,
        `3|${FIXTURE_PAGES.cameras}|6`,
        "4|PAGE|0",
        `5|${FIXTURE_PAGES.recorders}|11`,
      ],
    );
    const on = body.buttons.find((b) => b.page === 1 && b.row === 0 && b.col === 1)!;
    assert.deepEqual([on.bg, on.fg], ["#2e6691", "#f4f0ec"]);
    assert.equal(
      body.buttons.some((b) => "icon" in b),
      false,
      "an icon rode along on the list every screen loads",
    );
  });

  test("one page comes back with its extent, its keys and their icons", async () => {
    const r = await callRoute(cueRoutes, "/api/companion/pages/3");
    assert.equal(r.status, 200);
    const body = r.json as {
      ok: boolean;
      page: number;
      cols: number;
      rows: number;
      keys: { row: number; col: number; kind: string; label: string }[];
    };
    assert.deepEqual([body.ok, body.page, body.cols, body.rows], [true, 3, 13, 8]);
    assert.deepEqual(
      body.keys
        .filter((k) => k.kind === "reference")
        .map((k) => `${k.row}/${k.col}|${k.label}`),
      ["5/11|Projectors ON", "5/12|"],
    );
    const icon = (await callRoute(cueRoutes, "/api/companion/pages/1")).json as { keys: { icon: string | null }[] };
    assert.equal(icon.keys.filter((k) => k.icon?.startsWith("data:image/png")).length, 1);
  });

  test("a page's keys carry the live values of their variables, and only that page's are read", async () => {
    const real = companionDeps.fetch;
    const reads: string[] = [];
    const key = (text: string) => ({ type: "button-layered", style: { layers: [{ type: "text", text: { value: text, isExpression: false } }] } });
    const doc = {
      pages: {
        "1": { name: "One", controls: { "0": { "0": key("Seats $(Hall:free)"), "1": key("Plain") } } },
        "2": { name: "Two", controls: { "0": { "0": key("Other $(Elsewhere:n)") } } },
      },
    };
    companionDeps.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/variable/")) {
        reads.push(url);
        return new Response("42", { status: 200 });
      }
      return Response.json(doc);
    };
    companionApi.invalidate();
    try {
      const r = await callRoute(cueRoutes, "/api/companion/pages/1");
      const keys = (r.json as { keys: { label: string; text: string }[] }).keys;
      assert.deepEqual(
        keys.map((k) => `${k.label}|${k.text}`),
        ["Seats $(Hall:free)|Seats 42", "Plain|Plain"],
        "the label is the identity string and stays raw; the text is what the key shows",
      );
      assert.equal(reads.length, 1, reads.join(" "));
      assert.match(reads[0]!, /\/api\/variable\/Hall\/free\/value$/);
    } finally {
      companionDeps.fetch = real;
      companionApi.invalidate();
    }
  });

  test("a page Companion does not have is 404, and an unreachable Companion is 200 with the reason", async () => {
    assert.equal((await callRoute(cueRoutes, "/api/companion/pages/99")).status, 404);
    const real = companionDeps.fetch;
    companionDeps.fetch = async () => {
      throw new Error("connect EHOSTUNREACH");
    };
    companionApi.invalidate();
    try {
      const r = await callRoute(cueRoutes, "/api/companion/pages/1");
      assert.equal(r.status, 200);
      assert.equal((r.json as { ok: boolean }).ok, false);
      assert.match((r.json as { reason: string }).reason, /EHOSTUNREACH/);
    } finally {
      companionDeps.fetch = real;
      companionApi.invalidate();
    }
  });

  test("every button carries its page id and its action ids, so the picker can fingerprint it", async () => {
    // Without these on the wire the picker would have to make a second request
    // per button, and a rule created from it would be pinned to coordinates
    // alone — which is the whole bug the fingerprint exists to remove.
    const r = await callRoute(cueRoutes, "/api/companion/buttons");
    const buttons = (r.json as { buttons: CompanionButton[] }).buttons;
    const on = buttons.find((b) => b.page === 1 && b.row === 0 && b.col === 1)!;
    assert.equal(on.pageId, FIXTURE_PAGE_IDS[1]);
    assert.deepEqual(on.actionIds, [fixtureActionId(1, 0, 1, 0)]);
    assert.equal(
      buttons.every((b) => typeof b.pageId === "string" && Array.isArray(b.actionIds)),
      true,
      "a button came back without the fingerprint fields",
    );
  });

  test("an unreachable Companion answers 200 with the reason, so the picker can offer the fields", async () => {
    const real = companionDeps.fetch;
    companionDeps.fetch = async () => {
      throw new Error("EHOSTUNREACH");
    };
    companionApi.invalidate();
    try {
      const r = await callRoute(cueRoutes, "/api/companion/buttons");
      assert.equal(r.status, 200);
      const body = r.json as { ok: boolean; reason: string; buttons: unknown[] };
      assert.equal(body.ok, false);
      assert.match(body.reason, /EHOSTUNREACH/);
      assert.deepEqual(body.buttons, []);
    } finally {
      companionDeps.fetch = real;
      companionApi.invalidate();
    }
  });

  test("pairs carry a slug and whether the rule already exists", async () => {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
    const r = await callRoute(cueRoutes, "/api/companion/pairs");
    const pairs = (r.json as { pairs: { base: string; slug: string; exists: boolean }[] }).pairs;
    assert.equal(pairs.length, 6);
    assert.deepEqual(
      pairs.map((p) => p.slug),
      // "Projectors" is on both fixture pages, so both are prefixed. See
      // slugsForPairs — a plain slug would have one of them refused on import.
      // `deck_1` is a START/STOP pair, named `_on`/`_off` like every other.
      [
        "lobby_tvs",
        "room_a_screens_projectors",
        "room_a_lighting_projectors",
        "rig",
        "deck_1",
        "ptz",
      ],
    );
    assert.equal(pairs.every((p) => !p.exists), true);
  });

  test("the offer carries Companion's custom variables, for the state select", async () => {
    // EXACT. The fixture declares five and two of them are names Companion's own
    // value API could never answer for — offering one would bind a cue to a
    // permanent 404, chosen from a dropdown.
    const r = await callRoute(cueRoutes, "/api/companion/pairs");
    assert.deepEqual((r.json as { customVariables: string[] }).customVariables, [
      "house_lights_state",
      "lobby_tvs",
      "rig.state",
    ]);
  });

  test("the ticked-by-default pairs come from what the buttons DRIVE, not a page name", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const r = await callRoute(cueRoutes, "/api/companion/pairs");
    const body = r.json as { pairs: { slug: string; suggested: boolean }[]; defaultPages?: unknown };
    assert.deepEqual(
      body.pairs.filter((p) => p.suggested).map((p) => p.slug),
      ["room_a_screens_projectors", "room_a_lighting_projectors", "rig", "deck_1"],
    );
    // "lobby_tvs" drives generic-tcp-udp — something we cannot call a projector —
    // so it is offered unticked rather than pre-armed. "ptz" drives a Panasonic
    // camera, whose power the inference reads and which is still not on the
    // utility list: a camera pre-ticked is a cue somebody can say by accident,
    // and an unticked pair is one click away.
    assert.deepEqual(
      body.pairs.filter((p) => !p.suggested).map((p) => p.slug),
      ["lobby_tvs", "ptz"],
    );
    assert.equal("defaultPages" in body, false, "a site's page names came back over the wire");
  });
});

describe("importing pairs", () => {
  test("creates two rules per pair, guarded and on a cooldown", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
        pairs: { base: string; slug: string; page: number; on: unknown; off: unknown }[];
      }
    ).pairs.filter((p) => p.page === 1);

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    assert.equal(r.status, 200);
    const { created, skipped } = r.json as { created: string[]; skipped: unknown[] };
    assert.deepEqual(created, [
      "lobby_tvs_on",
      "lobby_tvs_off",
      "room_a_screens_projectors_on",
      "room_a_screens_projectors_off",
    ]);
    assert.deepEqual(skipped, []);

    const rules = automationEngine.cueRules();
    assert.equal(rules.length, 4);
    for (const rule of rules) {
      assert.deepEqual(rule.conditions, [{ id: "service.is-not-live", params: {} }]);
      assert.equal(rule.cooldownSec, 3);
      assert.equal(rule.enabled, true);
      assert.equal(rule.action.id, "companion.press");
    }

    // And the imported cue actually presses the coordinate it was imported with.
    presses = [];
    const fired = await call("room_a_screens_projectors_on");
    assert.equal(fired.status, 200);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/1/0/1/press"]);
  });

  test("re-importing skips what exists and says which, rather than overwriting", async () => {
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number }[] }
    ).pairs.filter((p) => p.page === 1);

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string }[] };
    assert.deepEqual(created, []);
    assert.deepEqual(
      skipped.map((s) => s.name),
      [
        "lobby_tvs_on",
        "lobby_tvs_off",
        "room_a_screens_projectors_on",
        "room_a_screens_projectors_off",
      ],
    );
    assert.equal(automationEngine.cueRules().length, 4, "nothing was duplicated");
  });
});

// ── Home Assistant ────────────────────────────────────────────────────────────

describe("the Home Assistant config", () => {
  test("one rest_command per cue and one switch per pair", async () => {
    // Planning Center's Next item is offered once it is configured (beforeEach
    // says it is); these cases count what an install with nothing else offers.
    setPcoConfigured(false);
    const r = await callRoute(cueRoutes, "/api/cues/home-assistant.yaml", { headers: browser });
    assert.equal(r.status, 200);
    assert.match(r.headers["Content-Type"] ?? "", /yaml/);
    // The download button relies on this exact filename — the docs tell the
    // operator to save it as packages/stage_utility.yaml.
    assert.equal(r.headers["Content-Disposition"], 'attachment; filename="stage_utility.yaml"');
    const yaml = r.body;

    // Four cues from the import above plus `display_refresh`, which the app
    // ships and offers on every install -> five commands; two pairs -> two
    // switches. See builtin-cues.ts.
    assert.equal((yaml.match(/^ {2}su_\w+:$/gm) ?? []).length, 5);
    assert.match(yaml, /^ {2}su_display_refresh:$/m);
    assert.equal((yaml.match(/^ {8}optimistic: true$/gm) ?? []).length, 2);
    assert.match(yaml, /url: "http:\/\/[^"]+\/api\/cues\/room_a_screens_projectors_on"/);
    assert.match(yaml, /authorization: !secret stage_utility_token/);
    // The switch is the THING; Home Assistant supplies the verb.
    // Both fixture pages have a "Projectors" pair, so the switch has to name
    // the page too — otherwise Home Assistant gets two switches called
    // "Projectors" and the operator picks one at random.
    assert.match(yaml, /^ {6}- name: "Room A: Screens Projectors"$/m);
    assert.match(yaml, /^ {6}- name: "Lobby: TVs"$/m);
    // Under the template integration's own key, once. The legacy
    // `switch: - platform: template` spelling this used to serve is refused by
    // current Home Assistant, so every switch in a pasted fragment vanished.
    assert.equal((yaml.match(/^template:$/gm) ?? []).length, 1);
    assert.equal(/^switch:$/m.test(yaml), false, "the legacy switch: block is back");
  });

  test("a Host header that is not a host name is not written into the addresses", async (t) => {
    // Used only while the LAN address is unknown, which it is under test. The
    // header is whatever the client sent; the installer stamp and the History
    // export refuse these shapes, and so does this.
    const warnings = captureConsole(t as TestContext, "warn");
    for (const host of ["evil.example/x", `${"a".repeat(64)}.example.org`, "stage.local:port"]) {
      const r = await callRoute(cueRoutes, "/api/cues/home-assistant.yaml", { headers: { host } });
      assert.equal(r.status, 200);
      const urls = r.body.match(/url: "[^"]*"/g) ?? [];
      assert.ok(urls.length > 0, "no addresses in the YAML");
      for (const u of urls) assert.match(u, /^url: "http:\/\/localhost:8788\/api\/cues\//, `${host} reached ${u}`);
    }
    const refused = warnings.filter((w) => w.startsWith("[cues]") && w.includes("Host"));
    assert.equal(refused.length, 3, warnings.join("\n"));
    // A plain one is used as it came.
    const ok = await callRoute(cueRoutes, "/api/cues/home-assistant.yaml", { headers: { host: "stage.local:8788" } });
    assert.match(ok.body, /url: "http:\/\/stage\.local:8788\/api\/cues\//);
  });

  test("it is an open read, and never contains a token", async () => {
    // Ungated for the same reason the token list is: a same-origin GET sends no
    // Origin. It names cues that GET /api/automation/rules already serves to
    // anyone on the LAN, and refers to the token as `!secret`.
    const r = await callRoute(cueRoutes, "/api/cues/home-assistant.yaml");
    assert.equal(r.status, 200);
    assert.equal(r.body.includes("su_"), true, "the cue names are there");
    assert.equal(/Bearer\s+su_[A-Za-z0-9_-]{20,}/.test(r.body), false, "a real token is in the YAML");
    assert.match(r.body, /authorization: !secret stage_utility_token/);
  });
});

// LAST in the file on purpose. The Home Assistant cases above read whatever the
// pair import left in the rule store, and a block that wipes it has to come
// after them or their four rest_commands become three.
describe("importing single buttons", () => {
  /** The `buttons` half of the import offer, from the real route. */
  async function offered(): Promise<Record<string, unknown>[]> {
    return (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
        buttons: Record<string, unknown>[];
      }
    ).buttons;
  }

  test("the offer is every LABELLED button that is not half of a pair, ticked by nothing", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const buttons = await offered();
    // Page 1: House Lights ON (an ON with no OFF), Take Screens. The unlabelled
    // button at r3c0 is left out — a cue called nothing cannot be called.
    // Page 2: Booth Light ON and Desk Lamp Toggle, the two smart-device toggles.
    // Page 3: Cam 1 and Record Toggle on row 0, then Cam 2 on row 1 — Cam 1 and
    // Cam 2 both run nothing, which is what the reconcile's "an empty
    // fingerprint is never searched for" guard needs — then the two OBS
    // toggles. See the fixture.
    // Page 5: the recorder keys that have no partner. Deck 1 START and STOP are
    // a pair and are offered as one, so neither is here; "Deck 2 START" and
    // "Encoder STOP" share no base and are two singles.
    assert.deepEqual(
      buttons.map((b) => `${b.page as number}:${b.slug as string}`),
      [
        "1:house_lights_on",
        "1:take_screens",
        "2:booth_light_on",
        "2:desk_lamp_toggle",
        "3:cam_1",
        "3:record_toggle",
        "3:cam_2",
        "3:obs_rec_toggle",
        "3:obs_stream_toggle",
        "3:tv_wall_on",
        "5:deck_2_start",
        "5:encoder_stop",
        "5:pgm_rec_toggle",
        "5:pgm_stream_toggle",
        "5:ptz_sd_rec",
        "5:cam_1_rec_start",
        "5:format_decks",
      ],
    );
    assert.equal(
      buttons.some((b) => "suggested" in b),
      false,
      "a single button must not arrive pre-ticked — that is a cue somebody can say by accident",
    );
    // `obs_stream_toggle` is the ONE exception, and it is not about the rule
    // store: its toggle base is `obs_stream`, whose two halves are cues the app
    // ships (builtin-cues.ts), so the offer marks it taken however empty the
    // rules are. That is the answer the operator needs — the built-in drives
    // OBS over the websocket and reports real state, which the Companion press
    // cannot — and the alternative is a name shown as free and refused at the
    // moment Import is pressed.
    assert.deepEqual(
      buttons.filter((b) => b.exists !== false).map((b) => b.slug),
      ["obs_stream_toggle"],
    );
  });

  test("each becomes ONE cue, guarded and on a cooldown, and presses its coordinates", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const buttons = (await offered()).filter((b) => b.slug === "take_screens" || b.slug === "cam_1");

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { buttons },
    });
    assert.equal(r.status, 200);
    const { created, skipped } = r.json as { created: string[]; skipped: unknown[] };
    assert.deepEqual(created, ["take_screens", "cam_1"]);
    assert.deepEqual(skipped, []);

    const rules = automationEngine.cueRules();
    assert.equal(rules.length, 2, "one rule per button, not two");
    for (const rule of rules) {
      assert.deepEqual(rule.conditions, [{ id: "service.is-not-live", params: {} }]);
      assert.equal(rule.cooldownSec, 3);
      assert.equal(rule.action.id, "companion.press");
    }
    const take = rules.find((x) => automationEngine.cueNameOf(x) === "take_screens")!;
    assert.equal(take.trigger.params.says, "Take Screens");
    assert.equal(take.name, "Take Screens");

    presses = [];
    assert.equal((await call("take_screens")).status, 200);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/1/2/3/press"]);
  });

  test("re-importing skips what exists and says which", async () => {
    const buttons = (await offered()).filter((b) => b.slug === "take_screens");
    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { buttons },
    });
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string }[] };
    assert.deepEqual(created, []);
    assert.deepEqual(
      skipped.map((x) => x.name),
      ["take_screens"],
    );
    assert.equal(automationEngine.cueRules().length, 2, "nothing was duplicated");
  });

  test("the offer marks what already exists, so the dialog can disable it", async () => {
    const buttons = await offered();
    assert.deepEqual(
      buttons.filter((b) => b.exists).map((b) => b.slug),
      // `obs_stream_toggle` is taken by the built-in OBS stream pair rather than
      // by a rule — see the case above.
      ["take_screens", "cam_1", "obs_stream_toggle"],
    );
  });

  test("and marks a FORMER name as taken too, because the engine refuses it", async () => {
    // The ordinary case after a relabel: a button renamed "Screens" and then
    // back to "Take Screens" is offered as `take_screens`, which is now the
    // cue's former name. The engine treats names and former names as one
    // namespace, so an offer shown as available would be ticked and then
    // refused by addRule with the operator having been told it was free.
    const take = automationEngine
      .cueRules()
      .find((x) => automationEngine.cueNameOf(x) === "take_screens")!;
    await automationEngine.updateRule(take.id, {
      trigger: {
        ...take.trigger,
        params: { ...take.trigger.params, name: "screens", aliases: "take_screens" },
      },
    });
    try {
      const offer = (await offered()).find((b) => b.slug === "take_screens")!;
      assert.equal(
        offer.exists,
        true,
        "a button whose cue name is somebody's former name was offered as available",
      );
    } finally {
      await automationEngine.updateRule(take.id, {
        trigger: { ...take.trigger, params: { ...take.trigger.params, name: "take_screens", aliases: "" } },
      });
    }
  });

  test("two pages with the same label are named after their page, on both", async () => {
    // The pairs import has always done this; a single button collides in exactly
    // the same way, and without it the second import is refused as a duplicate
    // and one room quietly has no cue.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const real = companionDeps.fetch;
    companionDeps.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/press")) {
        presses.push(url);
        return new Response("ok", { status: 200 });
      }
      // "Take Screens" now exists on page 2 as well, driving something else.
      const doc = companionExportFixture() as {
        pages: Record<string, { controls: Record<string, Record<string, unknown>> }>;
      };
      const source = doc.pages["1"]!.controls["2"]!["3"];
      doc.pages["2"]!.controls["3"] = { "3": source };
      return Response.json(doc);
    };
    companionApi.invalidate();
    try {
      const buttons = (await offered()).filter((b) => slugOf(b).endsWith("take_screens"));
      assert.deepEqual(
        buttons.map((b) => b.slug),
        ["room_a_screens_take_screens", "room_a_lighting_take_screens"],
      );
      const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { buttons },
      });
      assert.deepEqual((r.json as { created: string[] }).created, [
        "room_a_screens_take_screens",
        "room_a_lighting_take_screens",
      ]);
      // And the WORDS are disambiguated too, or Home Assistant gets two scripts
      // with one alias between them.
      assert.deepEqual(
        automationEngine.cueRules().map((x) => String(x.trigger.params.says)),
        ["Room A: Screens Take Screens", "Room A: Lighting Take Screens"],
      );
    } finally {
      companionDeps.fetch = real;
      companionApi.invalidate();
    }
  });

  test("pairs and single buttons import together, in one answer", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
      pairs: { slug: string }[];
      buttons: Record<string, unknown>[];
    };
    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: {
        pairs: offer.pairs.filter((p) => p.slug === "rig"),
        buttons: offer.buttons.filter((b) => b.slug === "cam_1"),
      },
    });
    assert.deepEqual((r.json as { created: string[] }).created, ["rig_on", "rig_off", "cam_1"]);
  });

  test("a body with neither key is refused, and one with only pairs still works", async () => {
    const neither = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: {},
    });
    assert.equal(neither.status, 400);
    const onlyPairs = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs: [] },
    });
    assert.equal(onlyPairs.status, 200);
    assert.deepEqual(onlyPairs.json, { created: [], skipped: [] });
  });
});

// The import answers a cue it will not make with a sentence in `skipped`, and
// holds it to what the rule editor's save holds a rule to (issuesFor), plus the
// name cap deriveCueName gives a typed name.
describe("importing cues the rule editor would not save", () => {
  const good = { page: 1, row: 0, col: 1, label: "Hall Fan", slug: "hall_fan" };
  const post = (body: Record<string, unknown>) =>
    callRoute(cueRoutes, "/api/automation/rules/import-pairs", { method: "POST", headers: browser, body });
  const answer = (r: { json: unknown }) =>
    r.json as { created: string[]; skipped: { name: string; why: string }[] };

  beforeEach(async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
  });

  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["page: null", { page: null }, /no usable command name/],
    ["row: -1.5", { row: -1.5 }, /Row: Must be a whole number/],
    ["col: 1e300", { col: 1e300 }, /Column: Must be between/],
    ["a 61-character name", { label: "x".repeat(61), slug: "" }, /longer than 60 characters/],
    ["a name with a newline", { label: "Hall\nFan" }, /Must be one line/],
  ];

  for (const [what, over, why] of bad) {
    test(`a button with ${what} is skipped with its reason and nothing is created`, async () => {
      const r = answer(await post({ buttons: [{ ...good, ...over }] }));
      assert.deepEqual(r.created, []);
      assert.equal(r.skipped.length, 1);
      assert.match(r.skipped[0].why, why);
      assert.equal(automationEngine.cueRules().length, 0);
    });
  }

  test("a pair with one bad half creates neither half", async () => {
    const r = answer(
      await post({
        pairs: [{ base: "Hall Fan", slug: "hall_fan", on: good, off: { ...good, col: 1e300 } }],
      }),
    );
    assert.deepEqual(r.created, []);
    assert.deepEqual(r.skipped.map((s) => s.name), ["hall_fan_on", "hall_fan_off"]);
    assert.equal(automationEngine.cueRules().length, 0);
  });

  test("a toggle with a bad coordinate creates neither half", async () => {
    const r = answer(await post({ buttons: [{ ...good, row: -1.5, label: "Hall Fan ON", slug: "hall_fan_on", stateVariable: "fan" }] }));
    assert.deepEqual(r.created, []);
    assert.equal(r.skipped.length, 2);
    assert.equal(automationEngine.cueRules().length, 0);
  });

  test("a valid import still lands beside a refused one", async () => {
    const r = answer(await post({ buttons: [good, { ...good, label: "Bad", slug: "bad", row: -1.5 }] }));
    assert.deepEqual(r.created, ["hall_fan"]);
    assert.deepEqual(r.skipped.map((s) => s.name), ["bad"]);
    assert.equal(automationEngine.cueRules().length, 1);
  });
});

// ── A cue whose button moved ──────────────────────────────────────────────────

describe("reconciling a cue's Companion button", () => {
  /** The whole export, mutated by a case, served to the stub. */
  let exportDoc: Record<string, unknown> = companionExportFixture();
  let exportOk = true;

  /** Every rule's press params, keyed by cue name. */
  const paramsOf = (name: string) =>
    automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r) === name)!.action.params;

  type Doc = {
    pages: Record<string, { controls: Record<string, Record<string, unknown>> }>;
  };

  /** Import the page-1 pair, then reconcile against whatever the case set up. */
  async function importPageOne(): Promise<void> {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number }[] }
    ).pairs.filter((p) => p.page === 1);
    await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
  }

  before(() => {
    companionDeps.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/press")) {
        presses.push(url);
        return new Response("ok", { status: 200 });
      }
      // A VARIABLE read, answered from the shared map. Without this clause it
      // fell through to the export below, so every name a candidate probe asked
      // for answered 200 with a 4 MB JSON document as its value — which is
      // every candidate "existing", holding the same value, forever.
      const moduleVariable = /\/api\/variable\/([^/]+)\/([^/]+)\/value$/.exec(url);
      if (moduleVariable) {
        const ref = `${decodeURIComponent(moduleVariable[1]!)}:${decodeURIComponent(moduleVariable[2]!)}`;
        variableReads.push(ref);
        const value = variables[ref];
        return value === undefined
          ? new Response("Not found", { status: 404 })
          : new Response(value, { status: 200 });
      }
      if (!exportOk) throw new Error("EHOSTUNREACH");
      return Response.json(exportDoc);
    };
  });

  test("an import records the fingerprint straight away, without waiting for a pass", async () => {
    await importPageOne();
    const f = readFingerprint(paramsOf("room_a_screens_projectors_on"));
    assert.equal(f.status, "in-place");
    assert.equal(f.pageId, FIXTURE_PAGE_IDS[1]);
    assert.deepEqual(f.actionIds, [fixtureActionId(1, 0, 1, 0)]);
  });

  test("buttons/refresh follows a moved button, and the cue presses the NEW coordinates", async () => {
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    const control = d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["1"];
    d.pages["1"]!.controls["4"] = { "6": control };

    const r = await callRoute(cueRoutes, "/api/companion/buttons/refresh", {
      method: "POST",
      headers: browser,
    });
    assert.equal(r.status, 200);
    const f = readFingerprint(paramsOf("room_a_screens_projectors_on"));
    assert.equal(f.status, "moved");
    assert.deepEqual([f.page, f.row, f.col], [1, 4, 6]);

    presses = [];
    assert.equal((await call("room_a_screens_projectors_on")).status, 200);
    assert.deepEqual(presses, ["http://10.0.0.5:8000/api/location/1/4/6/press"]);
  });

  test("a deleted button answers 409 button-missing and presses NOTHING", async () => {
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    delete d.pages["1"]!.controls["0"]!["1"];
    await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser });
    assert.equal(readFingerprint(paramsOf("room_a_screens_projectors_on")).status, "missing");

    presses = [];
    const r = await call("room_a_screens_projectors_on");
    assert.equal(r.status, 409);
    const body = r.json as { error: string; reason: string };
    assert.equal(body.reason, "button-missing");
    assert.equal(body.error, "Projectors ON is no longer on Companion page 1");
    assert.deepEqual(presses, [], "a cue whose button is gone must not press a coordinate");
  });

  test("and the engine refuses it from any other path too — the Run and Test button", async () => {
    // The 409 lives in the call route's engine path. A rule can also fire from a
    // trigger and from the editor's Test, and a guard on one path is a guard the
    // other two walk around.
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    delete d.pages["1"]!.controls["0"]!["1"];
    await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser });

    presses = [];
    const rule = automationEngine
      .cueRules()
      .find((x) => automationEngine.cueNameOf(x) === "room_a_screens_projectors_on")!;
    const fired = await automationEngine.runNow(rule.id, { caller: "console", confirmed: true });
    assert.equal(fired.status, 200);
    assert.equal((fired.body as { outcome: string }).outcome, "failed");
    assert.match((fired.body as { detail: string }).detail, /no longer on Companion page 1/);
    assert.deepEqual(presses, []);
  });

  /** Rewrite the text layer of the control at these coordinates. */
  function relabel(row: string, col: string, text: string): void {
    const control = (exportDoc as unknown as Doc).pages["1"]!.controls[row]![col] as {
      style: { layers: { type: string; text?: { value: string } }[] };
    };
    const layers = control.style.layers;
    layers[layers.length - 1]!.text = { value: text };
  }

  test("A RELABELLED button renames the cue, and the old name still answers", async () => {
    // The whole path, not the pure pass: the rename has to survive the engine's
    // own name check on save, and the former name has to resolve afterwards.
    // Both were green in isolation while the save threw, on an earlier attempt.
    await importPageOne();
    relabel("0", "1", "Screens ON");
    relabel("0", "2", "Screens OFF");

    const r = await callRoute(cueRoutes, "/api/companion/buttons/refresh", {
      method: "POST",
      headers: browser,
    });
    assert.equal(r.status, 200);

    const names = automationEngine.cueRules().map((x) => automationEngine.cueNameOf(x));
    assert.ok(names.includes("screens_on"), `not renamed; cues are ${names.join(", ")}`);
    assert.ok(names.includes("screens_off"), `the OFF half did not follow; cues are ${names.join(", ")}`);
    const renamed = automationEngine.cueRules().find((x) => automationEngine.cueNameOf(x) === "screens_on")!;
    assert.deepEqual(automationEngine.cueAliasesOf(renamed), ["room_a_screens_projectors_on"]);
    // `says` is NOT touched: a pair's spoken words are "Room A: Screens
    // Projectors on", which the import composed and an operator may have
    // edited — never the button's label, so there is nothing here to follow.
    assert.equal(String(renamed.trigger.params.says), "Room A: Screens Projectors on");

    // The old URL — the one in the pasted Home Assistant config — still fires it.
    presses = [];
    assert.equal((await call("room_a_screens_projectors_on")).status, 200);
    // And the new name fires the other half. A different cue, because an
    // imported cue carries a three-second cooldown.
    assert.equal((await call("screens_off")).status, 200);
    assert.deepEqual(presses, [
      "http://10.0.0.5:8000/api/location/1/0/1/press",
      "http://10.0.0.5:8000/api/location/1/0/2/press",
    ]);
  });

  test("a hand-named cue keeps its name when its button is relabelled", async () => {
    await importPageOne();
    const rule = automationEngine
      .cueRules()
      .find((x) => automationEngine.cueNameOf(x) === "room_a_screens_projectors_on")!;
    await automationEngine.updateRule(rule.id, {
      trigger: { ...rule.trigger, params: { ...rule.trigger.params, name: "big_screens_please" } },
    });
    relabel("0", "1", "Screens ON");

    await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser });
    const names = automationEngine.cueRules().map((x) => automationEngine.cueNameOf(x));
    assert.ok(names.includes("big_screens_please"), `a typed name was overwritten: ${names.join(", ")}`);
    // The label is still refreshed on the action — that is not the name.
    assert.equal(readFingerprint(paramsOf("big_screens_please")).label, "Screens ON");
  });

  test("a button re-picked while the pass runs keeps the operator's pick", async (t) => {
    // The pass decides from the rules it read before dialling Companion. Both
    // buttons are deleted, so both cues are decided missing; while the first
    // status saves, the operator re-picks the other cue's button. Written over,
    // that cue refused every press until the next hourly pass.
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    delete d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["2"];
    const cueNamed = (name: string) =>
      automationEngine.cueRules().find((x) => automationEngine.cueNameOf(x) === name)!;
    const ids = [cueNamed("room_a_screens_projectors_on").id, cueNamed("room_a_screens_projectors_off").id];
    const real = automationEngine.updateRule.bind(automationEngine);
    let repicked = "";
    automationEngine.updateRule = async (id, patch) => {
      if (!repicked) {
        repicked = ids.find((x) => x !== id)!;
        const rule = automationEngine.listRules().find((x) => x.id === repicked)!;
        const pick = fingerprintParams(
          { page: 1, row: 4, col: 6, pageId: FIXTURE_PAGE_IDS[1]!, label: "Moved by hand", actionIds: [fixtureActionId(1, 0, 3, 0)] },
          "in-place",
          new Date().toISOString(),
        );
        await real(repicked, { action: { ...rule.action, params: { ...rule.action.params, ...pick } } });
      }
      return real(id, patch);
    };
    const warns = captureConsole(t, "warn");
    try {
      await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser });
    } finally {
      automationEngine.updateRule = real;
    }
    const after = readFingerprint(automationEngine.listRules().find((x) => x.id === repicked)!.action.params);
    assert.deepEqual([after.status, after.row, after.col], ["in-place", 4, 6], "the pass wrote over a button re-picked while it ran");
    assert.ok(warns.some((w) => /edited while reconciling; left for the next pass/.test(w)), warns.join("\n"));
  });

  /** Refresh with `during` run inside the pass's first save, before that save; returns the warn lines. */
  async function refreshRacing(
    t: TestContext,
    during: (id: string, real: typeof automationEngine.updateRule) => void | Promise<void>,
    answered: (json: unknown) => void = () => {},
  ): Promise<string[]> {
    const real = automationEngine.updateRule.bind(automationEngine);
    let raced = false;
    automationEngine.updateRule = async (id, patch) => {
      if (!raced) {
        raced = true;
        await during(id, real);
      }
      return real(id, patch);
    };
    const warns = captureConsole(t, "warn");
    try {
      answered((await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser })).json);
    } finally {
      automationEngine.updateRule = real;
    }
    assert.ok(raced, "the pass wrote nothing, so nothing raced it");
    return warns;
  }

  const cueNamed = (name: string) => automationEngine.cueRules().find((x) => automationEngine.cueNameOf(x) === name)!;

  for (const [param, what, typed] of [
    ["name", "a name", "typed_by_hand"],
    ["aliases", "aliases", "kept_by_hand"],
  ] as const) {
    test(`${what} typed on one half while the pass renames the pair are kept`, async (t) => {
      await importPageOne();
      relabel("0", "1", "Screens ON");
      relabel("0", "2", "Screens OFF");
      const ids = [cueNamed("room_a_screens_projectors_on").id, cueNamed("room_a_screens_projectors_off").id];
      let other = "";
      const warns = await refreshRacing(t, async (id, real) => {
        other = ids.find((x) => x !== id)!;
        const rule = automationEngine.listRules().find((x) => x.id === other)!;
        await real(other, { trigger: { ...rule.trigger, params: { ...rule.trigger.params, [param]: typed } } });
      });
      const after = automationEngine.listRules().find((x) => x.id === other)!;
      assert.equal(String(after.trigger.params[param]), typed, `the pass wrote over ${what} typed while it ran`);
      assert.ok(warns.some((w) => /edited while reconciling/.test(w)), warns.join("\n"));
    });
  }

  test("a re-pick still saving when the pass writes the same cue keeps the pick", async (t) => {
    // Not awaited: queued ahead of the pass's save, landed only in its turn.
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    delete d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["2"];
    let target = "";
    await refreshRacing(t, (id, real) => {
      target = id;
      const rule = automationEngine.listRules().find((x) => x.id === id)!;
      const pick = fingerprintParams(
        { page: 1, row: 4, col: 6, pageId: FIXTURE_PAGE_IDS[1]!, label: "Moved by hand", actionIds: [fixtureActionId(1, 0, 3, 0)] },
        "in-place",
        new Date().toISOString(),
      );
      void real(id, { action: { ...rule.action, params: { ...rule.action.params, ...pick } } });
    });
    const after = readFingerprint(automationEngine.listRules().find((x) => x.id === target)!.action.params);
    assert.deepEqual([after.status, after.row, after.col], ["in-place", 4, 6], "the pass wrote over a re-pick still saving");
  });

  test("a pass whose export was read before the host changed writes nothing more", async (t) => {
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    delete d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["2"];
    let answer: { reconcile?: { superseded?: boolean } } = {};
    const warns = await refreshRacing(t, () => companionApi.invalidate(), (json) => (answer = json as typeof answer));
    for (const name of ["room_a_screens_projectors_on", "room_a_screens_projectors_off"]) {
      assert.equal(readFingerprint(paramsOf(name)).status, "in-place", `${name} was decided about another Companion and written`);
    }
    assert.ok(warns.some((w) => /read again while reconciling; this pass wrote nothing more/.test(w)), warns.join("\n"));
    assert.equal(answer.reconcile?.superseded, true, "Refresh answered as if the pass had finished");
  });

  test("a status that could not be SAVED comes back in the answer, not as ok:true", async () => {
    // The catch used to log and carry on, and the route answered ok:true — so a
    // read-only rules file read as a successful refresh, with the pills on the
    // rows still showing what the last good pass found. There was nothing on
    // screen to notice.
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    const control = d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["1"];
    d.pages["1"]!.controls["4"] = { "6": control };

    const target = automationEngine
      .cueRules()
      .find((x) => automationEngine.cueNameOf(x) === "room_a_screens_projectors_on")!;
    const real = automationEngine.updateRule.bind(automationEngine);
    // ONE rule's save throws. The rest of the pass must still run — abandoning
    // every other cue over one of them is the other half of this being wrong.
    automationEngine.updateRule = async (id, patch) => {
      if (id === target.id) throw new Error("EROFS: read-only file system");
      return real(id, patch);
    };
    try {
      const r = await callRoute(cueRoutes, "/api/companion/buttons/refresh", {
        method: "POST",
        headers: browser,
      });
      assert.equal(r.status, 200);
      const body = r.json as {
        ok: boolean;
        reconcile: { applied: number; failed: { label: string; detail: string }[] };
      };
      assert.equal(body.ok, false, "a refresh that could not save a status answered ok:true");
      assert.equal(body.reconcile.failed.length, 1);
      assert.equal(body.reconcile.failed[0]!.label, "room_a_screens_projectors_on");
      assert.match(body.reconcile.failed[0]!.detail, /read-only file system/);
    } finally {
      automationEngine.updateRule = real;
    }

    // And the status on disk is still the OLD one, which is why the answer has
    // to say so — the cue now presses a coordinate the button has left.
    assert.deepEqual(
      [readFingerprint(paramsOf("room_a_screens_projectors_on")).row, readFingerprint(paramsOf("room_a_screens_projectors_on")).col],
      [0, 1],
    );
  });

  test("the integration row's Test says how many statuses could not be saved", async () => {
    // Test is where an operator looks to find out whether Companion works, and
    // "connected" over a rules file that could not be written is the answer
    // that costs a Sunday. Driven through integrationManager.test, not through
    // a helper: the message is composed at the call site and a test of the
    // wording alone would not notice the count never reaching it.
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    const control = d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["1"];
    d.pages["1"]!.controls["4"] = { "6": control };

    const target = automationEngine
      .cueRules()
      .find((x) => automationEngine.cueNameOf(x) === "room_a_screens_projectors_on")!;
    const realUpdate = automationEngine.updateRule.bind(automationEngine);
    automationEngine.updateRule = async (id, patch) => {
      if (id === target.id) throw new Error("EROFS: read-only file system");
      return realUpdate(id, patch);
    };
    const restore = withCompanionRow();
    try {
      companionApi.invalidate();
      const r = await integrationManager.test("companion");
      assert.match(r.message ?? "", /1 command status\(es\) could not be saved\./);
    } finally {
      automationEngine.updateRule = realUpdate;
      restore();
    }
  });

  test("and says nothing of the sort when every status saved", async () => {
    await importPageOne();
    const restore = withCompanionRow();
    try {
      companionApi.invalidate();
      const r = await integrationManager.test("companion");
      assert.equal(/could not be saved/.test(r.message ?? ""), false, r.message);
    } finally {
      restore();
    }
  });

  test("an operator's save DURING the pass survives it", async () => {
    // The pass snapshotted listRules() once and later wrote
    // `{ ...rule.action, params }` from that snapshot, so every other field of
    // the action and the trigger went back as it was when the pass started. An
    // hourly housekeeping sweep reverting an edit the operator had just saved is
    // the worst kind of bug: nothing failed, and the change is simply gone.
    await importPageOne();
    relabel("0", "1", "Screens ON");
    relabel("0", "2", "Screens OFF");
    const halves = automationEngine
      .cueRules()
      .filter((x) => automationEngine.cueNameOf(x).startsWith("room_a_screens_projectors_"))
      .map((x) => x.id);
    assert.equal(halves.length, 2, "the fixture for this case is not a pair");

    const realUpdate = automationEngine.updateRule.bind(automationEngine);
    let edited: string | null = null;
    automationEngine.updateRule = async (id, patch) => {
      const result = await realUpdate(id, patch);
      if (edited === null) {
        // Between the pass's first write and its second: the operator saves the
        // OTHER half with a room typed in. Nothing in the pass touches `room`.
        edited = halves.find((x) => x !== id) ?? null;
        if (edited) {
          const live = automationEngine.listRules().find((r) => r.id === edited)!;
          await realUpdate(edited, {
            trigger: { ...live.trigger, params: { ...live.trigger.params, room: "Main Room" } },
          });
        }
      }
      return result;
    };
    try {
      await callRoute(cueRoutes, "/api/companion/buttons/refresh", { method: "POST", headers: browser });
    } finally {
      automationEngine.updateRule = realUpdate;
    }

    assert.ok(edited, "the pass wrote nothing, so nothing was raced");
    const after = automationEngine.listRules().find((r) => r.id === edited)!;
    assert.equal(
      String(after.trigger.params.room),
      "Main Room",
      "the reconcile reverted an edit the operator saved while it was running",
    );
    // And the pass still did its own job on that rule.
    assert.match(automationEngine.cueNameOf(after), /^screens_(on|off)$/);
  });

  test("a pair with no binding is bound from what its ON button drives", async () => {
    // The whole path, through the real engine: imported unbound, the hourly
    // pass reads the export, sees the PJLink `powerState` feedback on the ON
    // button and writes the binding with its values.
    await importPageOne();
    const before = automationEngine
      .cueRules()
      .find((r) => automationEngine.cueNameOf(r) === "room_a_screens_projectors_on")!;
    assert.equal(before.trigger.params.stateVariable, undefined);

    const realLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await runCompanionReconcile();
    } finally {
      console.log = realLog;
    }

    const after = automationEngine
      .cueRules()
      .find((r) => automationEngine.cueNameOf(r) === "room_a_screens_projectors_on")!;
    assert.equal(String(after.trigger.params.stateVariable), "Projectors:powerState");
    assert.equal(String(after.trigger.params.stateOnValue), "On");
    assert.equal(String(after.trigger.params.stateOffValue), "Off");
    // And an operator reading /log on a Sunday can see it happened.
    assert.deepEqual(
      lines.filter((l) => l.includes("state source inferred")),
      [
        "[companion] cue room_a_screens_projectors: " +
          "state source inferred Projectors:powerState",
      ],
    );

    // A second pass writes nothing more — the binding is now explicit.
    const again = await runCompanionReconcile();
    assert.equal(again?.applied, 0, "the pass rewrote a binding it had just made");
  });

  test("a pair the table has no row for records its candidates for a later press", async () => {
    // The page 2 "Projectors" pair drives a lighting console, which has no
    // verified row — so the pass probes its connection and records the names
    // that answered, and the pair waits to be pressed. What it must NOT do is
    // bind anything from a probe: a name existing says nothing about which of
    // its values means on.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    try {
      const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
        pairs: { page: number; base: string; learnable?: boolean }[];
      };
      const pair = offer.pairs.filter((p) => p.page === 2 && p.base === "Projectors");
      assert.deepEqual(
        pair.map((p) => p.learnable),
        [true],
        "the offer says this one will be learned",
      );
      await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { pairs: pair },
      });

      const run = await runCompanionReconcile();
      assert.ok((run?.applied ?? 0) > 0);
      const on = automationEngine
        .cueRules()
        .find((r) => automationEngine.cueNameOf(r).endsWith("_on"))!;
      assert.equal(
        String(on.trigger.params.stateCandidates),
        "Lighting:status,Lighting:mute",
        "the names that answered, in candidate order",
      );
      assert.equal(String(on.trigger.params.stateVariable ?? ""), "", "a probe never binds");
    } finally {
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("two passes at once write the move once and call neither an edit", async (t) => {
    // Refresh pressed while the hourly pass runs: both decide the same move,
    // each stamped with its own time. The second to save finds it done.
    await importPageOne();
    const d = exportDoc as unknown as Doc;
    const control = d.pages["1"]!.controls["0"]!["1"];
    delete d.pages["1"]!.controls["0"]!["1"];
    d.pages["1"]!.controls["4"] = { "6": control };
    companionApi.invalidate();
    const real = automationEngine.updateRule.bind(automationEngine);
    let second: Promise<unknown> | null = null;
    automationEngine.updateRule = async (id, patch) => {
      if (!second) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        second = runCompanionReconcile();
        await second;
      }
      return real(id, patch);
    };
    const warns = captureConsole(t, "warn");
    try {
      await runCompanionReconcile();
    } finally {
      automationEngine.updateRule = real;
    }
    assert.ok(second, "the first pass wrote nothing, so nothing overlapped");
    const f = readFingerprint(paramsOf("room_a_screens_projectors_on"));
    assert.deepEqual([f.status, f.row, f.col], ["moved", 4, 6]);
    assert.deepEqual(warns.filter((w) => /edited while reconciling/.test(w)), [], "a concurrent pass's own write was called an edit");
  });

  test("two passes probing one pair at once write its candidates once and call neither an edit", async (t) => {
    // Each probe stamps its own probedAt; the second to save finds the same
    // candidates already there.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    const real = automationEngine.updateRule.bind(automationEngine);
    let second: Promise<unknown> | null = null;
    try {
      const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number; base: string }[] };
      await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { pairs: offer.pairs.filter((p) => p.page === 2 && p.base === "Projectors") },
      });
      automationEngine.updateRule = async (id, patch) => {
        if (!second) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          second = runCompanionReconcile();
          await second;
        }
        return real(id, patch);
      };
      const warns = captureConsole(t, "warn");
      await runCompanionReconcile();
      assert.ok(second, "the first pass wrote nothing, so nothing overlapped");
      const on = automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r).endsWith("_on"))!;
      assert.equal(String(on.trigger.params.stateCandidates), "Lighting:status,Lighting:mute");
      assert.deepEqual(warns.filter((w) => /edited while reconciling/.test(w)), [], "a concurrent probe's own write was called an edit");
    } finally {
      automationEngine.updateRule = real;
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("a pair bound by hand while the pass probes it gets no candidates beside the binding", async (t) => {
    // Bound on the OFF half, which the probe's write to the ON half never
    // re-reads. Candidates written beside the binding left learning live, so
    // clearing the binding later re-bound it on the next press.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    const real = automationEngine.updateRule.bind(automationEngine);
    try {
      const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number; base: string }[] };
      await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { pairs: offer.pairs.filter((p) => p.page === 2 && p.base === "Projectors") },
      });
      const half = (end: string) => automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r).endsWith(end))!;
      let bound = false;
      automationEngine.updateRule = async (id, patch) => {
        if (!bound) {
          bound = true;
          const off = half("_off");
          await real(off.id, {
            trigger: {
              ...off.trigger,
              params: { ...off.trigger.params, stateVariable: "Lighting:status", stateOnValue: "Running", stateOffValue: "Standby" },
            },
          });
        }
        return real(id, patch);
      };
      const warns = captureConsole(t, "warn");
      await runCompanionReconcile();
      assert.equal(bound, true, "the pass wrote nothing, so nothing raced it");
      assert.equal(String(half("_on").trigger.params.stateCandidates ?? ""), "", "the probe wrote candidates beside a binding");
      assert.ok(warns.some((w) => /edited while reconciling/.test(w)), warns.join("\n"));
    } finally {
      automationEngine.updateRule = real;
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("Learn again pressed while a press is being watched is not undone by the watch", async (t) => {
    // The watch writes eight seconds after the press. Built from the params it
    // saw at the press, it wrote the old candidates back over Learn again.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    const timers: (() => void)[] = [];
    const realSetTimeout = stateProbeDeps.setTimeout;
    const realNow = stateProbeDeps.now;
    let clock = Date.now();
    stateProbeDeps.now = () => clock;
    stateProbeDeps.setTimeout = (fn, ms) => {
      timers.push(() => {
        clock += ms;
        fn();
      });
      return { unref: () => undefined } as unknown as NodeJS.Timeout;
    };
    const turns = async () => {
      for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number; base: string }[] };
      await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { pairs: offer.pairs.filter((p) => p.page === 2 && p.base === "Projectors") },
      });
      await runCompanionReconcile();
      const onRule = () => automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r).endsWith("_on"))!;
      assert.equal(String(onRule().trigger.params.stateCandidates), "Lighting:status,Lighting:mute");

      assert.equal((await call(automationEngine.cueNameOf(onRule()))).status, 200);
      await turns();
      assert.equal(timers.length, 1, "the press was not watched");

      const rule = onRule();
      await automationEngine.updateRule(rule.id, {
        trigger: { ...rule.trigger, params: { ...rule.trigger.params, ...learnAgainParams() } },
      });
      variables["Lighting:status"] = "Running";
      const warns = captureConsole(t, "warn");
      for (let fn = timers.shift(); fn; fn = timers.shift()) {
        fn();
        await turns();
      }
      // The watch's write is a save to disk, which no count of turns waits for.
      const candidates = () => String(onRule().trigger.params.stateCandidates);
      for (let i = 0; i < 100 && candidates() === "" && !warns.some((w) => /changed while learning/.test(w)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(String(onRule().trigger.params.stateCandidates), "", "the watch wrote its candidates back over Learn again");
      assert.ok(warns.some((w) => /changed while learning/.test(w)), warns.join("\n"));
    } finally {
      stateProbeDeps.setTimeout = realSetTimeout;
      stateProbeDeps.now = realNow;
      __resetWatches();
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("Learn again still saving when the watch writes is not undone by it", async (t) => {
    // Queued ahead of the watch's own save but not yet landed when the watch
    // decided: only the decision made in the save's turn sees it.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    const timers: (() => void)[] = [];
    const realSetTimeout = stateProbeDeps.setTimeout;
    const realNow = stateProbeDeps.now;
    let clock = Date.now();
    stateProbeDeps.now = () => clock;
    stateProbeDeps.setTimeout = (fn, ms) => {
      timers.push(() => {
        clock += ms;
        fn();
      });
      return { unref: () => undefined } as unknown as NodeJS.Timeout;
    };
    let restoreUpdate = () => {};
    const turns = async () => {
      for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number; base: string }[] };
      await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { pairs: offer.pairs.filter((p) => p.page === 2 && p.base === "Projectors") },
      });
      await runCompanionReconcile();
      const onRule = () => automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r).endsWith("_on"))!;
      assert.equal(String(onRule().trigger.params.stateCandidates), "Lighting:status,Lighting:mute");

      assert.equal((await call(automationEngine.cueNameOf(onRule()))).status, 200);
      await turns();
      assert.equal(timers.length, 1, "the press was not watched");

      const real = automationEngine.updateRule.bind(automationEngine);
      let watchWrite: Promise<unknown> | null = null;
      automationEngine.updateRule = (id, patch) => {
        if (watchWrite || id !== onRule().id) return real(id, patch);
        const rule = onRule();
        void real(id, { trigger: { ...rule.trigger, params: { ...rule.trigger.params, ...learnAgainParams() } } });
        watchWrite = real(id, patch);
        return watchWrite as ReturnType<typeof real>;
      };
      restoreUpdate = () => (automationEngine.updateRule = real);
      variables["Lighting:status"] = "Running";
      const warns = captureConsole(t, "warn");
      for (let fn = timers.shift(); fn; fn = timers.shift()) {
        fn();
        await turns();
      }
      // The watch's write is a save to disk, which no count of turns waits for.
      for (let i = 0; i < 100 && !watchWrite; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      await watchWrite;
      await turns();
      assert.equal(String(onRule().trigger.params.stateCandidates), "", "the watch wrote its candidates back over Learn again");
      assert.ok(warns.some((w) => /changed while learning/.test(w)), warns.join("\n"));
    } finally {
      restoreUpdate();
      stateProbeDeps.setTimeout = realSetTimeout;
      stateProbeDeps.now = realNow;
      __resetWatches();
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("a binding typed on the OFF half while a press is watched is not shadowed by a learned one", async (t) => {
    // The ON half's params do not change, so only the pair check stops the
    // watch binding the ON half, which is read first.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    exportDoc = companionExportFixture();
    exportOk = true;
    companionApi.invalidate();
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    const timers: (() => void)[] = [];
    const realSetTimeout = stateProbeDeps.setTimeout;
    const realNow = stateProbeDeps.now;
    let clock = Date.now();
    stateProbeDeps.now = () => clock;
    stateProbeDeps.setTimeout = (fn, ms) => {
      timers.push(() => {
        clock += ms;
        fn();
      });
      return { unref: () => undefined } as unknown as NodeJS.Timeout;
    };
    const turns = async () => {
      for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      const offer = (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { page: number; base: string }[] };
      await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
        method: "POST",
        headers: browser,
        body: { pairs: offer.pairs.filter((p) => p.page === 2 && p.base === "Projectors") },
      });
      await runCompanionReconcile();
      const onRule = () => automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r).endsWith("_on"))!;
      assert.equal(String(onRule().trigger.params.stateCandidates), "Lighting:status,Lighting:mute");

      assert.equal((await call(automationEngine.cueNameOf(onRule()))).status, 200);
      await turns();
      assert.equal(timers.length, 1, "the press was not watched");

      const offRule = automationEngine.cueRules().find((r) => automationEngine.cueNameOf(r).endsWith("_off"))!;
      const learning = JSON.stringify([onRule().trigger.params.stateCandidates, onRule().trigger.params.stateLearning]);
      await automationEngine.updateRule(offRule.id, {
        trigger: {
          ...offRule.trigger,
          params: { ...offRule.trigger.params, stateVariable: "Lighting:mute", stateOnValue: "1", stateOffValue: "0" },
        },
      });
      variables["Lighting:status"] = "Running";
      variables["Lighting:mute"] = "1";
      const warns = captureConsole(t, "warn");
      for (let fn = timers.shift(); fn; fn = timers.shift()) {
        fn();
        await turns();
      }
      // The watch's write is a save to disk, which no count of turns waits for.
      const now = () => JSON.stringify([onRule().trigger.params.stateCandidates, onRule().trigger.params.stateLearning]);
      for (let i = 0; i < 100 && now() === learning && !warns.some((w) => /changed while learning/.test(w)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(String(onRule().trigger.params.stateVariable ?? ""), "", "the watch bound the ON half over a binding typed on the OFF half");
      assert.equal(now(), learning, "the watch wrote learning beside a binding");
      assert.ok(warns.some((w) => /changed while learning/.test(w)), warns.join("\n"));
    } finally {
      stateProbeDeps.setTimeout = realSetTimeout;
      stateProbeDeps.now = realNow;
      __resetWatches();
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("an hourly pass that changed nothing logs no summary line", async () => {
    // 24 lines a day saying "4 in place" on the same /log page an operator
    // reads on a Sunday morning, burying the lines that matter. Every actual
    // decision already logs itself; the summary exists to total those.
    await importPageOne();
    // ONE settling pass first. The page 1 pairs are imported unbound here, the
    // way an install from before the state-source inference has them, so the
    // first pass legitimately writes a binding for the Projectors pair. What
    // this test is about is the pass AFTER that, which changes nothing.
    const settling = await runCompanionReconcile();
    assert.equal(settling?.applied, 1, "the settling pass wrote something other than the binding");

    const realLog = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const first = await runCompanionReconcile();
      assert.equal(first?.applied, 0, "the import left something for the pass to write");
      assert.deepEqual(
        lines.filter((l) => l.includes("reconciled")),
        [],
        "an unchanged pass logged a summary",
      );

      // And a pass that DID change something still says so.
      const d = exportDoc as unknown as Doc;
      const control = d.pages["1"]!.controls["0"]!["1"];
      delete d.pages["1"]!.controls["0"]!["1"];
      d.pages["1"]!.controls["4"] = { "6": control };
      companionApi.invalidate();
      lines.length = 0;
      await runCompanionReconcile();
      assert.equal(
        lines.filter((l) => l.includes("reconciled")).length,
        1,
        `a pass that moved a cue logged no summary; got ${lines.join(" | ")}`,
      );
    } finally {
      console.log = realLog;
    }
  });

  test("a clean refresh says so, with nothing failed", async () => {
    await importPageOne();
    const r = await callRoute(cueRoutes, "/api/companion/buttons/refresh", {
      method: "POST",
      headers: browser,
    });
    const body = r.json as { ok: boolean; reconcile: { failed: unknown[] } };
    assert.equal(body.ok, true);
    assert.deepEqual(body.reconcile.failed, []);
  });

  test("an unreachable Companion changes NO status", async () => {
    // A pass that downgraded every cue to `missing` because a switch was
    // rebooting would refuse every cue in the building until somebody noticed.
    await importPageOne();
    const before = JSON.stringify(paramsOf("room_a_screens_projectors_on"));
    exportOk = false;
    companionApi.invalidate();

    assert.equal(await runCompanionReconcile(), null);
    assert.equal(JSON.stringify(paramsOf("room_a_screens_projectors_on")), before);

    exportOk = true;
    companionApi.invalidate();
  });
});

// ── Importing a state binding ─────────────────────────────────────────────────
//
// LAST IN THE FILE deliberately: both cases wipe the rules, and the import and
// Home Assistant describes above share the four cues the first import creates.
describe("importing a pair with a state variable", () => {
  // The reconcile describe above replaces the Companion stub in its own `before`
  // and never restores it, so the variable read has to be put back.
  before(() => installCompanionStub());

  test("a chosen state variable is written on the _on half only", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
        pairs: { slug: string; on: unknown; off: unknown }[];
      }
    ).pairs
      .filter((p) => p.slug === "lobby_tvs")
      .map((p) => ({ ...p, stateVariable: "lobby_tvs" }));

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    assert.deepEqual((r.json as { created: string[] }).created, ["lobby_tvs_on", "lobby_tvs_off"]);

    const byName = new Map(
      automationEngine.cueRules().map((x) => [String(x.trigger.params.name), x]),
    );
    assert.equal(String(byName.get("lobby_tvs_on")?.trigger.params.stateVariable), "lobby_tvs");
    // The `_off` half INHERITS it. A copy on both halves is two settings for one
    // pair, and they would drift the first time one was edited.
    assert.equal(byName.get("lobby_tvs_off")?.trigger.params.stateVariable, undefined);

    // And the pair reads its state through it, end to end.
    variables.lobby_tvs = "on";
    cueStates.invalidate();
    const states = (
      (await callRoute(cueRoutes, "/api/cues/states")).json as {
        states: Record<string, { state: string }>;
      }
    ).states;
    assert.equal(states.lobby_tvs?.state, "on");
  });

  test("an offer carries its inferred source's VALUES onto the _on half", async () => {
    // The whole point of the values travelling: a kasa plug's `power_state`
    // holds `On`, not `on`. Imported without them the pair reads unknown
    // forever, and there is nothing on screen that looks wrong.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const offered = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
        pairs: {
          slug: string;
          page: number;
          base: string;
          stateSource: { variable: string; onValue: string; offValue: string } | null;
        }[];
      }
      // "Projectors" is on two pages in the fixture, so the slug is
      // page-qualified. Only the page 1 pair drives a PJLink projector.
    ).pairs.find((p) => p.page === 1 && p.base === "Projectors")!;
    // The offer itself names it, so the dialog needs no second request.
    assert.equal(offered.stateSource?.variable, "Projectors:powerState");

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: {
        pairs: [
          {
            ...offered,
            stateVariable: offered.stateSource!.variable,
            stateOnValue: offered.stateSource!.onValue,
            stateOffValue: offered.stateSource!.offValue,
          },
        ],
      },
    });
    const slug = offered.slug;
    assert.deepEqual((r.json as { created: string[] }).created, [`${slug}_on`, `${slug}_off`]);

    const byName = new Map(
      automationEngine.cueRules().map((x) => [String(x.trigger.params.name), x]),
    );
    assert.equal(String(byName.get(`${slug}_on`)?.trigger.params.stateVariable), "Projectors:powerState");
    assert.equal(String(byName.get(`${slug}_on`)?.trigger.params.stateOnValue), "On");
    assert.equal(String(byName.get(`${slug}_on`)?.trigger.params.stateOffValue), "Off");
    // The `_off` half inherits all three, as it always did.
    assert.equal(byName.get(`${slug}_off`)?.trigger.params.stateVariable, undefined);

    // And it reads back through the MODULE endpoint, end to end.
    variables["Projectors:powerState"] = "On";
    cueStates.invalidate();
    const states = (
      (await callRoute(cueRoutes, "/api/cues/states")).json as {
        states: Record<string, { state: string; variable: string }>;
      }
    ).states;
    assert.equal(states[slug]?.variable, "Projectors:powerState");
    assert.equal(states[slug]?.state, "on");
    // A binding whose values were left at the on/off defaults would have read
    // "On" as neither.
    delete variables["Projectors:powerState"];
  });

  test("on and off values that are the same are refused before either half exists", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { slug: string }[] }
    ).pairs
      .filter((p) => p.slug === "lobby_tvs")
      .map((p) => ({ ...p, stateVariable: "lobby_tvs", stateOnValue: "1", stateOffValue: "1" }));

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string; why: string }[] };
    assert.deepEqual(created, []);
    assert.match(skipped[0]!.why, /could never be read/);
    assert.equal(automationEngine.cueRules().length, 0, "half a pair was left behind");
  });

  test('an off value of "*" imports, and reads on for the on value and off for anything else', async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { slug: string }[] }
    ).pairs
      .filter((p) => p.slug === "lobby_tvs")
      .map((p) => ({ ...p, stateVariable: "lobby_tvs", stateOnValue: "Record", stateOffValue: "*" }));

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    assert.deepEqual((r.json as { created: string[] }).created, ["lobby_tvs_on", "lobby_tvs_off"]);
    const on = automationEngine
      .cueRules()
      .find((x) => String(x.trigger.params.name) === "lobby_tvs_on");
    assert.equal(String(on?.trigger.params.stateOffValue), "*");

    const stateOf = async (): Promise<string> => {
      cueStates.invalidate();
      const answer = (await callRoute(cueRoutes, "/api/cues/states")).json as {
        states: Record<string, { state: string }>;
      };
      return String(answer.states.lobby_tvs?.state);
    };
    variables.lobby_tvs = "Record";
    assert.equal(await stateOf(), "on");
    // One of the seven other words a transport variable holds. Exact matching
    // would have read every one of them unknown.
    variables.lobby_tvs = "Preview";
    assert.equal(await stateOf(), "off");
    delete variables.lobby_tvs;
    assert.equal(await stateOf(), "unknown");
  });

  test('an ON value of "*" is refused before either half exists', async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { slug: string }[] }
    ).pairs
      .filter((p) => p.slug === "lobby_tvs")
      .map((p) => ({ ...p, stateVariable: "lobby_tvs", stateOnValue: "*", stateOffValue: "Idle" }));

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string; why: string }[] };
    assert.deepEqual(created, []);
    assert.match(skipped[0]!.why, /can only be the off value/);
    assert.equal(automationEngine.cueRules().length, 0, "half a pair was left behind");
  });

  test("a state variable Companion could not have skips the pair, creating NEITHER half", async () => {
    // Checked before either half is created: addRule would refuse the `_on` rule
    // and create the `_off` one, leaving half a pair behind for a typo in a
    // field that is not the cue's name.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const pairs = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { pairs: { slug: string }[] }
    ).pairs
      .filter((p) => p.slug === "lobby_tvs")
      .map((p) => ({ ...p, stateVariable: "../../lobby" }));

    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { pairs },
    });
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string; why: string }[] };
    assert.deepEqual(created, []);
    assert.deepEqual(
      skipped.map((x) => x.name),
      ["lobby_tvs"],
    );
    assert.match(skipped[0]!.why, /not a Companion variable/);
    assert.equal(automationEngine.cueRules().length, 0, "half a pair was left behind");
  });
});

// ── A bound cue is idempotent ─────────────────────────────────────────────────

describe("a bound cue does not press when the device is already there", () => {
  // The reconcile describe above replaces the Companion stub in its own `before`
  // and never restores it, so the variable read has to be put back.
  before(() => installCompanionStub());

  /**
   * A pair on the real engine, bound to `projectors_state` unless `bind` is off.
   *
   * BOTH halves press the same coordinates on purpose: this is the toggle
   * button the whole feature exists for — one Companion button, no OFF partner,
   * and only the variable to tell the two directions apart.
   */
  async function withPair(bind = true): Promise<void> {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
    await automationLog.clear();
    for (const [name, extra] of [
      ["projectors_on", bind ? { stateVariable: "projectors_state" } : {}],
      ["projectors_off", {}],
    ] as const) {
      await automationEngine.addRule({
        name,
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params: { name, ...extra } },
        conditions: [],
        action: { id: "companion.press", params: { page: 1, row: 0, col: 1 } },
        cooldownSec: 0,
        oncePerService: false,
      });
    }
  }

  /** The pair's row out of a `GET /api/cues/states` answer. */
  function rowOf(r: { json: unknown }): Record<string, unknown> {
    const { states } = r.json as { states: Record<string, Record<string, unknown>> };
    return states.projectors!;
  }

  /** Put a real cooldown on both halves, as the import does. */
  async function setCooldown(seconds: number): Promise<void> {
    for (const rule of automationEngine.listRules()) {
      await automationEngine.updateRule(rule.id, { cooldownSec: seconds });
    }
  }

  test("_on while the variable says on answers already on and presses nothing", async () => {
    await withPair();
    variables.projectors_state = "on";
    const r = await call("projectors_on");
    assert.equal(r.status, 200);
    const body = r.json as Record<string, unknown>;
    assert.equal(String(body.detail), "already on");
    assert.equal(String(body.state), "on");
    assert.equal(body.skipped, true);
    assert.equal(presses.length, 0, "a cue pressed a toggle button that was already on");
  });

  test("the skip is in the activity log as its own outcome, with the caller", async () => {
    // Not "suppressed": nothing refused this call. An operator reading the log
    // has to be able to tell "Home Assistant asked again and we did nothing"
    // from "a condition stopped it".
    await withPair();
    variables.projectors_state = "on";
    await call("projectors_on");
    const entry = automationLog.list()[0]!;
    assert.equal(entry.outcome, "skipped");
    assert.equal(entry.caller, "Home Assistant");
    assert.match(entry.detail, /already on, not pressed/);
  });

  test("three calls in a row while it is on are three skips and no presses", async () => {
    // The failure this exists for: a toggle button pressed once per repeat left
    // the light in the wrong state, and the log showed the same `_on` cue
    // dispatched seconds apart. The cooldown is zero here so the SKIP is what
    // is being proved, not the cooldown backstop behind it.
    await withPair();
    variables.projectors_state = "on";
    const answers: string[] = [];
    for (let i = 0; i < 3; i++) {
      const body = (await call("projectors_on")).json as Record<string, unknown>;
      answers.push(String(body.detail));
    }
    assert.deepEqual(answers, ["already on", "already on", "already on"]);
    assert.equal(presses.length, 0);
  });

  test("_on while the variable says off presses, and says what it read", async () => {
    await withPair();
    variables.projectors_state = "off";
    const body = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(String(body.state), "off");
    assert.equal(body.skipped, undefined);
    assert.equal(presses.length, 1);
  });

  test("_off while the variable says on presses; while it says off it does not", async () => {
    await withPair();
    variables.projectors_state = "on";
    assert.equal(presses.length, 0);
    const pressed = (await call("projectors_off")).json as Record<string, unknown>;
    assert.equal(pressed.skipped, undefined);
    assert.equal(presses.length, 1);

    variables.projectors_state = "off";
    cueStates.invalidate();
    const skipped = (await call("projectors_off")).json as Record<string, unknown>;
    assert.equal(skipped.skipped, true);
    // "(just pressed)" because the first press is still inside its settle
    // window: the skip is against the COMMAND, and the variable — which agrees
    // here — was not read for it.
    assert.equal(String(skipped.detail), "already off (just pressed)");
    assert.equal(presses.length, 1, "off was pressed again with the device already off");
  });

  test("a repeat inside the COOLDOWN is answered already on, not 409", async () => {
    // The case the whole feature exists for, at the cooldown every imported cue
    // actually carries: Home Assistant repeats `turn_on` about two seconds
    // apart. Below the cooldown check this answered 409 `cooldown` — an error
    // in Home Assistant's log for a call that was correct and needed nothing
    // done — and the skip never ran.
    await withPair();
    await setCooldown(3);
    variables.projectors_state = "off";
    assert.equal((await call("projectors_on")).status, 200);
    assert.equal(presses.length, 1);

    // The device reports itself on, and the repeat lands well inside 3 s.
    variables.projectors_state = "on";
    cueStates.invalidate();
    const repeat = await call("projectors_on");
    assert.equal(repeat.status, 200);
    const body = repeat.json as Record<string, unknown>;
    assert.equal(String(body.detail), "already on (just pressed)");
    assert.equal(body.skipped, true);
    assert.equal(presses.length, 1);
  });

  test("the cooldown is still the backstop once the settle window has lapsed", async () => {
    // Inside the window a same-state repeat is a skip, so the cooldown is what
    // stops the one that arrives after it — here on a cue whose cooldown is
    // longer than the window, with the device still reporting the old value.
    //
    // Through callByName rather than the route: `now` is the only way to be
    // twelve seconds later without waiting, and the window, the cooldown and
    // this argument are all the same clock.
    await withPair();
    await setCooldown(30);
    variables.projectors_state = "off";
    assert.equal((await call("projectors_on")).status, 200);
    assert.equal(presses.length, 1);

    cueStates.invalidate();
    const repeat = await automationEngine.callByName("projectors_on", {
      caller: "Home Assistant",
      now: Date.now() + SETTLE_MS + 4000,
    });
    assert.equal(repeat.status, 409);
    assert.equal(String((repeat.body as Record<string, unknown>).reason), "cooldown");
    assert.equal(presses.length, 1, "the cooldown let a second press through");
  });

  test("a state that cannot be read PRESSES, and says unknown", async () => {
    // A read must never be able to stop a press: the variable is missing here,
    // which is exactly what an operator sees before they have set it up.
    await withPair();
    const body = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(String(body.state), "unknown");
    assert.equal(body.skipped, undefined);
    assert.equal(presses.length, 1);
  });

  test("an UNBOUND pair presses without reading anything at all", async () => {
    // Not merely "it presses" — that would pass with a read that answered
    // unknown. An unbound pair has nothing to read, and a Companion round trip
    // on every call to find that out is a cost with no answer at the end of it.
    await withPair(false);
    const body = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(body.state, undefined);
    assert.equal(presses.length, 1);
    assert.deepEqual(variableReads, [], "an unbound cue read a Companion variable");
  });

  test("a press through a bound cue drops the cached state", async () => {
    // The states cache is five seconds and what it holds after a press is from
    // before it. Left in place, `GET /api/cues/states` — and with it the Home
    // Assistant sensor and the rules page — reports the pre-press value for up
    // to five seconds after the device has moved.
    await withPair();
    variables.projectors_state = "off";
    const before = await callRoute(cueRoutes, "/api/cues/states");
    assert.equal(rowOf(before).state, "off");
    variableReads = [];

    await call("projectors_on");
    assert.equal(presses.length, 1);
    variables.projectors_state = "on";
    const after = await callRoute(cueRoutes, "/api/cues/states");
    assert.deepEqual(variableReads, ["projectors_state"], "the states route served the cache");
    assert.equal(rowOf(after).state, "on");
    // And it says the press is still settling, with what was asked for.
    assert.equal(rowOf(after).settling, true);
    assert.equal(rowOf(after).commanded, "on");
  });

  test("a SIMULATED call keeps the cached state — nothing reached the device", async () => {
    // The cache is dropped after a press because the state it holds is from
    // before it. A simulated call pressed nothing, so the cached state is still
    // true, and dropping it buys every bound pair another round of Companion
    // reads for nothing.
    await withPair();
    variables.projectors_state = "off";
    await automationEngine.setSettings({ simulate: true });
    try {
      await call("projectors_on");
      assert.deepEqual(variableReads, ["projectors_state"]);
      await call("projectors_on");
      assert.deepEqual(variableReads, ["projectors_state"], "a simulated call dropped the cache");
      assert.equal(presses.length, 0);
    } finally {
      await automationEngine.setSettings({ simulate: false });
    }
  });

  test("THE ENGINE never reads state for a rule fired from another trigger", async () => {
    // The check belongs to the CALL route, where the caller may repeat itself.
    // A rule the engine fires from a trigger of its own has already decided the
    // press is what it wants, and putting a Companion round trip in front of
    // every triggered press is a Companion outage stopping automation that
    // never needed it. Move the check into runAction and this goes red.
    await withPair();
    variables.projectors_state = "on";
    await automationEngine.addRule({
      name: "Presses the same button on a trigger",
      enabled: true,
      trigger: { id: "pco.service-started", params: {} },
      conditions: [],
      action: { id: "companion.press", params: { page: 1, row: 0, col: 1 } },
      cooldownSec: 0,
      oncePerService: false,
    });
    const at = Date.parse("2026-07-26T10:00:00Z");
    const live = (mode: string) => ({ mode, currentItemId: mode === "item" ? "i1" : null, currentItemTitle: null, serviceTimeId: "st1" });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), at);
    await automationEngine.__handleBroadcast("pco:live", live("item"), at + 1000);
    assert.equal(presses.length, 1, "the triggered rule did not press");
    assert.deepEqual(variableReads, [], "a triggered press consulted the state variable");
    setQuiet();
  });

  /**
   * Hold every Companion request whose URL matches `held` until `release()`,
   * and say when the first one arrives. The stub underneath still answers it.
   */
  function holdCompanion(
    held: RegExp,
    opts: { fail?: boolean } = {},
  ): { arrived: Promise<void>; release: () => void; restore: () => void } {
    const real = companionDeps.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrive: () => void = () => {};
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    companionDeps.fetch = async (input, init) => {
      if (held.test(String(input))) {
        arrive();
        await gate;
        if (opts.fail) return new Response("Companion is restarting", { status: 503 });
      }
      return real(input, init);
    };
    return { arrived, release, restore: () => (companionDeps.fetch = real) };
  }

  test("disarmed while the state is being read: refused, nothing pressed", async () => {
    // The read can take Companion's whole three-second timeout, and every guard
    // used to run before it and none after, so the panic switch did not stop a
    // call already waiting on the read.
    await withPair();
    variables.projectors_state = "off";
    const read = holdCompanion(/custom-variable/);
    try {
      const pending = call("projectors_on");
      await read.arrived;
      await automationEngine.setSettings({ disarmed: true });
      read.release();
      const r = await pending;
      assert.equal(r.status, 409);
      assert.equal(String((r.json as Record<string, unknown>).reason), "disarmed");
      assert.equal(presses.length, 0, "a call pressed after automation was disarmed");
    } finally {
      read.restore();
      await automationEngine.setSettings({ disarmed: false });
    }
  });

  test("switched off while the state is being read: refused, nothing pressed", async () => {
    await withPair();
    variables.projectors_state = "off";
    const on = automationEngine.listRules().find((r) => r.name === "projectors_on")!;
    const read = holdCompanion(/custom-variable/);
    try {
      const pending = call("projectors_on");
      await read.arrived;
      await automationEngine.updateRule(on.id, { enabled: false });
      read.release();
      const r = await pending;
      assert.equal(r.status, 409);
      assert.equal(String((r.json as Record<string, unknown>).reason), "disabled");
      assert.equal(presses.length, 0, "a call pressed a rule switched off during its read");
    } finally {
      read.restore();
    }
  });

  test("deleted while the state is being read: 404, as a call after the delete, nothing pressed", async () => {
    await withPair();
    variables.projectors_state = "off";
    const on = automationEngine.listRules().find((r) => r.name === "projectors_on")!;
    const read = holdCompanion(/custom-variable/);
    try {
      const pending = call("projectors_on");
      await read.arrived;
      await automationEngine.removeRule(on.id);
      read.release();
      const r = await pending;
      assert.equal(r.status, 404);
      assert.equal(String((r.json as Record<string, unknown>).reason), "unknown");
      assert.equal(presses.length, 0, "a call pressed a command deleted during its read");
    } finally {
      read.restore();
    }
  });

  test("a repeat while the first press is still in flight presses once, at cooldown 0", async () => {
    // The press is recorded as commanded only once it returns, so a repeat that
    // arrived while it was in flight read the pre-press "off" and pressed the
    // toggle a second time, leaving the light off.
    await withPair();
    variables.projectors_state = "off";
    const press = holdCompanion(/\/press/);
    try {
      const first = call("projectors_on");
      await press.arrived;
      const pending = call("projectors_on");
      // Until the repeat has decided: it joins the held press, or presses too.
      await new Promise((r) => setTimeout(r, 50));
      press.release();
      assert.equal((await first).status, 200);
      const repeat = await pending;
      assert.equal(presses.length, 1, "a toggle was pressed twice for one state");
      const body = repeat.json as Record<string, unknown>;
      assert.equal(String(body.detail), "already on (just pressed)");
      assert.equal(body.skipped, true);
    } finally {
      press.release();
      press.restore();
    }
  });

  test("a repeat that joins a press which then fails says it failed, not already on", async () => {
    await withPair();
    variables.projectors_state = "off";
    const press = holdCompanion(/\/press/, { fail: true });
    try {
      const first = call("projectors_on");
      await press.arrived;
      const pending = call("projectors_on");
      await new Promise((r) => setTimeout(r, 50));
      press.release();
      await first;
      const body = (await pending).json as Record<string, unknown>;
      assert.equal(body.ok, false, `the repeat answered ${JSON.stringify(body)}`);
      assert.equal(body.skipped, undefined);
      // Every call is in the Activity log, a joined one included.
      const joined = automationLog.list().filter((e) => /joined a press that failed/.test(e.detail));
      assert.deepEqual(
        joined.map((e) => [e.outcome, e.caller]),
        [["failed", "Home Assistant"]],
        "the joined call left no Activity log entry",
      );
    } finally {
      press.release();
      press.restore();
    }
  });

  test("a repeat after the press returns, while its once-per-service record is still saving, presses nothing", async (t) => {
    // The press stopped counting as in flight before that write landed, and only
    // counted as just pressed after it, so a repeat in between pressed again.
    await withPair();
    const on = automationEngine.listRules().find((r) => r.name === "projectors_on")!;
    await automationEngine.updateRule(on.id, { oncePerService: true });
    setPco({ mode: "preservice", serviceTimeId: "st-once", serviceTimeStartsAt: "2099-01-01T00:00:00.000Z", targetAt: null });
    variables.projectors_state = "off";
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = onceStore.update.bind(onceStore);
    const write = t.mock.method(onceStore, "update", async (...args: Parameters<typeof real>) => {
      await gate;
      return real(...args);
    });
    const first = call("projectors_on");
    while (presses.length === 0) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(write.mock.callCount(), 1, "the rule's once-per-service write never started");
    // A second, separate on-call can only be a repeat of the same state; the
    // rule's own once-per-service would refuse it, so ask the half with none.
    await automationEngine.updateRule(on.id, { oncePerService: false });
    const repeat = (await call("projectors_on")).json as Record<string, unknown>;
    release();
    await first;
    assert.equal(presses.length, 1, "a repeat pressed the toggle again while the first call was finishing");
    assert.equal(String(repeat.detail), "already on (just pressed)");
  });

  test("the OPPOSITE half while a press is in flight still presses", async () => {
    await withPair();
    variables.projectors_state = "off";
    const press = holdCompanion(/\/press/);
    try {
      const first = call("projectors_on");
      await press.arrived;
      const off = call("projectors_off");
      // Until off has decided: its press joins the held one, or it answers.
      await new Promise((r) => setTimeout(r, 50));
      press.release();
      await first;
      const body = (await off).json as Record<string, unknown>;
      assert.equal(body.skipped, undefined, "off was skipped while on was still being pressed");
      assert.equal(presses.length, 2);
    } finally {
      press.restore();
    }
  });

  test("Run while a call's press of the same state is in flight joins it, and presses once", async () => {
    // Run bypassed the pair entirely: it pressed the toggle a second time under
    // a call's press still in flight, and the light went back off.
    await withPair();
    variables.projectors_state = "off";
    const on = automationEngine.listRules().find((r) => r.name === "projectors_on")!;
    const press = holdCompanion(/\/press/);
    try {
      const first = call("projectors_on");
      await press.arrived;
      const manual = automationEngine.runNow(on.id, { caller: "console" });
      // Until Run has decided: it joins the held press, or presses too.
      await new Promise((r) => setTimeout(r, 50));
      press.release();
      await first;
      const ran = await manual;
      assert.equal(presses.length, 1, `Run pressed a second time under a call's press in flight: ${JSON.stringify(ran)}`);
      assert.deepEqual(ran, { status: 200, body: { outcome: "fired", detail: "already on (just pressed)" } });
    } finally {
      press.release();
      press.restore();
    }
  });

  test("a call right after Run, with the reading still off, presses nothing", async () => {
    // Run's press was never noted as the pair's command, so the call compared
    // against the stale "off" and pressed the toggle again.
    await withPair();
    variables.projectors_state = "off";
    const on = automationEngine.listRules().find((r) => r.name === "projectors_on")!;
    await automationEngine.runNow(on.id, { caller: "console" });
    const body = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(presses.length, 1, `a call inside the settle window after Run pressed again: ${JSON.stringify(body)}`);
    assert.equal(String(body.detail), "already on (just pressed)");
  });

  test("a repeat whose read overlapped a press that then failed says it failed, not already on", async () => {
    // The repeat's read is in flight when the first call's press starts. After
    // the read it must join that press, not answer "just pressed" off the
    // press being in flight and miss that it failed.
    await withPair();
    variables.projectors_state = "off";
    const read = holdCompanion(/custom-variable/);
    const press = holdCompanion(/\/press/, { fail: true });
    try {
      const first = call("projectors_on");
      const second = call("projectors_on");
      await read.arrived;
      await new Promise((r) => setTimeout(r, 30));
      read.release();
      await press.arrived;
      await new Promise((r) => setTimeout(r, 30));
      press.release();
      await first;
      const body = (await second).json as Record<string, unknown>;
      assert.equal(body.ok, false, `the repeat answered ${JSON.stringify(body)} for a press that failed`);
      assert.equal(presses.length, 0, "the repeat pressed after the press it overlapped failed");
    } finally {
      read.release();
      press.release();
      press.restore();
      read.restore();
    }
  });

  // ── The settle window ───────────────────────────────────────────────────────
  //
  // Companion polls the device on its own interval, so for a second or two
  // after a press the variable STILL READS THE OLD VALUE. Flipping a switch in
  // Apple Home twice quickly hit exactly that: the `_off` read the pre-press
  // `off`, was told the device was already off, pressed nothing, and the light
  // stayed on with Home showing it off.
  //
  // The Companion stub here never moves the variable at all, which is that lag
  // taken to its limit and the only thing these cases need.

  /** Every console line one call wrote. */
  async function withLines(fn: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const real = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await fn();
    } finally {
      console.log = real;
    }
    return lines;
  }

  test("a repeat of what was just commanded skips without reading the variable", async () => {
    await withPair();
    variables.projectors_state = "off";
    await call("projectors_on");
    assert.equal(presses.length, 1);

    variableReads = [];
    const body = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(String(body.detail), "already on (just pressed)");
    assert.equal(body.skipped, true);
    assert.equal(presses.length, 1);
    // Nothing the variable could say would change this answer, and an
    // unreachable Companion would make an idempotent repeat wait three seconds
    // to be told nothing.
    assert.deepEqual(variableReads, [], "a decision the command had already made read Companion");
  });

  test("the OPPOSITE state presses against a reading from before the press", async () => {
    // THE DEFECT. Both calls must press: the second one is being told `off` by
    // a variable that has not caught up with the first press yet.
    await withPair();
    variables.projectors_state = "off";
    await call("projectors_on");
    assert.equal(presses.length, 1);

    let body: Record<string, unknown> = {};
    const lines = await withLines(async () => {
      body = (await call("projectors_off")).json as Record<string, unknown>;
    });
    assert.equal(presses.length, 2, "off was skipped against a reading from before the on press");
    assert.equal(body.skipped, undefined);
    // The stale reading is still reported as what was read. The answer does not
    // pretend the variable said something else.
    assert.equal(String(body.state), "off");
    assert.ok(
      lines.includes(
        "[cues] projectors_off by Home Assistant: pressed against a stale reading (off) " +
          "inside the settle window",
      ),
      `no stale-reading line: ${JSON.stringify(lines)}`,
    );
  });

  test("once the window has lapsed the variable rules again", async () => {
    await withPair();
    variables.projectors_state = "off";
    await call("projectors_on");
    assert.equal(presses.length, 1);

    // The device caught up, and the window is over. Through callByName because
    // `now` is the only way to be eight seconds later without waiting, and the
    // window and this argument are the same clock.
    variables.projectors_state = "on";
    cueStates.invalidate();
    const late = await automationEngine.callByName("projectors_on", {
      caller: "Home Assistant",
      now: Date.now() + SETTLE_MS,
    });
    const body = late.body as Record<string, unknown>;
    assert.equal(String(body.detail), "already on", "the command still outranked the variable");
    assert.equal(body.skipped, true);
    assert.equal(String(body.state), "on");
    assert.equal(presses.length, 1);
  });

  test("a SIMULATED press opens no window", async () => {
    // Nothing reached a device, so the variable is still the truth and a window
    // would have the app overriding it with a command nothing carried out.
    await withPair();
    variables.projectors_state = "off";
    await automationEngine.setSettings({ simulate: true });
    try {
      await call("projectors_on");
      assert.equal(presses.length, 0);
      const body = (await call("projectors_off")).json as Record<string, unknown>;
      assert.equal(String(body.detail), "already off", "a simulated press opened a settle window");
      assert.equal(body.skipped, true);
    } finally {
      await automationEngine.setSettings({ simulate: false });
    }
  });

  test("a press Companion refused opens no window", async () => {
    // Companion answers an invalid coordinate 204 and presses nothing.
    await withPair();
    variables.projectors_state = "off";
    const real = companionDeps.fetch;
    companionDeps.fetch = async (input, init) => {
      if (String(input).includes("/press")) return new Response(null, { status: 204 });
      return real!(input, init);
    };
    try {
      const failed = (await call("projectors_on")).json as Record<string, unknown>;
      assert.equal(failed.ok, false);
    } finally {
      companionDeps.fetch = real;
    }
    const body = (await call("projectors_off")).json as Record<string, unknown>;
    assert.equal(String(body.detail), "already off", "a refused press opened a settle window");
    assert.equal(body.skipped, true);
    assert.equal(presses.length, 0);
  });

  test("a SKIPPED call opens no window", async () => {
    // Nothing was pressed, so there is nothing for the variable to lag behind.
    await withPair();
    variables.projectors_state = "on";
    const first = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(String(first.detail), "already on");
    const second = (await call("projectors_on")).json as Record<string, unknown>;
    assert.equal(String(second.detail), "already on", "a skip opened a settle window");
    assert.equal(presses.length, 0);
  });

  test("the manifest says the pair is settling, with what was commanded", async () => {
    // Through the real route, the real engine and the real cue-states: an
    // integration reading the manifest inside the window has to be able to show
    // the command rather than a reading it has been told is stale.
    await withPair();
    variables.projectors_state = "off";
    await call("projectors_on");
    assert.equal(presses.length, 1);

    const r = await callRoute(cueRoutes, "/api/cues/manifest");
    const [pair] = (r.json as { switches: Record<string, unknown>[] }).switches;
    assert.equal(pair!.id, "projectors");
    assert.equal(pair!.settling, true);
    assert.equal(pair!.commanded, "on");
    assert.equal(pair!.state, "off", "the manifest hid the reading rather than marking it stale");
  });

  test("a press on a LEARNING pair reads its candidates, and only those", async () => {
    // The other half of the rule above: an unbound pair whose `_on` half
    // carries probed candidates has its press WATCHED, because the two values
    // of a variable can only be read off a device that has just been told to
    // move. The engine is what dispatches that watch, and this drives the real
    // call route to prove it does.
    await withPair(false);
    const on = automationEngine
      .cueRules()
      .find((r) => automationEngine.cueNameOf(r) === "projectors_on")!;
    await automationEngine.updateRule(on.id, {
      trigger: {
        ...on.trigger,
        params: { ...on.trigger.params, stateCandidates: "Lighting:status,Lighting:mute" },
      },
    });
    variables["Lighting:status"] = "Standby";
    variables["Lighting:mute"] = "0";
    // The settle poll is disarmed for this test: what is being asserted is the
    // one read the engine's dispatch causes, and a live one-second timer would
    // go on reading into the tests below it.
    const realTimeout = stateProbeDeps.setTimeout;
    stateProbeDeps.setTimeout = () => ({}) as unknown as NodeJS.Timeout;
    try {
      variableReads.length = 0;
      await call("projectors_on");
      assert.equal(presses.length, 1, "a learning pair must still press");
      // Settling promises inside the watch are not awaited by the route.
      for (let i = 0; i < 32; i++) await Promise.resolve();
      assert.deepEqual(variableReads, ["Lighting:status", "Lighting:mute"]);
    } finally {
      stateProbeDeps.setTimeout = realTimeout;
      __resetWatches();
      delete variables["Lighting:status"];
      delete variables["Lighting:mute"];
    }
  });

  test("a SIMULATED press on a learning pair watches nothing", async () => {
    // Nothing reached a device, so there is nothing to observe — and an
    // observation of a press that never happened is a variable ruled out, or
    // worse ruled IN, on evidence that does not exist. Simulate is on by
    // default on a fresh install, which is exactly when a pair is learning.
    await withPair(false);
    const on = automationEngine
      .cueRules()
      .find((r) => automationEngine.cueNameOf(r) === "projectors_on")!;
    await automationEngine.updateRule(on.id, {
      trigger: { ...on.trigger, params: { ...on.trigger.params, stateCandidates: "Lighting:status" } },
    });
    variables["Lighting:status"] = "Standby";
    const realTimeout = stateProbeDeps.setTimeout;
    stateProbeDeps.setTimeout = () => ({}) as unknown as NodeJS.Timeout;
    await automationEngine.setSettings({ simulate: true });
    try {
      variableReads.length = 0;
      await call("projectors_on");
      for (let i = 0; i < 32; i++) await Promise.resolve();
      assert.deepEqual(variableReads, []);
    } finally {
      await automationEngine.setSettings({ simulate: false });
      stateProbeDeps.setTimeout = realTimeout;
      __resetWatches();
      delete variables["Lighting:status"];
    }
  });

  test("an unbound pair is not settled, whatever it presses", async () => {
    // No binding is no command: there is nothing to read, nothing to lag, and
    // both halves must go on pressing every time they are called.
    await withPair(false);
    await call("projectors_on");
    await call("projectors_on");
    await call("projectors_off");
    assert.equal(presses.length, 3, "an unbound pair skipped a press");
    assert.deepEqual(variableReads, [], "an unbound pair read a Companion variable");
  });
});

// ── A toggle button imported as a pair ────────────────────────────────────────

describe("importing a single button as a TOGGLE pair", () => {
  // The reconcile describe above replaces the Companion stub in its own `before`
  // and never restores it.
  before(() => installCompanionStub());

  /** The `buttons` half of the import offer, from the real route. */
  async function offered(slug: string): Promise<Record<string, unknown>> {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const buttons = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { buttons: Record<string, unknown>[] }
    ).buttons;
    return buttons.find((b) => b.slug === slug)!;
  }

  const importing = (buttons: unknown[]) =>
    callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { buttons },
    });

  test("a state variable turns one button into two cues that press the SAME key", async () => {
    // The failure this exists for: "House Lights ON" is really a toggle with no
    // OFF partner. Imported as one cue it became a Home Assistant script, which
    // HomeKit shows as a momentary switch that snaps back, and every tap pressed
    // the toggle again.
    const button = await offered("house_lights_on");
    const r = await importing([{ ...button, stateVariable: "house_lights_state" }]);
    assert.deepEqual((r.json as { created: string[] }).created, ["house_lights_on", "house_lights_off"]);

    const rules = automationEngine.cueRules();
    assert.equal(rules.length, 2);
    const byName = new Map(rules.map((x) => [String(x.trigger.params.name), x]));
    for (const name of ["house_lights_on", "house_lights_off"]) {
      const rule = byName.get(name)!;
      assert.equal(rule.action.id, "companion.press");
      assert.equal(`${rule.action.params.page}:${rule.action.params.row}:${rule.action.params.col}`, "1:2:1");
      assert.deepEqual(rule.conditions, [{ id: "service.is-not-live", params: {} }]);
      assert.equal(rule.cooldownSec, 3);
    }
    // The binding is on the `_on` half only; the `_off` half inherits it.
    assert.equal(String(byName.get("house_lights_on")!.trigger.params.stateVariable), "house_lights_state");
    assert.equal(byName.get("house_lights_off")!.trigger.params.stateVariable, undefined);
    // The direction word comes off the LABEL: "House Lights ON" off is spoken
    // "House Lights off", never "House Lights ON off".
    assert.equal(String(byName.get("house_lights_on")!.trigger.params.says), "House Lights on");
    assert.equal(String(byName.get("house_lights_off")!.trigger.params.says), "House Lights off");
    assert.equal(byName.get("house_lights_off")!.name, "House Lights OFF");

    // And both halves really press that one key, through the real route.
    presses = [];
    variables.house_lights_state = "off";
    assert.equal((await call("house_lights_on")).status, 200);
    variables.house_lights_state = "on";
    cueStates.invalidate();
    assert.equal((await call("house_lights_off")).status, 200);
    assert.deepEqual(presses, [
      "http://10.0.0.5:8000/api/location/1/2/1/press",
      "http://10.0.0.5:8000/api/location/1/2/1/press",
    ]);
  });

  test("a trailing Toggle is stripped too, not just ON and OFF", async () => {
    const button = await offered("record_toggle");
    const r = await importing([{ ...button, stateVariable: "house_lights_state" }]);
    assert.deepEqual((r.json as { created: string[] }).created, ["record_on", "record_off"]);
    const says = automationEngine.cueRules().map((x) => String(x.trigger.params.says));
    assert.deepEqual(says, ["Record on", "Record off"]);
  });

  test("WITHOUT a variable the same button is one cue, exactly as before", async () => {
    const button = await offered("house_lights_on");
    const r = await importing([button]);
    assert.deepEqual((r.json as { created: string[] }).created, ["house_lights_on"]);
    const rules = automationEngine.cueRules();
    assert.equal(rules.length, 1, "a button with no state variable became a pair");
    assert.equal(rules[0]!.trigger.params.stateVariable, undefined);
  });

  test("the resulting pair IS a toggle pair, and the config says so", async () => {
    // The generated YAML is what an operator pastes into Home Assistant, so the
    // shape is proved end to end rather than over the resolver alone.
    const button = await offered("house_lights_on");
    await importing([{ ...button, stateVariable: "house_lights_state" }]);
    const r = await callRoute(cueRoutes, "/api/cues/home-assistant.yaml");
    assert.equal(r.status, 200);
    assert.equal(
      String(r.body).includes(
        "# toggle button: both directions press the same Companion button, so the state variable is what tells them apart",
      ),
      true,
    );
  });

  test("an imported toggle is not offered again, under EITHER of its two names", async () => {
    // `exists` used to be read off the button's own slug, which is not what a
    // toggle's cues are called: `record_toggle` becomes `record_on`/`record_off`
    // and the button was offered again forever. Taking that offer created a
    // THIRD cue on the same key, so Home Assistant had a switch and a script
    // fighting over one button. Re-running the import is the ordinary case.
    const button = await offered("record_toggle");
    await importing([{ ...button, stateVariable: "house_lights_state" }]);
    const again = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { buttons: Record<string, unknown>[] }
    ).buttons.find((b) => b.slug === "record_toggle")!;
    assert.equal(again.exists, true, "an imported toggle was offered as available");
  });

  test("a second import of the same toggle creates NOTHING, not a third cue", async () => {
    const button = await offered("record_toggle");
    await importing([{ ...button, stateVariable: "house_lights_state" }]);
    const r = await importing([{ ...button, stateVariable: "house_lights_state" }]);
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string; why: string }[] };
    assert.deepEqual(created, []);
    assert.deepEqual(skipped.map((x) => x.name), ["record_on"]);
    assert.deepEqual(
      automationEngine.cueRules().map((x) => String(x.trigger.params.name)).sort(),
      ["record_off", "record_on"],
    );
  });

  test("a clashing name skips the WHOLE toggle, never half of one", async () => {
    // Half a toggle is worse than none: the binding lives on the `_on` half, so
    // a surviving `_off` alone is an unbound cue that pairs itself with whatever
    // unrelated `<base>_on` was already there — and the generated switch turns
    // that stranger on and this button off.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    await automationEngine.addRule({
      name: "House lights on, the old way",
      enabled: true,
      trigger: { id: CALL_TRIGGER_ID, params: { name: "house_lights_on" } },
      conditions: [],
      action: { id: "log.message", params: { message: "x" } },
      cooldownSec: 0,
      oncePerService: false,
    });
    const button = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { buttons: Record<string, unknown>[] }
    ).buttons.find((b) => b.slug === "house_lights_on")!;
    const r = await importing([{ ...button, stateVariable: "house_lights_state" }]);
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string; why: string }[] };
    assert.deepEqual(created, []);
    assert.match(skipped[0]!.why, /a toggle is imported as a whole pair or not at all/);
    assert.deepEqual(
      automationEngine.cueRules().map((x) => String(x.trigger.params.name)),
      ["house_lights_on"],
      "half a toggle was left behind",
    );
  });

  test("a FORMER name counts as taken too, so the pair cannot steal one", async () => {
    // The engine holds names and former names in one namespace, so a half whose
    // name is somebody's former name is refused by addRule — after the other
    // half had already been created, if this only looked at current names.
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    await automationEngine.addRule({
      name: "Something else entirely",
      enabled: true,
      trigger: { id: CALL_TRIGGER_ID, params: { name: "unrelated", aliases: "house_lights_off" } },
      conditions: [],
      action: { id: "log.message", params: { message: "x" } },
      cooldownSec: 0,
      oncePerService: false,
    });
    const button = (
      (await callRoute(cueRoutes, "/api/companion/pairs")).json as { buttons: Record<string, unknown>[] }
    ).buttons.find((b) => b.slug === "house_lights_on")!;
    const r = await importing([{ ...button, stateVariable: "house_lights_state" }]);
    assert.deepEqual((r.json as { created: string[] }).created, []);
    assert.equal(automationEngine.cueRules().length, 1, "half a toggle was left behind");
  });

  test("a variable Companion could not have skips the button, creating NEITHER half", async () => {
    const button = await offered("house_lights_on");
    const r = await importing([{ ...button, stateVariable: "../../lights" }]);
    const { created, skipped } = r.json as { created: string[]; skipped: { name: string; why: string }[] };
    assert.deepEqual(created, []);
    assert.deepEqual(skipped.map((x) => x.name), ["house_lights_on"]);
    assert.match(skipped[0]!.why, /not a Companion variable/);
    assert.equal(automationEngine.cueRules().length, 0, "half a pair was left behind");
  });

  test("a name found on two pages is still disambiguated by page, both halves", async () => {
    for (const rule of automationEngine.listRules()) await automationEngine.removeRule(rule.id);
    const real = companionDeps.fetch;
    companionDeps.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/press")) {
        presses.push(url);
        return new Response("ok", { status: 200 });
      }
      // "House Lights ON" now exists on page 2 as well, over another room.
      const doc = companionExportFixture() as {
        pages: Record<string, { controls: Record<string, Record<string, unknown>> }>;
      };
      doc.pages["2"]!.controls["2"] = { "1": doc.pages["1"]!.controls["2"]!["1"] };
      return Response.json(doc);
    };
    companionApi.invalidate();
    try {
      const buttons = (
        (await callRoute(cueRoutes, "/api/companion/pairs")).json as {
          buttons: Record<string, unknown>[];
        }
      ).buttons
        .filter((b) => slugOf(b).endsWith("house_lights_on"))
        .map((b) => ({ ...b, stateVariable: "house_lights_state" }));
      assert.deepEqual(buttons.map(slugOf), [
        "room_a_screens_house_lights_on",
        "room_a_lighting_house_lights_on",
      ]);
      const r = await importing(buttons);
      assert.deepEqual((r.json as { created: string[] }).created, [
        "room_a_screens_house_lights_on",
        "room_a_screens_house_lights_off",
        "room_a_lighting_house_lights_on",
        "room_a_lighting_house_lights_off",
      ]);
      // The WORDS carry the page too, or Home Assistant gets two switches both
      // called "House Lights".
      assert.deepEqual(
        automationEngine.cueRules().map((x) => String(x.trigger.params.says)),
        [
          "Room A: Screens House Lights on",
          "Room A: Screens House Lights off",
          "Room A: Lighting House Lights on",
          "Room A: Lighting House Lights off",
        ],
      );
    } finally {
      companionDeps.fetch = real;
      companionApi.invalidate();
    }
  });
});

// ── A cue that is not a Companion button ──────────────────────────────────────
//
// A REAPER Record/Stop pair drives REAPER through this app's own connection and
// presses nothing, so its state is `app:reaper.recording` rather than a
// Companion variable — bound implicitly, because it is the only answer there is
// (cue-pairs.ts).
//
// Three things have to hold, and all three are the machinery a Companion pair
// already uses, reached here through the real call route:
//
//  - idempotency. REAPER's Record is a TOGGLE, so "start the recording" said
//    twice while it is recording must send nothing. Nothing in the engine is
//    reaper-specific; the binding is what makes it work.
//  - the manifest names the source, so Home Assistant shows a real state.
//  - LEARNING NEVER TOUCHES IT. Learning watches a module variable move when a
//    BUTTON is pressed, so a pair that presses no button has nothing to watch —
//    and probing it would read Companion on a call that never went near it.

describe("a cue that drives REAPER rather than a Companion button", () => {
  before(() => installCompanionStub());

  /** Every `/_/…` the transport commands sent. There is no REAPER to run. */
  let transport: string[] = [];
  let recording = false;
  const realReaperFetch = reaperDeps.fetch;
  const realGetLatest = reaperService.getLatest.bind(reaperService);

  before(() => {
    reaperService.configure("reaper.example", 8080);
    reaperService.stop();
    reaperService.getLatest = () => ({
      connected: true,
      recording,
      recordPaused: false,
      playing: false,
      positionSeconds: null,
      positionString: null,
    });
    reaperDeps.fetch = (async (input: unknown) => {
      const url = String(input);
      transport.push(url);
      const body = url.endsWith("/TRANSPORT")
        ? `TRANSPORT\t${recording ? 5 : 0}\t0\t0\t0:00.000\t1.1.00`
        : "";
      return { ok: true, status: 200, text: async () => body } as unknown as Response;
    }) as typeof fetch;
  });

  after(() => {
    // Unconfigured and stopped BEFORE the real fetch goes back: the other order
    // let a poll already in flight leave this process for a hostname that does
    // not exist, which is a test making a real DNS request at teardown.
    reaperService.configure("", 0);
    reaperService.stop();
    reaperService.getLatest = realGetLatest;
    reaperDeps.fetch = realReaperFetch;
  });

  /**
   * A REAPER pair, `<base>_on` running `onCommand` and `<base>_off` a Stop.
   *
   * The base is the operator's own word — `booth_record`, not `reaper_record`,
   * which is a built-in's name and reserved (see builtin-cues.ts). The point
   * here is the OPERATOR'S pair getting the implied binding, which is what a
   * rules file written before the built-ins existed holds.
   */
  async function withReaperPair(
    base: string,
    onCommand: string,
    onParams: Record<string, string> = {},
  ): Promise<void> {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
    await automationLog.clear();
    for (const [suffix, command, extra] of [
      ["on", onCommand, onParams],
      ["off", "stop", {}],
    ] as const) {
      const name = `${base}_${suffix}`;
      await automationEngine.addRule({
        name,
        enabled: true,
        trigger: { id: CALL_TRIGGER_ID, params: { name, ...extra } },
        conditions: [],
        action: { id: "reaper.transport", params: { command } },
        cooldownSec: 0,
        oncePerService: false,
      });
    }
  }

  beforeEach(() => {
    transport = [];
    recording = false;
  });

  test("_on while REAPER is already recording answers already on and sends nothing", async () => {
    await withReaperPair("booth_record", "record");
    recording = true;
    const r = await call("booth_record_on");
    assert.equal(r.status, 200);
    const body = r.json as Record<string, unknown>;
    assert.equal(String(body.detail), "already on");
    assert.equal(String(body.state), "on");
    assert.equal(body.skipped, true);
    assert.deepEqual(transport, [], "a second Record would have STOPPED the recording");
  });

  test("_on while REAPER is idle really does send Record", async () => {
    await withReaperPair("booth_record", "record");
    const r = await call("booth_record_on");
    assert.equal(r.status, 200);
    assert.equal((r.json as Record<string, unknown>).skipped, undefined);
    assert.deepEqual(transport, [
      "http://reaper.example:8080/_/TRANSPORT",
      "http://reaper.example:8080/_/1013",
    ]);
  });

  test("the manifest names Stage Utility as the state source", async () => {
    await withReaperPair("booth_record", "record");
    recording = true;
    const r = await callRoute(cueRoutes, "/api/cues/manifest");
    const { switches } = r.json as { switches: Record<string, unknown>[] };
    const entry = switches.find((s) => s.id === "booth_record")!;
    assert.equal(entry.stateSource, "app:reaper.recording");
    assert.equal(entry.state, "on");
    assert.equal(entry.available, true, "a cue with no Companion button cannot be button-missing");
  });

  test("a REAPER pair is never queued for learning", async () => {
    // A Play/Stop pair, which has NO binding — the case the learning path is
    // reached in. Its `_on` half carries candidates a probe could never have
    // written for it (the probe only ever sees `companion.press` pairs); if the
    // engine queued the press anyway, the watcher would read them from
    // Companion, and `variableReads` is where that shows.
    await withReaperPair("reaper_play", "play", { stateCandidates: "Lighting:status" });
    variables["Lighting:status"] = "Standby";
    const realTimeout = stateProbeDeps.setTimeout;
    stateProbeDeps.setTimeout = () => ({}) as unknown as NodeJS.Timeout;
    try {
      variableReads.length = 0;
      const r = await call("reaper_play_on");
      assert.equal(r.status, 200);
      assert.deepEqual(transport, ["http://reaper.example:8080/_/1007"], "the cue still runs");
      for (let i = 0; i < 32; i++) await Promise.resolve();
      assert.deepEqual(
        variableReads,
        [],
        "a cue that presses no Companion button was probed for a state source",
      );
    } finally {
      stateProbeDeps.setTimeout = realTimeout;
      __resetWatches();
      delete variables["Lighting:status"];
    }
  });
});

// ── The cues the app ships, through the real routes ───────────────────────────
//
// LAST in the file, after the import cases, for the same reason they are last:
// this block switches an integration on for the length of one test, and the
// offer above is counted against whatever the rule store holds.
//
// Driven through callRoute rather than through cueManifest and the engine
// directly, because what is asked here is whether the ROUTES carry them: the
// manifest route, the call route and the rules route are three different
// readers and only two of them are meant to see a built-in.
describe("built-in cues through the routes", () => {
  const realEnabled = builtinCuesDeps.enabled;

  /** Run `fn` with OBS switched on, as Settings would have it. */
  async function withObsEnabled(fn: () => Promise<void>): Promise<void> {
    __resetBuiltinCues();
    builtinCuesDeps.enabled = () => new Set(["obs"]);
    try {
      await fn();
    } finally {
      builtinCuesDeps.enabled = realEnabled;
      __resetBuiltinCues();
    }
  }

  test("the manifest route lists one, the rules route does not, and the call route runs it", async () => {
    await withObsEnabled(async () => {
      const m = (await callRoute(cueRoutes, "/api/cues/manifest")).json as {
        switches: { id: string; builtin?: true; tone?: string; state: string }[];
      };
      const rec = m.switches.find((s) => s.id === "obs_record");
      assert.ok(rec, "the manifest route does not carry the built-in");
      assert.equal(rec.builtin, true);
      assert.equal(rec.tone, "live");

      // The Automation page's own route. A synthesised rule here is one an
      // operator can edit, cannot delete, and would find back next boot.
      const rules = (await callRoute(automationRoutes, "/api/automation/rules")).json as {
        rules: { id: string }[];
      };
      assert.deepEqual(
        rules.rules.filter((r) => r.id.startsWith("builtin:")),
        [],
        "a built-in reached the Automation page",
      );

      // NOT a 404: whatever the answer is, it is the ENGINE'S. OBS is not
      // connected in this file, so the action fails — which is what proves the
      // call reached the action rather than falling off the name lookup.
      const r = await call("obs_record_on");
      assert.notEqual(r.status, 404, "the call route could not find a built-in");
      assert.equal(typeof (r.json as Record<string, unknown>).detail, "string");
    });
  });

  test("the import offer treats a built-in's name as taken", async () => {
    // The offer marks what exists so the dialog can disable it, and the toggle
    // import refuses a pair whose halves are taken. Both read takenCueNames,
    // which now carries the reserved names — without them the dialog would show
    // `obs_record_on` as free, tick it, and addRule would refuse it at the
    // moment the operator pressed Import.
    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: {
        buttons: [
          {
            page: 1,
            row: 0,
            col: 0,
            pageId: "p1",
            label: "OBS Record ON",
            slug: "obs_record",
            actionIds: ["x"],
            stateVariable: "obs_state",
          },
        ],
      },
    });
    assert.equal(r.status, 200);
    const { created, skipped } = r.json as {
      created: string[];
      skipped: { name: string; why: string }[];
    };
    assert.deepEqual(created, [], "a rule was created under a built-in's name");
    assert.deepEqual(
      skipped.map((s) => s.name),
      ["obs_record_on"],
    );
    assert.match(skipped[0]!.why, /already used/);
  });

  test("a button imported with a command name and no label is named by its command, never blank", async () => {
    const r = await callRoute(cueRoutes, "/api/automation/rules/import-pairs", {
      method: "POST",
      headers: browser,
      body: { buttons: [{ page: 1, row: 0, col: 0, pageId: "p1", label: "", slug: "unlabelled_press" }] },
    });
    assert.deepEqual((r.json as { created: string[] }).created, ["unlabelled_press"]);
    const rule = automationEngine.listRules().find((x) => x.trigger.params.name === "unlabelled_press")!;
    assert.equal(rule.name, "unlabelled_press");
  });
});

describe("the body of a cue call", () => {
  test("an over-cap body is a 413 and the cue does NOT fire", async () => {
    // The body is read with readBodyOrEmpty. A bare `.catch(() => ({}))` swallowed
    // the size limit, so an over-cap call proceeded with an empty body, pressed
    // the button and answered 200.
    await withCue();
    await assert.rejects(
      call("projectors_on", { headers: { ...auth(), "content-length": String(MAX_JSON_BODY_BYTES + 1) } }),
      (err: unknown) => err instanceof BodyTooLargeError && handlerErrorStatus(err) === 413,
    );
    assert.equal(presses.length, 0, "a 413 call fired the cue");
    assert.equal(automationLog.list().length, 0, "a 413 call reached the engine");
  });

  test("a body of null is read as empty, not a 500", async () => {
    await withCue();
    const r = await call("projectors_on", { raw: "null" });
    assert.equal(r.status, 200);
  });

  test("a body that is not JSON still calls the cue", async () => {
    // Deliberate: a shell sends the confirmation in the query string and may send junk.
    await withCue();
    const r = await call("projectors_on", { raw: "{ not json" });
    assert.equal(r.status, 200);
  });
});
