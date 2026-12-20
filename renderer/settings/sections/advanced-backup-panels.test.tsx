// advanced-backup-panels.test.tsx — Settings → Advanced → Data: Automatic backups
// and the Config snapshot list, driven through the real AdvancedSection with only
// `fetch` stubbed.
//
// - The schedule's numeric fields save on every keystroke, and the schedule has no
//   push to correct a reply painted out of order. Typing "30" sent 3 then 30, and
//   a 3 that reached the server last left it holding 3.
// - A schedule that could not be read hid the whole Automatic backups control,
//   so the operator could not tell backups were unset.
// - A snapshot list that could not be read said "No saved snapshots yet.", which
//   an operator reads as no restore points existing.
// - The destination box was seeded blank when the schedule was already cached (a
//   return to the page), and a blur then saved the blank over the real path.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND: node:assert inspects
// `actual` to build its message, and inspecting a live jsdom element does not
// finish in any useful time.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";
import type { SectionHandlers } from "../types.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { AdvancedSection } = await import("./advanced-section.js");
const { TooltipProvider, Toaster } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const SCHEDULE = { enabled: true, intervalDays: 7, keep: 5, includeArchive: false, destination: "", lastRunAt: null, lastError: null };

/** Every other read the page makes, answered inertly. */
function inert(url: string, init?: RequestInit) {
  if (url.includes("/api/update/status")) return ok(null);
  if (url.includes("/api/update/lock")) return ok({ active: false, reasons: [] });
  if (url.includes("/api/config/snapshots")) return ok([]);
  if (url.includes("/api/service-timeline")) return ok([]);
  if (url.includes("/api/history/milestones")) return ok([]);
  if (init?.method && init.method !== "GET") return ok({});
  return ok({});
}

function mount(cachedSchedule?: typeof SCHEDULE) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
  if (cachedSchedule) queryClient.setQueryData(["backup:schedule"], cachedSchedule);
  return render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AdvancedSection, {
          tab: "data",
          stageState: { hostTimezone: "UTC" } as unknown as StageState,
          updateStatus: null,
          handlers: {} as unknown as SectionHandlers,
        }),
        React.createElement(Toaster),
      ),
    ),
  );
}

test("two quick schedule saves leave the server and the field on the second", async () => {
  // The server, with the reordering a browser gives for free: the FIRST save is
  // slow to arrive, so a page that does not wait has its second applied first.
  const server = { ...SCHEDULE };
  let posts = 0;
  let landed = 0;
  const f = stubFetchWithLog(async (url, init) => {
    if (url.includes("/api/backup/schedule")) {
      if (init?.method !== "POST") return ok(server);
      const slow = ++posts === 1;
      await new Promise((r) => setTimeout(r, slow ? 60 : 0));
      Object.assign(server, JSON.parse(String(init.body)));
      landed++;
      return ok({ ...server });
    }
    return inert(url, init);
  });
  try {
    mount();
    const field = await eventually(() => screen.getByRole("textbox", { name: "Backup interval (days)" }));
    // Typing "30": the box reports 3, then 30.
    fireEvent.change(field, { target: { value: "3" } });
    fireEvent.change(field, { target: { value: "30" } });
    await eventually(() => assert.equal(landed, 2, `${landed} of 2 saves landed`));
    await settle({ ms: 20 });
    assert.equal(server.intervalDays, 30, `typed 30 and the server holds ${server.intervalDays}`);
    const shown = (screen.getByRole("textbox", { name: "Backup interval (days)" }) as HTMLInputElement).value;
    assert.equal(shown, "30", `the server holds ${server.intervalDays} and the field shows ${shown}`);
  } finally {
    f.restore();
  }
});

test("a schedule that cannot be read says so, with a retry, instead of hiding Automatic backups", async () => {
  const f = stubFetchWithLog((url, init) => {
    if (url.includes("/api/backup/schedule")) return reply(500, { error: "schedule unreadable" });
    return inert(url, init);
  });
  try {
    mount();
    await eventually(() =>
      assert.match(
        document.querySelector('[data-setting-id="auto-backups"]')?.textContent ?? "NOTHING DRAWN",
        /Couldn’t load the automatic backup schedule/,
      ),
    );
    assert.ok(screen.queryByRole("button", { name: "Retry" }), "no Retry beside the failed read");
    assert.ok(f.logs.some((l) => l.tag === "backup"), "the failed read never reached /log");
  } finally {
    f.restore();
  }
});

test("a snapshot list that cannot be read is shown as a failure, not as no snapshots", async () => {
  let reads = 0;
  const f = stubFetchWithLog((url, init) => {
    if (url.includes("/api/backup/schedule")) return ok(SCHEDULE);
    if (url.includes("/api/config/snapshots")) {
      reads++;
      return reply(500, { error: "snapshots unreadable" });
    }
    return inert(url, init);
  });
  try {
    mount();
    // The query retries once of its own accord; wait for both reads to have failed.
    await eventually(() => assert.ok(reads >= 2, `${reads} reads so far`));
    await eventually(() => assert.ok(screen.queryByText(/Couldn’t load the saved snapshots/), "the failed read is not shown"));
    assert.equal(Boolean(screen.queryByText(/No saved snapshots yet/)), false, "a failed read is drawn as an empty list");
    assert.ok(f.logs.some((l) => l.tag === "config-snapshot"), "the failed read never reached /log");
  } finally {
    f.restore();
  }
});

test("control: an empty snapshot list still says there are none", async () => {
  const f = stubFetchWithLog((url, init) => {
    if (url.includes("/api/backup/schedule")) return ok(SCHEDULE);
    return inert(url, init);
  });
  try {
    mount();
    await eventually(() => assert.ok(screen.queryByText(/No saved snapshots yet/), "an empty list no longer says so"));
  } finally {
    f.restore();
  }
});

test("the destination box shows the stored path when the schedule is already cached", async () => {
  const stored = { ...SCHEDULE, destination: "/mnt/nas/stage-backups" };
  const f = stubFetchWithLog((url, init) => {
    if (url.includes("/api/backup/schedule")) return ok(stored);
    return inert(url, init);
  });
  try {
    mount(stored);
    const box = await eventually(() => screen.getByRole("textbox", { name: "Backup destination directory" }) as HTMLInputElement);
    assert.equal(box.value, stored.destination, `the stored destination is drawn as "${box.value}"`);
  } finally {
    f.restore();
  }
});
