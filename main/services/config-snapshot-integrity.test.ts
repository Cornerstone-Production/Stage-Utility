// A backup carries every store or is refused, a restore lands whole or not at
// all, and the saved-snapshot list survives a stray file.
//
// Each case below was proven against beta before its fix: a notes.json that did
// not parse was left out of a backup that reported success; a restore whose
// second file failed left the first one restored on a box that kept serving; a
// floor of 1e300 or an id near 2^53 was restored as it came, and the allocator's
// collision walk (n++ on a number past 2^53 does nothing) then hung the event
// loop on the second Add; two `{}` files in the snapshots folder made the list
// throw; and screen bindings in a bundle without settings.json were dropped with
// nothing said.
//
// The hang is never driven in-process: a synchronous infinite loop would wedge
// the test runner. The cases assert on what a restore writes instead.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { recordConsole } from "./fixtures/console-record.js";
import { failRenames, tearing } from "./fixtures/tear-writes.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("config-snapshot-integrity-", { home: true });

const { configSnapshot } = await import("./config-snapshot.js");
// A restore that lands holds its lock until the process exits; each test starts with none.
beforeEach(() => configSnapshot.resetRestoreLockForTests());

const { livePoller } = await import("./live-poller.js");
const { stageController } = await import("./stage-controller.js");
const { backupScheduler } = await import("./backup-scheduler.js");

const at = (name: string) => path.join(TMP, name);
const read = (name: string) => fsp.readFile(at(name), "utf8");
const exists = (name: string) => fsp.access(at(name)).then(() => true, () => false);

function snapshotOf(files: Record<string, unknown>) {
  return { kind: "stage-utility-config", version: 1, createdAt: "2026-07-26T00:00:00.000Z", files };
}

/** A restore pauses the background writers and only a failed one resumes them;
 *  stop whatever a successful one left, so the file's process can end. */
function quiet() {
  livePoller.stop();
  (backupScheduler as unknown as { paused: boolean }).paused = false;
  const c = stageController as unknown as Record<string, ReturnType<typeof setInterval> | null>;
  for (const k of ["autoRefreshTimer", "updateCheckTimer"]) {
    if (c[k]) clearInterval(c[k]!);
    c[k] = null;
  }
}

/** Every file the tests write, removed after each. */
const WRITTEN = ["notes.json", "rosstalk-settings.json", "saved-colors.json", "settings.json", "views.json", "kiosk-devices.json"];

afterEach(async () => {
  quiet();
  for (const f of WRITTEN) await fsp.rm(at(f), { recursive: true, force: true });
  await fsp.rm(at("snapshots"), { recursive: true, force: true });
});

describe("a backup", () => {
  it("is refused, naming the file, when a config store does not parse", async (t) => {
    const heard = recordConsole(t);
    await fsp.writeFile(at("notes.json"), '{"secret-ish": PLAINTEXT', "utf8");
    await assert.rejects(
      () => configSnapshot.build(),
      (err: Error) => {
        assert.match(err.message, /notes\.json does not parse/, "the refusal must name the file");
        assert.doesNotMatch(err.message, /PLAINTEXT/, "the refusal quoted the file's text");
        return true;
      },
      "a backup that leaves out a store must not report success",
    );
    // Every line at every level: the file's text is in none of them.
    assert.ok(!heard.text().some((l) => l.includes("PLAINTEXT")), "a log line quoted the file's text");
  });

  it("still carries a store that parses", async () => {
    await fsp.writeFile(at("notes.json"), "{}", "utf8");
    const b = await configSnapshot.build();
    assert.deepEqual(b.files["notes.json"], {});
  });

  it("is reported by the boot check as a failure when a store does not parse", async () => {
    await fsp.writeFile(at("notes.json"), "{", "utf8");
    const failures = await configSnapshot.checkOnDisk();
    assert.ok(failures.some((f) => f.startsWith("notes.json:")), `notes.json was not reported: ${failures.join("; ")}`);
  });
});

