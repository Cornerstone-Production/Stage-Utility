// What run.ts refuses or cleans up, run for real.
//
//   - a flag with nothing after it is an error naming the flag, not a TypeError
//   - a build older than the source it is made from is named stale
//   - the seeded patch sheet is stamped with the run's anchor, not the wall clock
//   - the server a run started dies with the run on SIGTERM and SIGINT, by its own pid
//   - run() refuses a stale build before it starts a server, and startServer hands
//     the server it spawned to guardChild (the two calls, not only the functions)
//
// Each was proved red against the code before the fix: parseArgs(["--only"])
// threw "Cannot read properties of undefined"; staleBuild had no equivalent, so a
// build older than renderer/ passed; seedPatch posted new Date(); and a SIGTERM to
// the run left its child running (the test then killed it by pid).
//
// Not covered here: a real screenshot run (a built app, a real server, a browser), which
// is driven by hand with `npm run docs:screenshots` on an empty data dir and a free port.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs, staleBuild } from "./lib/preflight.ts";
import { run, type RunDeps } from "./run.ts";
import { startServer, type StartDeps } from "./lib/server.ts";
import { seedPatch } from "./seed/patch.ts";
import { scratchDir } from "../../main/services/fixtures/scratch-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("parseArgs", () => {
  it("reads every flag", () => {
    const a = parseArgs(["--only", "a,b", "--port", "9001", "--serve", "--data", "/x/y"]);
    assert.deepEqual([a.only, a.port, a.serve, a.data], [["a", "b"], 9001, true, "/x/y"]);
  });

  it("names the flag that has no value, at the end or before another flag", () => {
    for (const flag of ["--only", "--port", "--data", "--out"]) {
      assert.throws(() => parseArgs([flag]), new RegExp(`^Error: ${flag} needs a value$`));
      assert.throws(() => parseArgs([flag, "--serve"]), new RegExp(`^Error: ${flag} needs a value$`));
    }
  });

  it("refuses a port that is not one, and an argument it does not know", () => {
    assert.throws(() => parseArgs(["--port", "abc"]), /--port needs a port number, not abc/);
    assert.throws(() => parseArgs(["--port", "70000"]), /--port needs a port number/);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument --nope/);
  });
});

describe("staleBuild", () => {
  /** A git checkout with a renderer source file and a build, the build older or newer than the source. */
  function checkout(ctx: TestContext, buildIsNewer: boolean): string {
    const root = scratchDir(ctx);
    fs.mkdirSync(path.join(root, "renderer"));
    fs.mkdirSync(path.join(root, "build/renderer"), { recursive: true });
    fs.writeFileSync(path.join(root, "renderer/app.tsx"), "x");
    fs.writeFileSync(path.join(root, "build/renderer/app.html"), "x");
    fs.writeFileSync(path.join(root, "README.md"), "not an input");
    const t = (ms: number) => new Date(Date.now() + ms);
    fs.utimesSync(path.join(root, "renderer/app.tsx"), t(buildIsNewer ? -60_000 : 0), t(buildIsNewer ? -60_000 : 0));
    fs.utimesSync(path.join(root, "build/renderer/app.html"), t(buildIsNewer ? 0 : -60_000), t(buildIsNewer ? 0 : -60_000));
    fs.utimesSync(path.join(root, "build/renderer"), t(0), t(0));
    const git = (...a: string[]) => assert.equal(spawnSync("git", a, { cwd: root }).status, 0, a.join(" "));
    git("init", "-q");
    git("add", "renderer", "README.md");
    return root;
  }

  it("names the source file that changed after the build", (t) => {
    assert.deepEqual(staleBuild(checkout(t, false)), ["renderer/app.tsx"]);
  });

  it("is empty for a build newer than its source, whatever else is tracked", (t) => {
    assert.deepEqual(staleBuild(checkout(t, true)), []);
  });
});

describe("seedPatch", () => {
  it("stamps the sheet with the run's anchor time", async () => {
    const now = new Date("2026-10-15T18:00:00Z");
    let file: { updatedAt?: string } | undefined;
    const api = { post: async (_p: string, b: { file: { updatedAt: string } }) => void (file = b.file) } as unknown as Parameters<typeof seedPatch>[0];
    await seedPatch(api, now);
    assert.equal(file?.updatedAt, now.toISOString());
  });
});

