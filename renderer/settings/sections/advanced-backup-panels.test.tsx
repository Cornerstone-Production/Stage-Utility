// advanced-backup-panels.test.tsx — Settings → Advanced → Data: Automatic backups
// and the Config snapshot list, driven through the real AdvancedSection with only
// the network stood in for.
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

import { strict as assert } from "node:assert";
import { after, test, type TestContext } from "node:test";

import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork, reply } from "@main/services/fixtures/fake-network";
import type { SectionHandlers } from "../types.js";

const teardown = installRenderDom();

const { client, render, screen, within, fireEvent } = await appProviders();
const { AdvancedSection } = await import("./advanced-section.js");

after(teardown);

const SCHEDULE = { enabled: true, intervalDays: 7, keep: 5, includeArchive: false, destination: "", lastRunAt: null, lastError: null };

const STATUS = {
  isGitRepo: false,
  branch: null,
  tracks: ["beta", "main"],
  version: "9.9.9",
  currentSha: null,
  currentDate: null,
  behind: 0,
  behindUserFacing: 0,
  latestSha: null,
  latestDate: null,
  changelog: [],
  lastCheckedAt: null,
  phase: "idle",
  step: null,
  restartPending: false,
  lastResult: null,
  error: null,
  canUpdate: false,
  selfRecovers: false,
};

/** Every other read the Data tab makes, answered as an idle server does. */
const OTHER_READS = {
  "GET /api/update/status": STATUS,
  "GET /api/security/host-names": { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] },
  "GET /api/config/snapshots": [],
  "GET /api/service-timeline": [],
  "GET /api/history/milestones": [],
};

function mount(cachedSchedule?: typeof SCHEDULE) {
  if (cachedSchedule) client().setQueryData(["backup:schedule"], cachedSchedule);
  return render(<AdvancedSection tab="data" stageState={{ hostTimezone: "UTC" } as unknown as StageState} updateStatus={null} handlers={{} as unknown as SectionHandlers} />);
}

/** The server, with the reordering a browser gives for free: the FIRST save is
 *  slow to arrive, so a page that does not wait has its second applied first. */
function slowFirstServer(t: TestContext) {
  const server = { ...SCHEDULE };
  let landed = 0;
  const net = fakeNetwork(
    {
      ...OTHER_READS,
      "GET /api/backup/schedule": () => server,
      "POST /api/backup/schedule": async (req) => {
        const body = req.body as Record<string, unknown>;
        await new Promise((r) => setTimeout(r, net.sent("POST /api/backup/schedule").length === 1 ? 60 : 0));
        Object.assign(server, body);
        landed++;
        return { ...server };
      },
    },
    t,
  );
  const posts = () => net.sent("POST /api/backup/schedule").map((r) => r.body);
  return { server, posts, landed: () => landed };
}

/** The page's own box, looked for inside the page. */
const intervalBoxIn = (page: HTMLElement) => () => within(page).getByRole("textbox", { name: "Backup interval (days)" }) as HTMLInputElement;

test("two quick schedule saves leave the server and the field on the second", async (t) => {
  const f = slowFirstServer(t);
  const intervalBox = intervalBoxIn(mount().container);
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
  const last = (f.posts()[1] as Record<string, unknown>).intervalDays;
  assert.equal(f.server.intervalDays, last, `pressed to ${last} last and the server holds ${f.server.intervalDays}`);
  assert.equal(intervalBox().value, String(last), `the server holds ${f.server.intervalDays} and the field shows ${intervalBox().value}`);
});

test("typing a number saves it once, when it is settled, not once per keystroke", async (t) => {
  const f = slowFirstServer(t);
  const intervalBox = intervalBoxIn(mount().container);
  await eventually(() => intervalBox());
  fireEvent.focus(intervalBox());
  fireEvent.change(intervalBox(), { target: { value: "1" } });
  fireEvent.change(intervalBox(), { target: { value: "14" } });
  await settle({ ms: 20 });
  assert.deepEqual(f.posts(), [], `typing sent ${JSON.stringify(f.posts())} before the field was left`);
  fireEvent.blur(intervalBox());
  await eventually(() => assert.equal(f.landed(), 1));
  assert.deepEqual(f.posts(), [{ intervalDays: 14 }]);
  // What the box shows after the answer is not asserted: under jsdom, once the
  // field has had a focus event the panel does not re-render on the save's
  // answer (on beta's code too), so the box reads 7. Not checked in a browser.
});

test("a schedule that cannot be read says so, with a retry, instead of hiding Automatic backups", async (t) => {
  const net = fakeNetwork({ ...OTHER_READS, "GET /api/backup/schedule": () => reply(500, { error: "schedule unreadable" }) }, t);
  const { container } = mount();
  await eventually(() =>
    assert.match(
      container.querySelector('[data-setting-id="auto-backups"]')?.textContent ?? "NOTHING DRAWN",
      /Couldn’t load the automatic backup schedule/,
    ),
  );
  assert.ok(within(container).queryByRole("button", { name: "Retry" }), "no Retry beside the failed read");
  assert.ok(net.logs.some((l) => l.tag === "backup"), "the failed read never reached /log");
});

test("a snapshot list that cannot be read is shown as a failure, not as no snapshots", async (t) => {
  const net = fakeNetwork(
    {
      ...OTHER_READS,
      "GET /api/backup/schedule": SCHEDULE,
      "GET /api/config/snapshots": () => reply(500, { error: "snapshots unreadable" }),
    },
    t,
  );
  const { container } = mount();
  // The query retries once of its own accord; wait for both reads to have failed.
  const reads = () => net.sent("GET /api/config/snapshots").length;
  await eventually(() => assert.ok(reads() >= 2, `${reads()} reads so far`));
  await eventually(() => assert.ok(within(container).queryByText(/Couldn’t load the saved snapshots/), "the failed read is not shown"));
  assert.equal(Boolean(screen.queryByText(/No saved snapshots yet/)), false, "a failed read is drawn as an empty list");
  assert.ok(net.logs.some((l) => l.tag === "config-snapshot"), "the failed read never reached /log");
});

test("control: an empty snapshot list still says there are none", async (t) => {
  fakeNetwork({ ...OTHER_READS, "GET /api/backup/schedule": SCHEDULE }, t);
  const { container } = mount();
  await eventually(() => assert.ok(within(container).queryByText(/No saved snapshots yet/), "an empty list no longer says so"));
});

test("the destination box shows the stored path when the schedule is already cached", async (t) => {
  const stored = { ...SCHEDULE, destination: "/mnt/nas/stage-backups" };
  fakeNetwork({ ...OTHER_READS, "GET /api/backup/schedule": stored }, t);
  const { container } = mount(stored);
  const box = await eventually(() => within(container).getByRole("textbox", { name: "Backup destination directory" }) as HTMLInputElement);
  assert.equal(box.value, stored.destination, `the stored destination is drawn as "${box.value}"`);
});