describe("a restore that fails part-way", () => {
  // Not canonically formatted, so a rollback that rewrites the parsed value
  // instead of the exact bytes shows up.
  const PRIOR = '{ "simulate":false }  \n';
  const BUNDLE = snapshotOf({ "rosstalk-settings.json": { simulate: true }, "saved-colors.json": ["#ff0000"] });

  beforeEach(async () => {
    await fsp.writeFile(at("rosstalk-settings.json"), PRIOR, "utf8");
  });

  it("changes nothing when a later file's place is taken by a directory", async () => {
    await fsp.mkdir(at("saved-colors.json"));
    await assert.rejects(() => configSnapshot.apply(BUNDLE));
    assert.equal(await read("rosstalk-settings.json"), PRIOR, "the first file was restored though the restore failed");
  });

  it("changes nothing when writing a later file fails", async () => {
    await tearing(
      (f) => path.basename(f).startsWith(".saved-colors.json"),
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), /ENOSPC|saved-colors\.json/);
      },
    );
    assert.equal(await read("rosstalk-settings.json"), PRIOR, "the first file was restored though the restore failed");
    assert.equal(await exists("saved-colors.json"), false);
    const left = (await fsp.readdir(TMP)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(left, [], "scratch files were left in the data folder");
  });

  it("puts back the exact bytes of every file it had already replaced, and removes one it created", async (t) => {
    const heard = recordConsole(t);
    // The second rename into place fails: the first file has really been replaced.
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json",
      async () => {
        await assert.rejects(
          () => configSnapshot.apply(snapshotOf({ "rosstalk-settings.json": { simulate: true }, "notes.json": {}, "saved-colors.json": ["#ff0000"] })),
          (err: Error & { status?: number }) => {
            assert.match(err.message, /put back/);
            assert.doesNotMatch(err.message, /credential/, "the reply spoke of credentials this restore never cleared");
            assert.equal(err.status, 503);
            return true;
          },
        );
      },
    );
    assert.equal(await read("rosstalk-settings.json"), PRIOR, "the replaced file was not put back byte for byte");
    assert.equal(await exists("notes.json"), false, "a file the restore created was left behind");
    assert.equal(await exists("saved-colors.json"), false);
    const lines = heard.text("warn", "error", "log");
    assert.ok(lines.some((l) => l.startsWith("[config-snapshot]") && l.includes("rolled back")), `no [config-snapshot] line said so: ${lines.join(" | ")}`);
  });

  it("does not report a file it never replaced as one it could not put back", async () => {
    // The first rename fails, and every rename onto that file with it: a rewrite of
    // bytes that never left would fail too, and say the file holds the backup's.
    await failRenames(
      (to) => path.basename(to) === "rosstalk-settings.json",
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), (err: Error) => {
          assert.match(err.message, /every file it had replaced was put back/);
          assert.doesNotMatch(err.message, /could not be put back/);
          return true;
        });
      },
    );
    assert.equal(await read("rosstalk-settings.json"), PRIOR);
  });
});

describe("a restore whose rename lands and then fails", () => {
  // The rename is in place, then the directory flush throws EIO: the file holds
  // the backup's bytes and the restore was told it failed.
  const PRIOR = '{ "simulate":false }  \n';
  const COLORS = '[ "#00ff00" ]\n';
  const BUNDLE = snapshotOf({ "rosstalk-settings.json": { simulate: true }, "saved-colors.json": ["#ff0000"] });

  beforeEach(async () => {
    await fsp.writeFile(at("rosstalk-settings.json"), PRIOR, "utf8");
    await fsp.writeFile(at("saved-colors.json"), COLORS, "utf8");
  });

  it("puts that file back too, not only the ones before it", async () => {
    let renames = 0;
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json" && ++renames === 1,
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), /every file it had replaced was put back/);
      },
      { landed: true },
    );
    assert.equal(await read("saved-colors.json"), COLORS, "the file whose flush failed was left holding the backup's version");
    assert.equal(await read("rosstalk-settings.json"), PRIOR);
  });

  it("names it by what it holds when putting it back fails the same way", async () => {
    // Every rename onto it lands and then fails: the put-back lands too.
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json",
      async () => {
        await assert.rejects(
          () => configSnapshot.apply(BUNDLE),
          (err: Error) => {
            assert.doesNotMatch(err.message, /hold the backup's version/, "a file holding its own bytes again was said to hold the backup's");
            assert.match(err.message, /put back, but the disk did not confirm the write: saved-colors\.json \(EIO\)/);
            return true;
          },
        );
      },
      { landed: true },
    );
    assert.equal(await read("saved-colors.json"), COLORS);
  });

  it("leaves a file another writer changed meanwhile as that writer left it, and names it", async () => {
    const OPERATOR = '{"simulate":false,"saved":"meanwhile"}';
    await failRenames(
      (to) => {
        if (path.basename(to) !== "saved-colors.json") return false;
        // rosstalk-settings.json is in place; a save lands on it before the rollback.
        writeFileSync(at("rosstalk-settings.json"), OPERATOR);
        return true;
      },
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), /changed by something else while the restore ran, and are left as that change made them: rosstalk-settings\.json/);
      },
    );
    assert.equal(await read("rosstalk-settings.json"), OPERATOR, "the rollback wrote the prior bytes over a save made while it ran");
  });
});