describe("guardChild", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`stops the server it was given by its own pid when the run gets ${signal}`, async (t) => {
      const dir = scratchDir(t);
      const fixture = path.join(dir, "run.ts");
      fs.writeFileSync(
        fixture,
        [
          `import { spawn } from "node:child_process";`,
          `import { guardChild } from ${JSON.stringify(path.join(HERE, "lib/server.ts"))};`,
          `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
          `guardChild(child, async () => { child.kill("SIGTERM"); });`,
          `console.log(child.pid);`,
          `setInterval(() => {}, 1000);`,
        ].join("\n"),
      );
      const run = spawn(process.execPath, ["--import", "tsx", fixture], { stdio: ["ignore", "pipe", "inherit"] });
      const exited = new Promise<void>((r) => run.on("exit", () => r()));
      const pid = await new Promise<number>((resolve) => run.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        assert.ok(alive(pid), "the stand-in server is running before the signal");
        run.kill(signal);
        await exited;
        const until = Date.now() + 5000;
        while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        assert.equal(alive(pid), false, `the server (pid ${pid}) outlived the run that got ${signal}`);
      } finally {
        if (alive(pid)) process.kill(pid, "SIGKILL"); // only the pid this test started
        if (run.exitCode === null) run.kill("SIGKILL");
      }
    });
  }
});

describe("run", () => {
  /** Every call run() makes out, recorded; the server it is given is a stub that says when it was stopped. */
  function stubs(stale: string[]) {
    const calls: string[] = [];
    const deps: RunDeps = {
      builtApp: () => true,
      staleBuild: () => stale,
      startServer: async () => {
        calls.push("startServer");
        return { base: "http://127.0.0.1:1", port: 1, child: {} as never, stop: async () => void calls.push("stop") };
      },
      seedApp: async () => void calls.push("seedApp") as never,
      capture: async () => void calls.push("capture"),
    };
    return { calls, deps };
  }
  const argv = (t: TestContext) => ["--data", path.join(scratchDir(t), "scratch"), "--out", scratchDir(t)];

  it("refuses a stale build, naming the files, before it starts a server", async (t) => {
    const { calls, deps } = stubs(["renderer/app.tsx"]);
    await assert.rejects(run(argv(t), deps), /older than the source it is made from \(renderer\/app\.tsx\)/);
    assert.deepEqual(calls, []);
  });

  it("refuses a missing build before it starts a server", async (t) => {
    const { calls, deps } = stubs([]);
    await assert.rejects(run(argv(t), { ...deps, builtApp: () => false }), /the app is not built/);
    assert.deepEqual(calls, []);
  });

  it("starts the server, seeds, captures and stops the server for a fresh build", async (t) => {
    const { calls, deps } = stubs([]);
    await run(argv(t), deps);
    assert.deepEqual(calls, ["startServer", "seedApp", "capture", "stop"]);
  });
});

describe("startServer", () => {
  it("hands the server it spawned to the guard that stops it with the run", async (t) => {
    const dir = scratchDir(t);
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir);
    // The folder by two other names, the run's and the server's: it is the same folder.
    const [asked, answered] = ["asked", "answered"].map((name) => path.join(dir, name)) as [string, string];
    for (const link of [asked, answered]) fs.symlinkSync(dataDir, link, "dir");
    const free = http.createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const port = (free.address() as AddressInfo).port;
    await new Promise((r) => free.close(r));

    const version = http.createServer((_req, res) => res.end(JSON.stringify({ dataDir: answered })));
    const fake = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: () => (fake.emit("exit"), true) });
    const guarded: unknown[] = [];
    const deps: StartDeps = {
      spawnServer: () => {
        version.listen(port, "127.0.0.1");
        return fake as never;
      },
      guard: (child) => void guarded.push(child),
    };
    try {
      const server = await startServer({ dataDir: asked, port, now: new Date(), stateFile: path.join(dir, "state.json"), logFile: path.join(dir, "server.log") }, deps);
      assert.deepEqual(guarded, [fake]);
      await server.stop();
    } finally {
      version.close();
    }
  });
});
