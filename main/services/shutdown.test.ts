// The way out writes what the raw archive still holds. Run for real: a child
// process (fixtures/shutdown-child.ts) holds rows behind a merge that never
// finishes and registers the shutdown server.ts registers (exitOnSignals);
// this sends it SIGTERM and reads the disk after it has exited. exit-paths.test.ts
// holds server.ts to calling exitOnSignals.

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(HERE, "..", "..", "node_modules", "tsx", "dist", "loader.mjs");

test("SIGTERM writes the rows a stuck merge held before the process exits", { timeout: 60_000 }, async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["--import", TSX, path.join(HERE, "fixtures", "shutdown-child.ts")], {
    env: { ...process.env, STAGE_UTILITY_DATA: data, HOME: path.join(data, "home") },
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
  child.kill("SIGTERM");
  assert.equal(await exited, 0, out);
  assert.match(out, /shutdown complete/, out);

  const dir = path.join(data, "archive", fs.readdirSync(path.join(data, "archive")).find((n) => n.startsWith("2026-12-20"))!);
  const values = fs
    .readdirSync(dir)
    .filter((n) => n.startsWith("attendance"))
    .sort()
    .flatMap((n) => fs.readFileSync(path.join(dir, n), "utf8").trim().split("\n").slice(1))
    .map((line) => line.split(",")[1])
    .sort(); // the held rows are in a file of their own beside attendance.csv
  assert.deepEqual(values, ["1", "2", "3", "4"], `the rows held at exit are not all on disk:\n${out}`);
});
