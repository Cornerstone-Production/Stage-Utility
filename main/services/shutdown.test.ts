// The way out writes what the raw archive still holds. Run for real: a child
// process (fixtures/shutdown-child.ts) holds rows behind a merge that never
// finishes and registers the shutdown server.ts registers (exitOnSignals);
// this sends it SIGTERM and reads the disk after it has exited. exit-paths.test.ts
// holds server.ts to calling exitOnSignals.
//
// The write limits are the real ones in every case: a child may shorten only
// the wait for the merge to let go (exitLimits.holdWaitMs), so a way out that
// stops waiting while rows are still landing fails here on the rows on disk.

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { exitLimits, sampleArchive } from "./archive/sample-archive.js";
import { EXIT_BOUND_MS, wayLimits } from "./shutdown.js";
import { launchctlStub } from "./fixtures/launchctl-stub.js";
import { DAEMON_LABEL } from "./update/launchd-label.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(HERE, "..", "..", "node_modules", "tsx", "dist", "loader.mjs");

interface Exited {
  code: number | null;
  out: string;
  /** From SIGTERM to the exit. */
  ms: number;
  /** The attendance values on disk after the exit, sorted. */
  values: string[];
  /** The child's data dir, removed when the test ends. */
  data: string;
  /** Lines in the file the way out keeps unwritten rows in (archive-exit-rows.jsonl). */
  kept: number;
}

/** Run the child with `env`, send it `signal` once it is READY (and each of `then` that many ms after), and read the disk after it exits. */
async function sigterm(t: TestContext, env: Record<string, string>, signal: NodeJS.Signals = "SIGTERM", then: [NodeJS.Signals, number][] = []): Promise<Exited> {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["--import", TSX, path.join(HERE, "fixtures", "shutdown-child.ts")], {
    // A git install: no launchd job to kick when the restart path exits.
    env: { ...process.env, STAGE_UTILITY_DATA: data, HOME: path.join(data, "home"), STAGE_UTILITY_INSTALL_KIND: "git", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Only this child, and only if it is still running when the test ends.
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let out = "";
  child.stdout.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr.on("data", (b: Buffer) => (out += b.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", () => out.includes("READY") && resolve());
    void exited.then(() => reject(new Error(`the child exited before it was ready:\n${out}`)));
  });
  await ready;
  const sent = Date.now();
  child.kill(signal);
  for (const [next, ms] of then) setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill(next), ms);
  // Well past the way out's bound, it is taken as hung, as a supervisor would.
  const code = await Promise.race([exited, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 30_000).unref())]);
  assert.notEqual(code, "hung", `still running 30 s after ${signal}:\n${out}`);
  const ms = Date.now() - sent;
  const keptFile = path.join(data, "archive-exit-rows.jsonl");
  const kept = fs.existsSync(keptFile) ? fs.readFileSync(keptFile, "utf8").split("\n").filter(Boolean).length : 0;
  return { code: code as number | null, out, ms, values: attendanceOnDisk(data), data, kept };
}

/** The attendance values in the child's service folder, sorted. */
function attendanceOnDisk(data: string): string[] {
  const dir = path.join(data, "archive", fs.readdirSync(path.join(data, "archive")).find((n) => n.startsWith("2026-12-20"))!);
  return fs
    .readdirSync(dir)
    .filter((n) => n.startsWith("attendance"))
    .sort()
    .flatMap((n) => fs.readFileSync(path.join(dir, n), "utf8").trim().split("\n").slice(1))
    .map((line) => line.split(",")[1]!)
    .sort(); // held rows written beside the file being replaced are in a file of their own
}