describe("a restore's images", () => {
  // A real one-pixel PNG, so the content check passes, under its content name.
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const NAME = `${crypto.createHash("sha256").update(PNG).digest("hex").slice(0, 16)}.png`;
  const images = (dir: string) => fsp.readdir(at(dir)).catch(() => [] as string[]);

  afterEach(async () => {
    await fsp.rm(at("branding-images"), { recursive: true, force: true });
  });

  it("are staged with the files: a later failure leaves no image and no scratch", async () => {
    await fsp.writeFile(at("rosstalk-settings.json"), "{}", "utf8");
    const bundle = { ...snapshotOf({ "rosstalk-settings.json": { simulate: true } }), images: { [`branding-images/${NAME}`]: PNG.toString("base64") } };
    await failRenames(
      (to) => path.basename(to) === NAME,
      async () => {
        await assert.rejects(() => configSnapshot.apply(bundle), /rolled back/);
      },
    );
    assert.equal(await read("rosstalk-settings.json"), "{}");
    assert.deepEqual(await images("branding-images"), [], "an image or its scratch was left behind");
  });

  it("does not write one already in place with the same bytes", async () => {
    // A recalled snapshot names mostly images already here: staging each anew
    // needed free disk for all of them at once, on a card that may be near full.
    await fsp.mkdir(at("branding-images"), { recursive: true });
    await fsp.writeFile(at(`branding-images/${NAME}`), PNG);
    const bundle = { ...snapshotOf({ "rosstalk-settings.json": { simulate: true } }), images: { [`branding-images/${NAME}`]: PNG.toString("base64") } };
    await tearing(
      (f) => path.basename(f).startsWith(`.${NAME}`),
      () => failRenames((to) => path.basename(to) === NAME, async () => {
        await configSnapshot.apply(bundle);
      }),
    );
    assert.deepEqual(JSON.parse(await read("rosstalk-settings.json")), { simulate: true });
    assert.deepEqual(await images("branding-images"), [NAME]);
  });

  it("refuses one whose extension is a prototype member, writing nothing", async () => {
    // The guard restoreImage's MIME_BY_EXT lookup used to carry, now held by the
    // restore check alone (storedImageProblem).
    const bundle = { ...snapshotOf({}), images: { "branding-images/0123456789abcdef.constructor": PNG.toString("base64") } };
    await assert.rejects(() => configSnapshot.apply(bundle), /not the name of a stored image/);
    assert.deepEqual(await images("branding-images"), []);
  });
});

