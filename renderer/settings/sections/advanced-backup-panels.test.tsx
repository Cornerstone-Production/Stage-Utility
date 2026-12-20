// advanced-backup-panels.test.tsx — Settings → Advanced → Data: Automatic backups
// and the Config snapshot list, driven through the real AdvancedSection with only
// `fetch` stubbed.
//
// - Two schedule saves could reach the server out of order, and the schedule has
//   no push to put that right: the older value stayed.
// - The numeric fields saved on every keystroke, and every save restarts the
//   scheduler: the "1" of a "14" could run a backup early.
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

/** The server, with the reordering a browser gives for free: the FIRST save is
 *  slow to arrive, so a page that does not wait has its second applied first. */
function slowFirstServer() {
  const server = { ...SCHEDULE };
  const posts: Record<string, unknown>[] = [];
  let landed = 0;
  const f = stubFetchWithLog(async (url, init) => {
    if (url.includes("/api/backup/schedule")) {
      if (init?.method !== "POST") return ok(server);
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push(body);
      await new Promise((r) => setTimeout(r, posts.length === 1 ? 60 : 0));
      Object.assign(server, body);
      landed++;
      return ok({ ...server });
    }
    return inert(url, init);
  });
  return { ...f, server, posts, landed: () => landed };
}

const intervalBox = () => screen.getByRole("textbox", { name: "Backup interval (days)" }) as HTMLInputElement;

test("two quick schedule saves leave the server and the field on the second", async () => {
  const f = slowFirstServer();
  try {
    mount();
    await eventually(() => intervalBox());
    // Two stepper presses on Every, from 7: up to 8, then down. Each settles at once.
    const stepper = (name: "Increase" | "Decrease") => {
      const button = intervalBox().parentElement!.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
      fireEvent.pointerDown(button, { pointerId: 1, isPrimary: true });
      fireEvent.pointerUp(button);
    };
    stepper("Increase");
    stepper("Decrease");
    await eventually(() => assert.equal(f.landed(), 2, `${f.landed()} of 2 saves landed`));
    await settle({ ms: 20 });
    const last = f.posts[1].intervalDays;
    assert.equal(f.server.intervalDays, last, `pressed to ${last} last and the server holds ${f.server.intervalDays}`);
    assert.equal(intervalBox().value, String(last), `the server holds ${f.server.intervalDays} and the field shows ${intervalBox().value}`);
  } finally {
    f.restore();
  }
});

test("typing a number saves it once, when it is settled, not once per keystroke", async () => {
  const f = slowFirstServer();
  try {
    mount();
    await eventually(() => intervalBox());
    fireEvent.focus(intervalBox());
    fireEvent.change(intervalBox(), { target: { value: "1" } });
    fireEvent.change(intervalBox(), { target: { value: "14" } });
    await settle({ ms: 20 });
    assert.deepEqual(f.posts, [], `typing sent ${JSON.stringify(f.posts)} before the field was left`);
    fireEvent.blur(intervalBox());
    await eventually(() => assert.equal(f.landed(), 1));
    assert.deepEqual(f.posts, [{ intervalDays: 14 }]);
    // What the box shows after the answer is not asserted: under jsdom, once the
    // field has had a focus event the panel does not re-render on the save's
    // answer (on beta's code too), so the box reads 7. Not checked in a browser.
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
