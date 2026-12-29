// While the update lock is active, the buttons it guards must READ as guarded
// and STAY clickable.
//
// The bug: the lock printed an amber "Update & restart locked — … or override in
// the dialog" sentence and then rendered "Update now" in the full accent, exactly
// as it looks when there is nothing to worry about. Reported as "the update
// button does not actually look locked..... or grayed".
//
// The fix is presentation only, and deliberately does NOT disable anything: a
// live service can go wrong and the operator may genuinely need to restart in
// the middle of one, so each of these opens a destructive override dialog
// instead of refusing. Disabling them would have been the easy wrong fix, so the
// not-disabled assertions below are the ones that must never go quietly green.
//
// WHAT THIS FILE CANNOT SEE — browser-only, and checked by hand against the
// production bundle in Chrome, in both themes:
//   - that the demoted button actually looks quieter than the accent one. jsdom
//     loads no stylesheet, so every colour resolves to the default. Measured:
//     accent rgb(46,102,145) on white text unlocked, versus the neutral fill —
//     rgba(0,0,0,.06) light, rgba(255,255,255,.07) dark — locked.
//   - that the lock glyph renders amber rather than the inherited foreground.
//     Measured: rgb(171,100,0) light and rgb(255,202,22) dark, the same value
//     the lock warning above the buttons resolves to in each theme.
// Opening on hover is the shared Tooltip's own behaviour, not this file's; all
// GuardedButton does is hand it a string.
//
// The class name is the closest observable jsdom has, and it is asserted in both
// directions: present when unlocked, absent when locked. That goes red on the
// reported bug; it cannot prove Tailwind still emits `bg-accent`, which the
// build does and which every other accent button in the app depends on.
//
// Every version, tag and reason below is INVENTED. This is a public repository.

import { strict as assert } from "node:assert";
import { after, beforeEach, describe, test } from "node:test";