describe("SIGTERM", { concurrency: true, timeout: 120_000 }, () => {
  test("writes the rows a merge stuck replacing a file held before the process exits", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD_WAIT_MS: "200" });
    assert.deepEqual(r.values, ["1", "2", "3", "4"], `the rows held at exit are not all on disk:\n${r.out}`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /shutdown complete/, r.out);
  });

  // A slow card: each append takes 2.5 s, so three held rows take 7.5 s, past
  // the 3 s the way out once gave every write in all.
  test("on a slow disk, writes every held row while they keep landing, and says so", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "2500" });
    assert.deepEqual(r.values, ["1", "2", "3", "4"], `held rows lost on a slow disk:\n${r.out}`);
    assert.doesNotMatch(r.out, /may be lost|not confirmed/, r.out);
    assert.match(r.out, /\[archive\] on the way out: wrote 3 row\(s\) recorded while a merge or import held 1 folder\(s\), in \d+(\.\d)? s\./, r.out);
    assert.equal(r.code, 0, r.out);
  });

  // A row recorded once the held rows are under way, on a slow disk that
  // answers: waited for, not kept, and exit 0. The way out once stopped at the
  // queues it began with and said the disk had refused the late row.
  test("on a slow disk, a row recorded during the way out is written too, and it exits 0", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "400", CHILD_HOLD_WAIT_MS: "200", CHILD_LATE_MS: "500" });
    assert.deepEqual([r.values, r.kept], [["1", "2", "3", "4", "5"], 0], r.out);
    assert.doesNotMatch(r.out, /refused|not confirmed/, r.out);
    assert.equal(r.code, 0, r.out);
  });

  // A disk that never answers: the way out ends within its bound, says which
  // rows did not land and where, and exits 1 so a supervisor's log shows it.
  test("on a disk that does not answer, exits non-zero within its bound, naming the rows not written", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "never", CHILD_HOLD_WAIT_MS: "200" });
    assert.deepEqual(r.values, ["1"], r.out);
    assert.match(
      r.out,
      /\[archive\] on the way out: wrote 0 of 3 row\(s\) recorded while a merge or import held 1 folder\(s\); the other 3 were not confirmed written after \d+(\.\d)? s with no progress: 2026-12-20_shutdown-child \(3\)\./,
      r.out,
    );
    assert.equal(r.code, 1, r.out);
    assert.ok(r.ms < 16_000, `the way out took ${r.ms} ms:\n${r.out}`);

    // Kept beside the archive, and written on the next start, on a disk that answers.
    assert.match(r.out, /\[archive\] on the way out: keeping the 3 row\(s\) not confirmed written in archive-exit-rows\.jsonl, to be written on the next start\./, r.out);
    const kept = path.join(r.data, "archive-exit-rows.jsonl");
    assert.equal(fs.readFileSync(kept, "utf8").trim().split("\n").length, 3, `the rows were not kept:\n${r.out}`);
    const lines: string[] = [];
    const log = t.mock.method(console, "log", (...a: unknown[]) => void lines.push(a.join(" ")));
    const savedData = process.env.STAGE_UTILITY_DATA;
    process.env.STAGE_UTILITY_DATA = r.data;
    try {
      const recovered = await sampleArchive.recoverExitRows();
      await sampleArchive.flush();
      assert.deepEqual([recovered.recovered, recovered.alreadyOnDisk, recovered.failed], [3, 0, 0]);
    } finally {
      if (savedData === undefined) delete process.env.STAGE_UTILITY_DATA;
      else process.env.STAGE_UTILITY_DATA = savedData;
      log.mock.restore();
    }
    assert.deepEqual(attendanceOnDisk(r.data), ["1", "2", "3", "4"], "the kept rows were not written on the next start");
    assert.ok(!fs.existsSync(kept), "the file was left after its rows were written");
    assert.match(lines.join("\n"), /\[archive\] recovered 3 row\(s\) left from the last shutdown\./);
  });
});