describe("a restore's id floors and ids", () => {
  const writtenFloors = async () => (JSON.parse(await read("settings.json")) as { idFloors?: Record<string, unknown> }).idFloors ?? {};

  for (const [label, floor] of [
    ["1e300", 1e300],
    ["2^53 - 1", Number.MAX_SAFE_INTEGER],
    ["a fraction", 2.5],
  ] as const) {
    it(`does not write a view floor of ${label}`, async (t) => {
      const heard = recordConsole(t);
      await configSnapshot.apply(snapshotOf({ "settings.json": { appName: "R", idFloors: { view: floor } } }));
      const view = (await writtenFloors()).view;
      // Dropped to what the bundle itself supports: the first view, 1.
      assert.equal(view, 1, `a floor of ${label} was restored as ${String(view)}: the second Add view would hang`);
      assert.ok(heard.text("warn").some((l) => l.includes("[config-snapshot]") && l.includes("view")), "the dropped floor was not said");
    });
  }

  it("keeps an ordinary floor", async () => {
    await configSnapshot.apply(snapshotOf({ "settings.json": { appName: "R", idFloors: { view: 40 } } }));
    assert.equal((await writtenFloors()).view, 40);
  });

  it("leaves out a view whose id number is past what the allocator can count", async () => {
    const views = [
      { id: "view-9007199254740993", name: "Huge", kind: "custom" },
      { id: "view-3", name: "Fine", kind: "custom" },
    ];
    await configSnapshot.apply(snapshotOf({ "views.json": views }));
    const ids = (JSON.parse(await read("views.json")) as { id: string }[]).map((v) => v.id);
    assert.deepEqual(ids, ["view-3"], "a view id near 2^53 was restored: the second Add view would hang");
  });

  it("does not raise the view floor from a view it left out for its number", async () => {
    // 993, not 992: parseInt rounds this one to 2^53 and the old code returns; from
    // 992 the old floor computation itself spins inside apply().
    const views = [{ id: "view-9007199254740993", name: "Huge", kind: "custom" }, { id: "view-3", name: "Fine", kind: "custom" }];
    await configSnapshot.apply(snapshotOf({ "settings.json": { appName: "R" }, "views.json": views }));
    const view = (await writtenFloors()).view;
    assert.equal(view, 4, `the view floor was raised to ${String(view)} by a view the restore left out`);
  });

  it("refuses a legacy display whose id number is past what the allocator can count", async () => {
    await assert.rejects(
      () => configSnapshot.apply(snapshotOf({ "settings.json": { appName: "R", displays: [{ id: "display-9007199254740993", name: "Huge" }] } })),
      /legacy display 1's id is numbered past/,
    );
  });

  it("refuses a screen whose id number is past what the allocator can count", async () => {
    await assert.rejects(
      () => configSnapshot.apply(snapshotOf({ "settings.json": { appName: "R", outputs: [{ id: "display-9007199254740993", name: "Huge" }] } })),
      /screen "Huge"'s id/,
    );
  });
});

describe("the saved snapshots list", () => {
  it("lists the readable ones and says which it skipped, never throwing", async (t) => {
    const heard = recordConsole(t);
    const saved = await configSnapshot.save("Real");
    assert.ok(saved);
    await fsp.writeFile(path.join(TMP, "snapshots", "empty-1.json"), "{}", "utf8");
    await fsp.writeFile(path.join(TMP, "snapshots", "empty-2.json"), "{}", "utf8");
    await fsp.writeFile(path.join(TMP, "snapshots", "garbled.json"), "not json", "utf8");
    const list = await configSnapshot.list();
    assert.deepEqual(list.map((m) => m.name), ["Real"]);
    for (const f of ["empty-1.json", "empty-2.json", "garbled.json"]) {
      assert.ok(heard.text("warn").some((l) => l.startsWith("[config-snapshot]") && l.includes(f)), `${f} was skipped without a line`);
    }
    // Said once per file, not on every page load.
    const before = heard.text("warn").length;
    await configSnapshot.list();
    assert.equal(heard.text("warn").length, before, "the same skipped file was said again on the next list");
    // Never deleted: they are the operator's to look at.
    assert.equal(await exists("snapshots/garbled.json"), true);
  });
});