import { fakeNetwork, reply, type FakeRequest } from "@main/services/fixtures/fake-network";
import { eventually, installDom, readLedger, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import type { UpdateStatus } from "@main/types/state";

const teardown = installDom();

// jsdom ships no EventSource, and this panel subscribes to four channels on
// mount so the lock indicator stays fresh while a service starts or ends.
class StubEventSource {
  readyState = 0;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = StubEventSource;

/** What GET /api/update/lock answers with. Swapped per test. */
let lockReply: { active: boolean; reasons: string[] } = { active: false, reasons: [] };

/** The reads the panel began and the answers it has taken: the lock is read on
 *  mount, and every assertion is about what the panel draws once it has. */
const reads = readLedger();

/** What POST /api/update/restart answers, in order; once used up, 200. */
let restartReplies: { status: number; json: unknown }[] = [];
/** What POST /api/update/track answers, in order; once used up, 200. */
let trackReplies: { status: number; json: unknown }[] = [];
/** What handleApplyUpdate hands back, in order: a 409's reasons, or null. */
let applyReplies: (string[] | null)[] = [];

/** A read, counted by the ledger. */
const read = (payload: () => unknown) => (req: FakeRequest) => {
  reads.begin(req.url);
  return reads.answer(reply(200, payload()));
};
const scripted = (replies: { status: number; json: unknown }[], otherwise: unknown) => {
  const r = replies.shift() ?? { status: 200, json: otherwise };
  return reply(r.status, r.json);
};

const net = fakeNetwork({
  "GET /api/update/lock": read(() => lockReply),
  "POST /api/update/track": () => scripted(trackReplies, { ...status(), phase: "updating" }),
  "POST /api/update/restart": () => scripted(restartReplies, status()),
  "POST /api/update/failed/dismiss": () => status(),
});
/** What each POST carried, as its body; a POST with none carried {}. */
const bodies = (route: string) => net.sent(route).map((r) => (r.body ?? {}) as Record<string, unknown>);
/** Every POST /api/update/restart, as its body. */
const restarts = () => bodies("POST /api/update/restart");
/** Every POST /api/update/track, as its body. */
const tracks = () => bodies("POST /api/update/track");
/** POSTs to /api/update/failed/dismiss. */
const dismissals = () => net.sent("POST /api/update/failed/dismiss").length;

// After installDom(), never before: a static import evaluates first and React
// would come up with no document.
const { render, screen, cleanup, fireEvent, within } = await appProviders();
const React = (await import("react")).default;
const { UpdatesPanel } = await import("./advanced-section.js");
const { setDisplayHourCycle } = await import("../../lib/clock-format.js");

after(teardown);
beforeEach(() => { reads.reset(); net.requests.length = 0; lockReply = { active: false, reasons: [] }; restartReplies = []; trackReplies = []; applyReplies = []; });

/** The panel as last drawn. What it shows is looked for inside it, since a toast can say the same;
 *  what it must not show is looked for on the whole document. */
let page: ReturnType<typeof render>;
const here = () => within(page.container);
const pageText = () => page.container.textContent ?? "";
const bodyText = () => document.body.textContent ?? "";

/** Every apply the panel asked for, with the override flag it passed. */
let applied: (boolean | undefined)[] = [];

/** An update status with one release waiting and a deferred restart pending. */
function status(over: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    isGitRepo: true,
    canUpdate: true,
    selfRecovers: true,
    branch: "beta",
    tracks: ["beta", "main"],
    version: "9.9.9",
    currentSha: "aaaaaaa",
    currentDate: "2020-01-01T00:00:00.000Z",
    behind: 3,
    behindUserFacing: 3,
    currentTag: "v9.9.9",
    targetTag: "v9.9.10",
    releasesBehind: 1,
    tagBased: true,
    latestSha: "bbbbbbb",
    latestDate: "2020-01-02T00:00:00.000Z",
    changelog: [],
    lastCheckedAt: "2020-01-02T00:00:00.000Z",
    phase: "idle",
    step: null,
    restartPending: true,
    lastResult: null,
    error: null,
    ...over,
  };
}

async function mount(over: Partial<UpdateStatus> = {}, panel: Partial<Parameters<typeof UpdatesPanel>[0]> = {}) {
  applied = [];
  const handlers = {
    handleCheckUpdates: async () => {},
    handleApplyUpdate: async (override?: boolean) => { applied.push(override); return applyReplies.shift() ?? null; },
    handleSetAutoUpdate: async () => {},
  };
  page = render(
    React.createElement(UpdatesPanel, {
      updateStatus: status(over),
      autoUpdate: { mode: "manual", dayOfWeek: null, hour: 3 },
      // Only the three update handlers are reached from this panel.
      handlers: handlers as unknown as Parameters<typeof UpdatesPanel>[0]["handlers"],
      ...panel,
    }),
  );
  // The lock is fetched on mount; let that request land before asserting.
  await settle();
  await eventually(reads.landed);
  await settle();
}

/**
 * Every control the lock guards, and the label each shows in either state.
 *
 * One table rather than parallel lists, because the parity check below compares
 * the two states position by position and a list that drifted out of order would
 * still pass. `nth` disambiguates the two that share a locked name.
 *
 * Named rather than found by a class so a rename cannot silently drop one from
 * the sweep — the whole point of doing all four together.
 */
const CONTROLS = [
  { open: "Update now", shut: "Update anyway", nth: 0 },
  { open: "Restart", shut: "Restart anyway", nth: 0 },
  { open: "Switch", shut: "Switch anyway", nth: 0 },
  { open: "Restart now", shut: "Restart anyway", nth: 1 },
] as const;

/** Strict: throws rather than silently taking the first of several matches. */
function button(name: string): HTMLButtonElement {
  return here().getByRole("button", { name }) as HTMLButtonElement;
}

/**
 * Pick the track this server is NOT on, which is the only thing that enables
 * Switch.
 *
 * The track picker is a segmented control (one small Button per branch), not
 * a Select — clicking the "main" button selects it, the same way clicking any
 * other segmented option would.
 *
 * Without this the parity check below is worthless: Switch is disabled by its
 * own rule whatever the lock does, so "same disabled either way" passes on a
 * lock that disables it. Proven — the first version of that check stayed green
 * with `guarded ||` added to Switch's `disabled`.
 */
function pickOtherTrack() {
  fireEvent.click(here().getByRole("button", { name: "main" }));
}

describe("update lock affordance", () => {
  test("locked: the guarded buttons are NOT disabled — the override is the point", async () => {
    lockReply = { active: true, reasons: ["A service is live", "Attendance is recording"] };
    await mount();
    pickOtherTrack();

    // "Restart anyway" appears twice — the row button and the restart-pending
    // banner — and both must stay live.
    const restarts = here().getAllByRole("button", { name: "Restart anyway" }) as HTMLButtonElement[];
    assert.equal(restarts.length, 2, "both restart controls should be guarded");
    assert.equal(screen.getAllByRole("button", { name: "Restart anyway" }).length, 2, "a restart control drawn outside the panel");

    for (const el of [button("Update anyway"), button("Switch anyway"), ...restarts]) {
      assert.equal(el.disabled, false, `${el.textContent} must stay clickable while locked`);
    }
  });

  test("locked: Update drops off the accent and says what pressing it means", async () => {
    lockReply = { active: true, reasons: ["A service is live"] };
    await mount();
    pickOtherTrack();

    const update = button("Update anyway");
    assert.ok(
      !update.className.includes("bg-accent"),
      "the locked update button must not render as the encouraged primary action",
    );
    // Not colour alone: the label changed and the action's own icon gave way to
    // the lock. lucide renders its name into the class list.
    assert.ok(update.innerHTML.includes("lucide-lock"), "expected the lock glyph on the button");
    assert.ok(!update.innerHTML.includes("lucide-download"), "the download glyph should have given way");

    // Every locked label is on screen, and not one unlocked label survives —
    // "Restart now" included, which is the one an earlier version let through.
    for (const c of CONTROLS) {
      assert.ok(here().getAllByRole("button", { name: c.shut }).length > c.nth, c.shut);
      assert.equal(screen.queryAllByRole("button", { name: c.open }).length, 0, `"${c.open}" should have been replaced`);
    }
  });

  test("unlocked: nothing changes — the normal case is the regression risk", async () => {
    await mount();
    pickOtherTrack();

    const update = button("Update now");
    assert.ok(update.className.includes("bg-accent"), "unlocked, Update now is still the primary action");
    assert.equal(update.disabled, false);
    assert.ok(update.innerHTML.includes("lucide-download"));
    assert.ok(!update.innerHTML.includes("lucide-lock"), "no lock glyph when nothing is locked");

    for (const c of CONTROLS) {
      assert.ok(here().getAllByRole("button", { name: c.open }).length > 0, c.open);
      assert.equal(screen.queryAllByRole("button", { name: c.shut }).length, 0, `"${c.shut}" should not be shown`);
    }
  });

  test("the lock never becomes the reason a button is disabled", async () => {
    // The whole claim in one shape, and compared by POSITION rather than by
    // label: the guarded controls change their names between the two states, so
    // looking them up by name would have to know the answer in advance. The lock
    // adds and removes no buttons, so the panel's buttons line up one-for-one and
    // every `disabled` in it must read the same either way — not just the four.
    const disabledStates = () =>
      (screen.getAllByRole("button") as HTMLButtonElement[]).map((b) => b.disabled);

    for (const over of [
      {},
      { releasesBehind: 0, behind: 0, behindUserFacing: 0, targetTag: "v9.9.9" },
      { phase: "updating", step: "build" } as Partial<UpdateStatus>,
    ]) {
      lockReply = { active: false, reasons: [] };
      await mount(over);
      pickOtherTrack();
      const open = disabledStates();
      cleanup();

      lockReply = { active: true, reasons: ["A service is live"] };
      await mount(over);
      pickOtherTrack();
      const shut = disabledStates();
      cleanup();

      assert.deepEqual(shut, open, `the lock changed a disabled state (${JSON.stringify(over)})`);
    }
  });

  test("an update says what it is doing, and pages that came built are not said to be building", async () => {
    for (const [over, words] of [
      [{ step: "pull" }, "Downloading update…20%"],
      [{ step: "pull", pages: true }, "Downloading the built app…35%"],
      [{ step: "install" }, "Installing dependencies…50%"],
      [{ step: "build" }, "Building the app…78%"],
    ] as const) {
      await mount({ phase: "updating", ...over });
      assert.ok(pageText().includes(words), `${words} is not in: ${pageText()}`);
      cleanup();
    }
  });

  test("mid-update, the one control nothing else disables is still guarded", async () => {
    // The hole an earlier version of this fix left open. Tying the guarded look
    // to `!updating` was safe for the three controls that `updating` disables —
    // and wrong for the deferred-restart banner, which nothing disables. In
    // `updating` + `restartPending` + locked it rendered clickable, in full
    // accent, with no lock, on a press that opens the destructive override.
    lockReply = { active: true, reasons: ["A service is live"] };
    await mount({ phase: "updating", step: "build" });

    const banner = button("Restart anyway");
    assert.equal(banner.disabled, false, "the banner restart is the one nothing else disables");
    assert.ok(!banner.className.includes("bg-accent"), "and mid-update it must still not read as encouraged");
    assert.ok(banner.innerHTML.includes("lucide-lock"), "expected the lock glyph mid-update");
    assert.equal(screen.queryAllByRole("button", { name: "Restart now" }).length, 0);

    // Its three siblings are disabled by their own rules, so they say what they
    // are doing rather than promising an override they cannot reach.
    assert.equal(button("Updating…").disabled, true);
    assert.equal(button("Restart").disabled, true);
    assert.equal(button("Switch").disabled, true);
  });

  test("locked: pressing it still opens the override dialog, and confirming still updates", async () => {
    lockReply = { active: true, reasons: ["A service is live"] };
    await mount();

    fireEvent.click(button("Update anyway"));
    await settle();

    const dialog = await screen.findByRole("alertdialog");
    assert.ok(within(dialog).getByText("Service in progress"), "the override dialog should have opened");
    const override = within(dialog).getByRole("button", { name: "Override & update anyway" });
    fireEvent.click(override);
    await settle();

    assert.deepEqual(applied, [true], "confirming the override must apply with override=true");
  });
});

// Not about the lock, but drawn by the same panel: a schedule that falls inside a
// service window still applies, late, and says so where the schedule is set.
describe("a schedule inside a service window", () => {
  const SUNDAY_3AM = Date.parse("2026-11-29T09:00:00Z");
  const CLOSES = Date.parse("2026-11-29T19:15:00Z");
  const auto = { mode: "auto-full" as const, dayOfWeek: 0, hour: 3 };
  const line = () => page.container.querySelector("[data-auto-update-window]")?.textContent ?? null;
  /** The same line anywhere on the document, for "it says nothing". */
  const lineAnywhere = () => document.querySelector("[data-auto-update-window]")?.textContent ?? null;

  test("says the scheduled time is inside the window and when the update goes instead, in the app's zone", async () => {
    setDisplayHourCycle("24h");
    await mount({}, { autoUpdate: auto, autoUpdateWindow: { at: SUNDAY_3AM, until: CLOSES }, timeZone: "America/Chicago" });
    assert.equal(line(), "03:00 Sunday is inside a service window; the update waits until it closes at 13:15 Sunday.");
  });

  test("says nothing when no scheduled time falls in a window", async () => {
    await mount({}, { autoUpdate: auto, autoUpdateWindow: null, timeZone: "America/Chicago" });
    assert.equal(lineAnywhere(), null);
  });
});

// Restart is refused by the server during a service, as Update now is. The dialog
// is what sends the override, and only once the operator has said yes to it.
describe("Restart and the server's lock", () => {
  const dialog = () => screen.findByRole("alertdialog");
  const press = async (name: string) => {
    const d = await dialog();
    fireEvent.click(within(d).getByRole("button", { name }));
    await settle();
  };

  test("locked: the override confirm comes first, and override is sent only after yes", async () => {
    lockReply = { active: true, reasons: ["A PCO service is live"] };
    await mount();
    fireEvent.click(here().getAllByRole("button", { name: "Restart anyway" })[0]);
    await settle();
    assert.ok(((await dialog()).textContent ?? "").includes("would interrupt: A PCO service is live"));
    assert.deepEqual(restarts(), [], "a restart went before the operator said yes");
    await press("Override & restart anyway");
    await eventually(() => assert.deepEqual(restarts(), [{ override: true }]));
  });

  test("a service the page had not seen: the server's 409 asks the same question, then sends override, once", async () => {
    await mount();
    restartReplies = [{ status: 409, json: { error: "locked", locked: true, reasons: ["SPL is recording"] } }];
    fireEvent.click(button("Restart"));
    await settle();
    await press("Restart");
    await eventually(() => assert.deepEqual(restarts(), [{}]));
    assert.ok(((await dialog()).textContent ?? "").includes("would interrupt: SPL is recording"));
    await press("Override & restart anyway");
    await eventually(() => assert.deepEqual(restarts(), [{}, { override: true }]));
  });
});

// A lock the page had not read (it began after, or the service state became unknown):
// the server refuses 409 with its reasons, and Update now and Switch track ask the same
// override question Restart asks, once, rather than only toasting the refusal.
describe("Update now and Switch track and a lock the page had not read", () => {
  const dialog = () => screen.findByRole("alertdialog");
  const press = async (name: string) => {
    fireEvent.click(within(await dialog()).getByRole("button", { name }));
    await settle();
  };

  test("Update now: the 409's reasons are asked about, then the update is sent with override", async () => {
    await mount();
    applyReplies = [["A PCO service, if one is live"]];
    fireEvent.click(button("Update now"));
    await settle();
    await press("Update now");
    await eventually(() => assert.deepEqual(applied, [undefined]));
    assert.ok(((await dialog()).textContent ?? "").includes("would interrupt: A PCO service, if one is live"));
    await press("Override & update anyway");
    await eventually(() => assert.deepEqual(applied, [undefined, true]));
  });

  test("Switch track: the 409's reasons are asked about, then the switch is sent with override", async () => {
    await mount({ restartPending: false });
    trackReplies = [{ status: 409, json: { error: "locked", locked: true, reasons: ["SPL is recording"] } }];
    pickOtherTrack();
    await settle();
    fireEvent.click(button("Switch"));
    await settle();
    await press("Switch track");
    await eventually(() => assert.equal(tracks().length, 1));
    assert.ok(((await dialog()).textContent ?? "").includes("interrupting: SPL is recording"));
    await press("Override & switch");
    await eventually(() => assert.equal(tracks().length, 2));
    assert.equal(tracks()[1].override, true);
  });
});

describe("Switch track refused because the chosen track has no signed release", () => {
  test("the operator is told why, in the server's words, and nothing is retried", async () => {
    const said: string[] = [];
    const realAlert = window.alert;
    window.alert = (m?: unknown) => void said.push(String(m));
    try {
      await mount({ restartPending: false });
      const why = "Cannot switch to main: no signed release on this track yet: the newest release on main is v1.0.0, older than v1.32.0-beta.1, the first with a signed manifest";
      trackReplies = [{ status: 409, json: { error: why } }];
      pickOtherTrack();
      await settle();
      fireEvent.click(button("Switch"));
      await settle();
      fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Switch track" }));
      await settle();
      await eventually(() => assert.equal(said.length, 1));
      assert.match(said[0], /^Track switch failed: Cannot switch to main: no signed release on this track yet: /);
      assert.equal(tracks().length, 1);
    } finally {
      window.alert = realAlert;
    }
  });
});


// update.sh moves the checkout before it builds, so a failed build left the panel
// reading the new release as running and "Up to date", with nothing offered.
// The server's side (what it reports, what the schedule does) is in
// main/services/updater-install-kinds.test.ts; this is what the panel draws of it.
describe("after a failed update", () => {
  const failed = {
    restartPending: false,
    lastResult: { ok: false, finishedAt: "2020-01-02T03:00:00.000Z", log: "[update] npm run build\n[update] npm run build failed" },
    failedUpdate: { tag: "v9.9.10", failedAt: "2020-01-02T03:00:00.000Z", dismissed: false },
  } satisfies Partial<UpdateStatus>;
  const notice = () => here().getByText((_, el) => el?.tagName === "SPAN" && /^The update to v9\.9\.10 failed/.test(el.textContent ?? ""));

  test("names the release that failed, what still runs and why, and Try again runs it", async () => {
    await mount(failed);
    assert.match(notice().textContent ?? "", /^The update to v9\.9\.10 failed \(.+\); still running v9\.9\.9\. \[update\] npm run build failed$/);
    assert.equal(button("Try again").disabled, false);
    fireEvent.click(button("Try again"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Try again" }));
    await eventually(() => assert.deepEqual(applied, [undefined]));
  });

  // A later run that named no release (a track switch whose tags could not be read)
  // wrote the latest result: its reason is not the failed release's.
  test("does not give a later run's reason as the failed release's", async () => {
    await mount({ ...failed, lastResult: { ok: false, finishedAt: "2020-01-02T04:00:00.000Z", log: "[update] git fetch failed (offline?)" } });
    assert.match(notice().textContent ?? "", /^The update to v9\.9\.10 failed \(.+\); still running v9\.9\.9\.$/);
  });

  test("after a restart onto the half-installed release, Try again is still offered", async () => {
    // HEAD and package.json name the release that failed, so nothing counts as behind.
    await mount({ ...failed, version: "9.9.10", currentTag: "v9.9.10", releasesBehind: 0, behind: 0 });
    assert.doesNotMatch(notice().textContent ?? "", /still running/);
    assert.equal(button("Try again").disabled, false, "the release that never finished building was not offered");
  });

  test("after a restart onto the half-built release, says so, dismissed or not, and offers Try again", async () => {
    const half = { ...failed, version: "9.9.10", currentTag: "v9.9.10", releasesBehind: 0, behind: 0 };
    const said = "The server restarted on v9.9.10 but its build did not finish, so these pages are still v9.9.9's. Try again to finish the update.";
    for (const dismissed of [false, true]) {
      cleanup();
      await mount({ ...half, failedUpdate: { ...failed.failedUpdate, dismissed, halfInstalled: { pagesFrom: "v9.9.9" } } });
      const text = pageText();
      assert.ok(text.includes(said), `dismissed=${dismissed}: ${text}`);
      assert.match(text, /v9\.9\.10 did not finish installing/);
      assert.doesNotMatch(bodyText(), /v9\.9\.10 available/);
      assert.equal(button("Try again").disabled, false);
    }
  });

  test("with the build record unreadable, says the pages may still be the earlier release's", async () => {
    await mount({ ...failed, version: "9.9.10", currentTag: "v9.9.10", releasesBehind: 0, behind: 0, failedUpdate: { ...failed.failedUpdate, halfInstalled: { pagesFrom: "v9.9.9", unsure: true } } });
    assert.ok(pageText().includes("The server restarted on v9.9.10 but its build record could not be read, so these pages may still be v9.9.9's. Try again to rebuild."), pageText());
  });

  test("Dismiss hides the notice; the release stays offered", async () => {
    await mount(failed);
    fireEvent.click(button("Dismiss"));
    await eventually(() => assert.equal(dismissals(), 1));
    cleanup();
    await mount({ ...failed, failedUpdate: { ...failed.failedUpdate, dismissed: true } });
    assert.doesNotMatch(bodyText(), /The update to v9\.9\.10 failed/, "a dismissed notice is still drawn");
    assert.equal(button("Try again").disabled, false);
  });

  // The run left no result (the server or the machine stopped first): the attempt is
  // what is on file, and the panel says it did not finish, with no reason it lacks.
  test("an update that did not finish says so, and offers Try again", async () => {
    await mount({ ...failed, lastResult: null, failedUpdate: { tag: "v9.9.10", failedAt: "2020-01-02T03:00:00.000Z", dismissed: false, unfinished: true } });
    const text = pageText();
    assert.match(text, /The update to v9\.9\.10 did not finish \(started .+\); still running v9\.9\.9\./);
    assert.equal(button("Try again").disabled, false);
  });

  test("a newer release than the one that failed is an ordinary update", async () => {
    await mount({ ...failed, targetTag: "v9.9.11", releasesBehind: 2 });
    assert.ok(notice());
    assert.equal(button("Update now").disabled, false);
    assert.equal(screen.queryByRole("button", { name: "Try again" }), null);
  });
});

// While GitHub's releases list cannot be read the server offers nothing new and
// keeps what it had confirmed; the panel says it cannot check, and when it last could.
describe("while GitHub's releases cannot be read", () => {
  const unread = { restartPending: false, checkIncomplete: { since: "2020-01-02T04:00:00.000Z", lastCompleteAt: "2020-01-02T03:00:00.000Z", cause: "no-answer" } } satisfies Partial<UpdateStatus>;

  test("says updates cannot be checked, and when GitHub last answered, instead of Up to date", async () => {
    await mount({ ...unread, releasesBehind: 0, behind: 0, targetTag: "v9.9.9" });
    const text = pageText();
    assert.match(text, /Can't check for updates/);
    assert.match(text, /Updates can't be checked right now: GitHub did not answer\. The last complete check was .+\./);
    assert.doesNotMatch(bodyText(), /Up to date|You're on the latest release/);
    assert.equal(button("Update now").disabled, true, "offered an update nothing confirmed");
  });

  test("says why, by cause, never the error's own text", async () => {
    const causes = [
      [{ cause: "no-answer" }, "GitHub did not answer."],
      [{ cause: "error", status: 503 }, "GitHub answered with an error (503)."],
      [{ cause: "rate-limit" }, "GitHub is limiting requests from this network; it will be tried again."],
      [{ cause: "unreadable" }, "GitHub's answer could not be read."],
      [{ cause: "fetch" }, "the release tags could not be fetched."],
      [{ cause: "tags" }, "the release tags could not be read."],
      [{ cause: "check" }, "the update check failed."],
    ] as const;
    for (const [why, said] of causes) {
      cleanup();
      await mount({ ...unread, checkIncomplete: { ...unread.checkIncomplete, ...why } });
      assert.ok(pageText().includes(`Updates can't be checked right now: ${said}`), `${why.cause}: ${pageText()}`);
    }
  });

  test("an update confirmed before stays offered", async () => {
    await mount(unread);
    assert.match(pageText(), /v9\.9\.10 available/);
    assert.equal(button("Update now").disabled, false);
  });

  test("after a restart with GitHub unreadable, says no check has completed since", async () => {
    // Tags past the running release are not "merged and not yet released": they may be released; nothing can tell.
    await mount({ ...unread, checkIncomplete: { since: "2020-01-02T04:00:00.000Z", lastCompleteAt: null, cause: "no-answer" }, releasesBehind: 0, behind: 0, unreleasedCommits: 2 });
    assert.match(pageText(), /No check has completed since the server started\./);
    assert.doesNotMatch(bodyText(), /not yet released/, "unconfirmed releases read as unreleased commits");
  });
});

// A newer tag GitHub lists no release for is not something to install, and not
// "Up to date" either.
describe("a newer tag with no published release", () => {
  test("says so plainly instead of Up to date", async () => {
    await mount({ restartPending: false, releasesBehind: 0, behind: 0, targetTag: "v9.9.9", unpublishedTag: "v9.9.10" });
    assert.match(pageText(), /v9\.9\.10 is tagged but GitHub lists no published release for it yet; nothing to install\./);
    assert.doesNotMatch(bodyText(), /Up to date|You're on the latest release/);
  });

  test("a checkout on the newest release still reads Up to date", async () => {
    await mount({ restartPending: false, releasesBehind: 0, behind: 0, targetTag: "v9.9.9" });
    assert.match(pageText(), /Up to date/);
  });
});

// Whatever holds automatic updates is said in one sentence with what clears it, while
// an automatic mode is on: the schedule never stops silently. Where it sits (its inset
// lined up with the rows above it) is checked in a browser, not here: jsdom loads no
// stylesheet.
describe("automatic updates that wait", () => {
  test("say why and what clears it, in an automatic mode only", async () => {
    const blocked = { why: "record" } as const;
    await mount({ restartPending: false, autoApplyBlocked: blocked }, { autoUpdate: { mode: "auto-full", dayOfWeek: null, hour: 3 } });
    assert.ok(pageText().includes("Automatic updates wait: the record of past updates was found corrupt and set aside. The next update you start here resumes them."), pageText());
    assert.equal(button("Update now").disabled, false, "the operator's own update is held by it");
    cleanup();
    await mount({ restartPending: false, autoApplyBlocked: blocked });
    assert.doesNotMatch(bodyText(), /Automatic updates wait/, "said with automatic updates off");
  });

  test("an update record that cannot be written is said with automatic updates off too, since Update now is refused", async () => {
    await mount({ restartPending: false, autoApplyBlocked: { why: "unwritable", file: "update-notices.json", error: "EACCES: permission denied" } });
    assert.ok(pageText().includes("Updates cannot start: update-notices.json in the data folder cannot be written (EACCES: permission denied). They start again once it can be."), pageText());
  });
});