describe("the way out", { concurrency: true, timeout: 120_000 }, () => {
  test("its steps' bounds add up to no more than EXIT_BOUND_MS", () => {
    assert.ok(exitLimits.writeBudgetMs <= wayLimits.stopByMs, "the archive's budget runs past the wait for stop()");
    assert.ok(wayLimits.stopByMs + wayLimits.baptismSaveMs <= EXIT_BOUND_MS, "the steps run past EXIT_BOUND_MS");
    assert.ok(EXIT_BOUND_MS + 1_200 < 18_000, "the way out plus exitForRestart's longest delay is not under launchd's 20 s less 2");
  });

  // A stop() that never returns once meant no [archive] line at all, and a
  // supervisor's SIGKILL then lost every held row.
  test("writes the held rows while stop() never returns, names it, and exits within its bound", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_STOP: "hang", CHILD_HOLD_WAIT_MS: "200" });
    assert.deepEqual(r.values, ["1", "2", "3", "4"], `held rows lost behind a stop() that hung:\n${r.out}`);
    assert.match(r.out, /\[server\] stopping the services did not finish within \d+(\.\d)? s; exiting without it/, r.out);
    assert.match(r.out, /\[server\] shutdown complete in \d+(\.\d)? s; not finished: stopping the services/, r.out);
    assert.equal(r.code, 0, r.out);
    assert.ok(r.ms < EXIT_BOUND_MS + 500, `the way out took ${r.ms} ms:\n${r.out}`);
  });

  test("writes the held rows when stop() throws, names it, and exits", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_STOP: "throw", CHILD_HOLD_WAIT_MS: "200" });
    assert.deepEqual(r.values, ["1", "2", "3", "4"], `held rows lost behind a stop() that threw:\n${r.out}`);
    assert.match(r.out, /\[server\] stopping the services failed on the way out: Error: a stop that fails on purpose/, r.out);
    assert.doesNotMatch(r.out, /uncaught exception|unhandled rejection/i, r.out);
    assert.match(r.out, /\[server\] shutdown complete in \d+(\.\d)? s; not finished: stopping the services/, r.out);
    assert.equal(r.code, 0, r.out);
  });

  // The updater's restart, an operator's restart and a config restore leave
  // through exitForRestart: the same way out, the same slow disk.
  test("a restart stops the services and writes every held row on a slow disk before it exits", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "2500", CHILD_EXIT: "restart", CHILD_HOLD_WAIT_MS: "200" }, "SIGUSR2");
    assert.deepEqual(r.values, ["1", "2", "3", "4"], `held rows lost on a restart:\n${r.out}`);
    assert.match(r.out, /STOP CALLED/, `a restart did not stop the services:\n${r.out}`);
    assert.match(r.out, /\[archive\] on the way out: wrote 3 row\(s\) recorded while a merge or import held 1 folder\(s\)/, r.out);
    assert.equal(r.code, 0, r.out);
  });

  // On launchd a restart is kicked back up by a helper it spawns. The kick once
  // fired 2 s after the restart began, while this slow way out still ran, and
  // `kickstart -p` leaves a running job alone: the respawn fell to KeepAlive,
  // which launchd can park. A one-line macOS install, with a stand-in launchctl.
  test("a restart on launchd is kicked once, after its slow way out has ended", { skip: process.platform === "darwin" ? false : "launchd is macOS's" }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kick-after-exit-"));
    const stub = launchctlStub(dir);
    const helperPid = path.join(dir, "helper-pid");
    // Registered first, so it runs first: it waits for the kick before it removes the stand-in.
    t.after(() => {
      if (fs.existsSync(helperPid)) stub.helper(Number(fs.readFileSync(helperPid, "utf8")));
      return stub.dispose();
    });
    const env = stub.env({ ...process.env, STAGE_UTILITY_INSTALL_KIND: "tarball", XPC_SERVICE_NAME: DAEMON_LABEL });
    const r = await sigterm(
      t,
      {
        CHILD_HOLD: "open",
        CHILD_APPEND_MS: "2500",
        CHILD_EXIT: "restart",
        CHILD_HOLD_WAIT_MS: "200",
        PATH: env.PATH!,
        STAGE_UTILITY_INSTALL_KIND: "tarball",
        XPC_SERVICE_NAME: DAEMON_LABEL,
        CHILD_LAUNCHCTL: stub.launchctl,
        CHILD_HELPER_PID_FILE: helperPid,
      },
      "SIGUSR2",
    );
    const exitedAt = Date.now();
    assert.equal(r.code, 0, r.out);
    assert.ok(r.ms > 5_000, `the way out took ${r.ms} ms, too short to tell a kick on a clock from one after the exit:\n${r.out}`);
    const [call] = await stub.waitForCalls(1, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(stub.calls().length, 1, JSON.stringify(stub.calls()));
    assert.ok(call.at >= exitedAt + 1_500, `kicked ${exitedAt - call.at} ms before the server's exit was seen, not after it and the 2 s pause:\n${r.out}`);
    assert.equal(call.alive, false);
    assert.equal(call.args, `kickstart -p gui/${process.getuid!()}/${DAEMON_LABEL}`);
    assert.match(fs.readFileSync(path.join(r.data, "server.log"), "utf8"), /\t\[relaunch\] the server \(pid \d+\) exited within \d+ s; kickstarting job /);
  });

  // A throw in the archive's own way out once skipped keeping the rows, and a
  // stop then never exited (a supervisor's SIGKILL after 90 s) while a restart
  // exited 0 with three held rows neither on disk nor kept. A listener that
  // throws no longer stops the writes, so its rows land; a settle that throws
  // writes nothing, so its rows are kept. Either way it is said and exits 1.
  for (const [how, signal, extra, code] of [
    ["a stop", "SIGTERM", {}, 1],
    // A restart exits as it was asked whatever the way out found: nothing in
    // the repo shows every service manager relaunching after a self-exit of 1.
    ["a restart", "SIGUSR2", { CHILD_EXIT: "restart" }, 0],
  ] as const) {
    test(`${how}: a reader's listener that throws on the way out is said, every row lands, and it exits ${code}`, async (t) => {
      const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_HOLD_WAIT_MS: "200", CHILD_BREAK: "listener", ...extra }, signal);
      assert.deepEqual([r.values, r.kept], [["1", "2", "3", "4"], 0], r.out);
      assert.match(r.out, /\[archive\] 2026-12-20_shutdown-child: telling a reader that rows a hold kept back were written failed: a listener that fails on purpose/, r.out);
      assert.match(r.out, new RegExp(`\\[server\\] exiting ${code}: a step of the archive's way out failed, as the \\[archive\\] lines above say`), r.out);
      assert.equal(r.code, code, r.out);
      assert.ok(r.ms < EXIT_BOUND_MS + 1_200, `the way out took ${r.ms} ms:\n${r.out}`);
    });

    test(`${how}: a settleForExit that throws keeps every row not on disk, is said, and exits ${code}`, async (t) => {
      const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_BREAK: "settle", ...extra }, signal);
      assert.deepEqual([r.values, r.kept], [["1"], 3], r.out);
      assert.match(r.out, /\[archive\] on the way out: writing the rows failed: Error: a settle that fails on purpose/, r.out);
      assert.match(
        r.out,
        new RegExp(`\\[server\\] exiting ${code}: 3 recorded row\\(s\\) were not confirmed written; kept for the next start; a step of the archive's way out failed, as the \\[archive\\] lines above say`),
        r.out,
      );
      assert.equal(r.code, code, r.out);
      assert.ok(r.ms < EXIT_BOUND_MS + 1_200, `the way out took ${r.ms} ms:\n${r.out}`);
    });
  }

  test("a crash writes every held row on a slow disk before it exits 1", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "2500", CHILD_EXIT: "crash", CHILD_HOLD_WAIT_MS: "200" }, "SIGUSR2");
    assert.deepEqual(r.values, ["1", "2", "3", "4"], `held rows lost on a crash:\n${r.out}`);
    assert.match(r.out, /\[server\] uncaught exception/, r.out);
    assert.match(r.out, /\[archive\] on the way out: wrote 3 row\(s\) recorded while a merge or import held 1 folder\(s\)/, r.out);
    assert.equal(r.code, 1, r.out);
  });

  // Two exits sharing one way out once exited with whichever ran first: a
  // crash during a stop's way out exited 0, and a crash loop's backoff never saw it.
  // A restart on a disk that does not answer: it exits 0 as asked, the rows
  // are kept for the next start, and the same line as a stop's says so.
  test("a restart on a disk that does not answer keeps the rows, says so, and still exits 0", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "never", CHILD_HOLD_WAIT_MS: "200", CHILD_EXIT: "restart" }, "SIGUSR2");
    assert.deepEqual([r.values, r.kept], [["1"], 3], r.out);
    assert.match(r.out, /\[server\] exiting 0: 3 recorded row\(s\) were not confirmed written; kept for the next start/, r.out);
    assert.equal(r.code, 0, r.out);
  });

  // A stop arriving during a restart's way out makes it a stop: on a disk that
  // does not answer, it exits 1, whichever of the two exits runs first.
  test("a SIGTERM during a restart's way out on a disk that does not answer exits 1", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "never", CHILD_HOLD_WAIT_MS: "200", CHILD_EXIT: "restart" }, "SIGUSR2", [["SIGTERM", 1_000]]);
    assert.deepEqual([r.values, r.kept], [["1"], 3], r.out);
    assert.equal((r.out.match(/STOP CALLED/g) ?? []).length, 1, `two ways out ran:\n${r.out}`);
    assert.match(r.out, /\[server\] exiting 1: 3 recorded row\(s\) were not confirmed written; kept for the next start/, r.out);
    assert.equal(r.code, 1, r.out);
  });

  // wayOut() rejecting (here its last line throws) still exits: a restart with
  // the code it asked for, a stop with 1.
  for (const [how, signal, extra, code] of [
    ["a stop", "SIGTERM", {}, 1],
    ["a restart", "SIGUSR2", { CHILD_EXIT: "restart" }, 0],
  ] as const) {
    test(`${how} whose way out rejects says so and exits ${code}`, async (t) => {
      const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_HOLD_WAIT_MS: "200", CHILD_BREAK: "wayout", ...extra }, signal);
      assert.match(r.out, new RegExp(`\\[server\\] the way out failed: Error: a way out that fails on purpose[\\s\\S]*; exiting ${code}`), r.out);
      assert.equal(r.code, code, r.out);
    });
  }

  // The other order: a stop asks 0, and must not lower a crash's 1 that came first.
  test("a SIGTERM during a crash's way out joins it, and it still exits 1", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "2500", CHILD_EXIT: "crash", CHILD_HOLD_WAIT_MS: "200" }, "SIGUSR2", [["SIGTERM", 1_000]]);
    assert.deepEqual(r.values, ["1", "2", "3", "4"], r.out);
    assert.equal((r.out.match(/STOP CALLED/g) ?? []).length, 1, `two ways out ran:\n${r.out}`);
    assert.equal(r.code, 1, r.out);
  });

  test("a crash during a stop's way out joins it and exits 1", async (t) => {
    const r = await sigterm(t, { CHILD_HOLD: "open", CHILD_APPEND_MS: "2500", CHILD_EXIT: "crash", CHILD_HOLD_WAIT_MS: "200" }, "SIGTERM", [["SIGUSR2", 1_000]]);
    assert.deepEqual(r.values, ["1", "2", "3", "4"], r.out);
    assert.match(r.out, /\[server\] uncaught exception/, r.out);
    assert.equal((r.out.match(/STOP CALLED/g) ?? []).length, 1, `two ways out ran:\n${r.out}`);
    assert.equal(r.code, 1, r.out);
  });
});
