// bootServer cannot lose its port, and starts the server once.
//
// A port chosen in this process and bound later by the child is free only when
// chosen: anything else on the machine can take it before the child binds (an
// outbound connection is given ports from the same range), and the server then
// retries the bind for a minute after it has read and rewritten the stores. The
// fixture used to try again on the same data dir, so a test's "after start 1"
// looked at two starts.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { bootServer, heldPortIn } from "./boot-server.js";

const HELD_PORT = path.join(path.dirname(fileURLToPath(import.meta.url)), "held-port.ts");

const dirs: string[] = [];
const held: net.Server[] = [];
after(() => {
  for (const s of held) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-server-"));
  dirs.push(dir);
  return dir;
}

describe("bootServer", { timeout: 120_000 }, () => {
  it("starts first time when every port this process picks is taken the moment it is let go", async () => {
    // Any port a server in this process is given and then closes is taken at
    // once by another listener, as another boot or an outbound connection would.
    const close = net.Server.prototype.close;
    const thieves = new Set<net.Server>();
    net.Server.prototype.close = function (this: net.Server, ...args: unknown[]) {
      const a = this.address();
      const out = close.apply(this, args as Parameters<typeof close>);
      if (!thieves.has(this) && a && typeof a === "object" && a.port > 0) {
        const thief = net.createServer();
        thieves.add(thief);
        held.push(thief);
        thief.on("error", () => undefined);
        thief.listen(a.port, "0.0.0.0");
      }
      return out;
    } as typeof close;
    let booted;
    try {
      booted = await bootServer(dataDir(), 30_000);
    } finally {
      net.Server.prototype.close = close;
    }
    assert.equal(booted.ended, "listening", `the server did not start:\n${booted.output.slice(-1500)}`);
    assert.equal(booted.stateStatus, 200);
    assert.doesNotMatch(booted.output, /in use, retrying/);
  });

  it("starts the server once: a start that fails is the test's answer, not tried again on the same data dir", async () => {
    const dir = dataDir();
    // Says EADDRINUSE and exits, as a start that lost its port did, after
    // counting itself into the data dir.
    const preload = path.join(dir, "fails.mjs");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";\n` +
        `appendFileSync(${JSON.stringify(path.join(dir, "starts"))}, "start\\n");\n` +
        `console.error("Error: listen EADDRINUSE: address already in use");\n` +
        `process.exit(1);\n`,
    );
    const booted = await bootServer(dir, 30_000, undefined, { preload });
    assert.equal(booted.ended, 1, booted.output.slice(-1500));
    assert.deepEqual(readFileSync(path.join(dir, "starts"), "utf8").split("\n").filter(Boolean), ["start"], "the server was started more than once on one data dir");
  });

  it("the child cannot lose its port either: a port let go in it is taken at once, and the start still listens", async () => {
    // Loaded after held-port.ts: any port a server in the child closes is taken
    // by another listener there, as an outbound connection could.
    const dir = dataDir();
    const thief = path.join(dir, "thief.mjs");
    writeFileSync(
      thief,
      `import net from "node:net";\n` +
        `const close = net.Server.prototype.close;\n` +
        `const thieves = new Set();\n` +
        `net.Server.prototype.close = function (...args) {\n` +
        `  const a = this.address();\n` +
        `  const out = close.apply(this, args);\n` +
        `  if (!thieves.has(this) && a && typeof a === "object" && a.port > 0) {\n` +
        `    const t = net.createServer(); thieves.add(t); t.on("error", () => {}); t.listen(a.port, "0.0.0.0");\n` +
        `  }\n` +
        `  return out;\n` +
        `};\n`,
    );
    const booted = await bootServer(dir, 30_000, undefined, { preload: thief });
    assert.equal(booted.ended, "listening", `the server did not start:\n${booted.output.slice(-1500)}`);
    assert.doesNotMatch(booted.output, /in use/);
  });

  it("a process that loads held-port.ts and fails before anything listens exits at once", async () => {
    // An in-process test that throws before its server starts: the held socket
    // must not keep the file's process running past the failure.
    const child = spawn(process.execPath, ["--import", "tsx", "--import", HELD_PORT, "-e", "console.error('failed before listening'); process.exitCode = 1;"], { stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const within = await Promise.race([exited, new Promise<"still running">((r) => setTimeout(() => r("still running"), 5_000))]);
    if (within === "still running") {
      child.kill("SIGKILL");
      await exited;
    }
    assert.equal(within, 1, "the process was still running 5 s after it failed: the held port kept it open");
  });

  it("a server that took the held socket keeps its process up, as any listening server does", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "--import", HELD_PORT, "-e", "require('node:net').createServer().listen(Number(process.env.STAGE_UTILITY_PORT), '0.0.0.0');"], { stdio: "ignore" });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const within = await Promise.race([exited, new Promise<"still running">((r) => setTimeout(() => r("still running"), 2_000))]);
    if (within === "still running") {
      child.kill("SIGKILL");
      await exited;
    }
    assert.equal(within, "still running", `the process ended (${String(within)}) with its server listening: the socket it was handed is not holding it up`);
  });

  it("reads the port only from a whole [held-port] line", () => {
    // A chunk can end mid-number: "[held-port] 51" of 51839 is not a port.
    assert.equal(heldPortIn("[server] x\n[held-port] 51"), 0);
    assert.equal(heldPortIn("[server] x\n[held-port] 51" + "839\n[server] y"), 51839);
  });
});