describe("screen bindings in a restore", () => {
  const devices = [{ id: "dev-1", token: "", outputId: "display-2", label: "Lobby", macs: [] }];

  it("says so when a bundle's bindings are not restored because it carries no settings.json", async (t) => {
    const heard = recordConsole(t);
    const applied = await configSnapshot.apply(snapshotOf({ "kiosk-devices.json": devices, "rosstalk-settings.json": { simulate: true } }));
    assert.ok(!applied.includes("kiosk-devices.json"));
    const lines = heard.text("warn");
    assert.ok(
      lines.some((l) => l.startsWith("[config-snapshot]") && l.includes("kiosk-devices.json") && l.includes("settings.json")),
      `the dropped bindings were not said: ${lines.join(" | ")}`,
    );
  });

  it("says so when the config names no server id to bind them to", async (t) => {
    const heard = recordConsole(t);
    await configSnapshot.apply(snapshotOf({ "settings.json": { appName: "R" }, "kiosk-devices.json": devices }));
    const lines = heard.text("warn");
    assert.ok(
      lines.some((l) => l.startsWith("[config-snapshot]") && l.includes("kiosk-devices.json") && l.includes("not restored")),
      `the dropped bindings were not said: ${lines.join(" | ")}`,
    );
  });

  it("names released screens and the server id only once the restore has landed", async (t) => {
    const heard = recordConsole(t);
    await fsp.writeFile(at("settings.json"), JSON.stringify({ serverId: "11111111-1111-4111-8111-111111111111" }), "utf8");
    await fsp.writeFile(at("kiosk-devices.json"), JSON.stringify(devices), "utf8");
    const bundle = snapshotOf({ "settings.json": { appName: "R", serverId: "22222222-2222-4222-8222-222222222222" }, "saved-colors.json": ["#ff0000"] });
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json",
      async () => {
        await assert.rejects(() => configSnapshot.apply(bundle), /rolled back/);
      },
    );
    const lines = () => heard.text("warn", "error", "log");
    const said = (what: RegExp) => lines().some((l) => l.startsWith("[config-snapshot]") && what.test(l));
    assert.ok(!said(/released dev-1/), "a rolled-back restore said it released a screen it left bound");
    assert.ok(!said(/kept this server's id/), "a rolled-back restore said what it did with the server id");
    // And a restore that lands still says both.
    await configSnapshot.apply(bundle);
    assert.ok(said(/released dev-1/) && said(/kept this server's id/), `a landed restore did not say so: ${lines().join(" | ")}`);
  });
});

describe("restores and backups at the same time", () => {
  const gate = () => {
    let open!: () => void;
    const shut = new Promise<void>((r) => (open = r));
    return { shut, open };
  };
  const settle = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "settled", () => "settled"), new Promise((r) => setTimeout(() => r("pending"), ms))]);
  const BUNDLE = snapshotOf({ "settings.json": { appName: "Restored" } });

  it("refuses a second restore while one is landing, with 409", async () => {
    const first = configSnapshot.apply(BUNDLE);
    const second = configSnapshot.apply(snapshotOf({ "settings.json": { appName: "Second" } }));
    await assert.rejects(second, (err: Error & { status?: number }) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /Another config restore is landing; nothing was changed/);
      return true;
    });
    await first;
    assert.equal(JSON.parse(await read("settings.json")).appName, "Restored");
  });

  it("refuses a backup while a restore is landing, with 409", async (t) => {
    const { secretsStore } = await import("./secrets.js");
    const held = gate();
    const real = secretsStore.restoreRefusal.bind(secretsStore);
    t.mock.method(secretsStore, "restoreRefusal", async () => {
      await held.shut;
      return real();
    });
    const restoring = configSnapshot.apply(BUNDLE);
    await assert.rejects(configSnapshot.build(), (err: Error & { status?: number }) => err.status === 409 && /while a config restore is landing/.test(err.message));
    held.open();
    await restoring;
  });

  it("lets a backup that is reading finish before it writes", async (t) => {
    await fsp.writeFile(at("settings.json"), JSON.stringify({ appName: "Before" }), "utf8");
    const held = gate();
    const svc = configSnapshot as unknown as { buildNow: (name?: string) => Promise<unknown> };
    const real = svc.buildNow.bind(configSnapshot);
    t.mock.method(svc, "buildNow", async (name?: string) => {
      await held.shut;
      return real(name);
    });
    const backup = configSnapshot.build();
    const restoring = configSnapshot.apply(BUNDLE);
    assert.equal(await settle(restoring, 150), "pending", "the restore landed while a backup was reading the files");
    assert.equal(JSON.parse(await read("settings.json")).appName, "Before");
    held.open();
    const b = await backup;
    await restoring;
    assert.equal((b.files["settings.json"] as { appName?: string }).appName, "Before", "the backup read a file the restore had written");
  });

  it("refuses, with 409 and before pausing anything, while a backup is being written, however long it takes", async (t) => {
    const { settingsStore } = await import("./settings-store.js");
    await settingsStore.patch({ backupSchedule: { enabled: false, intervalDays: 7, keep: 10, includeArchive: false, destination: "" } });
    // A destination whose write never returns (a hard-mounted share, a slow stick): held until opened.
    const held = gate();
    let reached!: () => void;
    const writing = new Promise<void>((r) => (reached = r));
    const svc = configSnapshot as unknown as { buildNow: (name?: string) => Promise<unknown> };
    const real = svc.buildNow.bind(configSnapshot);
    t.mock.method(svc, "buildNow", async (name?: string) => {
      const b = await real(name);
      reached();
      await held.shut;
      return b;
    });
    const pausedPoller = t.mock.method(livePoller, "pause");
    const run = backupScheduler.runNow();
    try {
      await writing;
      const restoring = configSnapshot.apply(BUNDLE);
      assert.equal(await settle(restoring, 500), "settled", "the restore waited on a backup whose write never returns");
      await assert.rejects(restoring, (err: Error & { status?: number }) => err.status === 409 && /A backup is being written.*check the backup destination, or restart the server/.test(err.message));
      assert.equal(pausedPoller.mock.callCount(), 0, "the restore paused the live poller before refusing");
    } finally {
      held.open();
      await run;
    }
    // Nothing was left held: the same restore lands once the backup is done.
    await configSnapshot.apply(BUNDLE);
    assert.equal(JSON.parse(await read("settings.json")).appName, "Restored");
    await fsp.rm(at("backups"), { recursive: true, force: true });
  });

  it("refuses Back up now while the scheduler is held, saving nothing, even where the destination fails before a backup is built", async () => {
    const { settingsStore } = await import("./settings-store.js");
    // A destination beneath a regular file cannot be created, so the run fails before build() could refuse it.
    await fsp.writeFile(at("not-a-dir"), "", "utf8");
    await settingsStore.patch({ backupSchedule: { enabled: false, intervalDays: 7, keep: 10, includeArchive: false, destination: at("not-a-dir/backups") } });
    const before = await read("settings.json");
    const resume = backupScheduler.pause();
    try {
      await assert.rejects(backupScheduler.runNow(), (err: Error & { status?: number }) => err.status === 409, "Back up now ran while the scheduler was held");
    } finally {
      resume();
      await fsp.rm(at("not-a-dir"), { force: true });
    }
    assert.equal(await read("settings.json"), before, "Back up now saved its lastError into settings.json while a restore held the scheduler");
  });
});

describe("automatic backups after a restore that did not land", () => {
  // A restore holds the backup scheduler while it works and resumes it when it does
  // not land. A resume that went missing would stop scheduled backups until a restart,
  // with every other test green: a held scheduler answers Back up now with 409.
  const BUNDLE = snapshotOf({ "settings.json": { appName: "Restored" }, "saved-colors.json": ["#ff0000"] });

  async function backupRuns() {
    const { settingsStore } = await import("./settings-store.js");
    await settingsStore.patch({ backupSchedule: { enabled: false, intervalDays: 7, keep: 10, includeArchive: false, destination: at("backups") } });
    try {
      await backupScheduler.runNow();
    } finally {
      await fsp.rm(at("backups"), { recursive: true, force: true });
    }
  }

  it("are not held once a rolled-back restore is over", async (t) => {
    recordConsole(t);
    await failRenames(
      (to) => path.basename(to) === "saved-colors.json",
      async () => {
        await assert.rejects(() => configSnapshot.apply(BUNDLE), (err: Error & { status?: number }) => err.status === 503);
      },
    );
    await assert.doesNotReject(backupRuns(), "Back up now is refused after a rolled-back restore: the scheduler was never resumed");
  });

  it("are not held once a restore is refused for a writer that could not be paused", async (t) => {
    recordConsole(t);
    t.mock.method(livePoller, "pause", async () => {
      throw new Error("it would not stop");
    });
    await assert.rejects(() => configSnapshot.apply(BUNDLE), /could not be paused/);
    await assert.doesNotReject(backupRuns(), "Back up now is refused after a refused restore: the scheduler was never resumed");
  });
});
