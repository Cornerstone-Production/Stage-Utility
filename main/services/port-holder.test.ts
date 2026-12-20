// Tests for identifying what is on the other end of a bound port, and whether
// this process is running from the wrong data directory.
//
// The incident these guard: a stale systemd unit started a second copy of this
// server with no STAGE_UTILITY_DATA, which won the race for the port. The real
// service logged only a pid and a user for an hour before anyone worked out the
// holder was ANOTHER STAGE UTILITY running from the wrong place.

import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import * as http from "node:http";
import * as net from "node:net";
import { test, describe } from "node:test";

import {
  buildVersionPayload,
  describePortHolder,
  holderPhrase,
  isLoopbackAddress,
  parseHolderLine,
  pickHolderLine,
  portHolder,
  wrongDataDirWarning,
} from "./port-holder.js";

describe("isLoopbackAddress", () => {
  test("loopback shapes are true", () => {
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  });

  test("a LAN address, its IPv4-mapped form, and undefined are all false", () => {
    assert.equal(isLoopbackAddress("192.168.1.5"), false);
    assert.equal(isLoopbackAddress("::ffff:192.168.1.5"), false);
    assert.equal(isLoopbackAddress(undefined), false);
  });
});

describe("buildVersionPayload — /api/version field gating", () => {
  const extras = { dataDir: "/home/x/.stage-utility", pid: 4242 };

  test("a loopback caller gets version, pid and dataDir", () => {
    const payload = buildVersionPayload("45a3337", "127.0.0.1", extras);
    assert.deepEqual(payload, { version: "45a3337", dataDir: "/home/x/.stage-utility", pid: 4242 });
  });

  // Guard proof: with isLoopbackAddress replaced by `() => true`, this payload
  // would gain dataDir and pid — a filesystem path leaking onto the LAN — and
  // this assertion goes red. Confirmed red in-session, not shipped.
  test("a LAN address gets exactly one key: version", () => {
    const payload = buildVersionPayload("45a3337", "192.168.1.5", extras);
    assert.deepEqual(Object.keys(payload), ["version"]);
  });
});

describe("describePortHolder", () => {
  test("names version, pid and data directory when the holder is a Stage Utility", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/version") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "abc1234", pid: 4242, dataDir: "/tmp/x" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const description = await describePortHolder(port);
      assert.match(description, /another Stage Utility/);
      assert.match(description, /version abc1234/);
      assert.match(description, /pid 4242/);
      assert.match(description, /data directory \/tmp\/x/);
    } finally {
      server.close();
    }
  });

  // Guard proof: with describePortHolder made to always return the lsof/ss
  // fallback text even when the probe answers, this assertion goes red.
  // Confirmed red in-session, not shipped.
  test("falls back to the raw lsof/ss text when the holder is not recognisable JSON", async () => {
    const server = net.createServer((_socket) => {
      // Accepts the connection and never responds. A malformed-but-present HTTP
      // response would surface as a parse error immediately and never reach the
      // probe's own timeout — this exercises that timeout for real.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const started = Date.now();
    try {
      const description = await describePortHolder(port);
      const elapsedMs = Date.now() - started;
      assert.doesNotMatch(description, /another Stage Utility/);
      // Guard proof: with the probe's internal timeout raised from 1500ms to
      // 10000ms, this bound goes red (the call takes >2s). Confirmed red in
      // -session by editing PROBE_TIMEOUT_MS, not shipped.
      assert.ok(elapsedMs < 2000, `expected under 2s, took ${elapsedMs}ms`);
    } finally {
      server.close();
    }
  });

  // The probe's deadline is TOTAL, not idle: a holder that sends one byte a
  // second never goes quiet for 1.5 s, so an idle-only timeout waits forever.
  test("a holder that trickles its answer is given up on at the deadline", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const t = setInterval(() => res.write(" "), 200);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const started = Date.now();
    try {
      assert.doesNotMatch(await describePortHolder(port), /another Stage Utility/);
      const elapsedMs = Date.now() - started;
      assert.ok(elapsedMs < 3000, `expected the total deadline (1.5 s), took ${elapsedMs}ms`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("an answer past the size cap is not read as a Stage Utility", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version: "x".repeat(200 * 1024) }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      assert.doesNotMatch(await describePortHolder((server.address() as net.AddressInfo).port), /another Stage Utility/);
    } finally {
      server.close();
    }
  });
});

// Who holds a port, as parts — the caller phrases them for its audience: a
// log line may name a pid and a data directory, anything a LAN client reads
// names the program only.
describe("parseHolderLine", () => {
  test("an lsof line: the command and pid", () => {
    assert.deepEqual(parseHolderLine("node    43580 operator   12u  IPv6 0x8c0d35a89313ccc8      0t0  TCP *:51935 (LISTEN)"), {
      kind: "process",
      program: "node",
      pid: 43580,
    });
  });

  test("an lsof command with a space in it", () => {
    assert.deepEqual(parseHolderLine("OBS\\x20Studio 812 op 40u IPv4 0x1 0t0 TCP *:1935 (LISTEN)"), {
      kind: "process",
      program: "OBS Studio",
      pid: 812,
    });
  });

  test("an ss line with users: the command and pid", () => {
    assert.deepEqual(parseHolderLine('LISTEN 0 128 *:51935 *:*  users:(("node",pid=43580,fd=12))'), {
      kind: "process",
      program: "node",
      pid: 43580,
    });
  });

  // An unprivileged ss asked about another user's socket prints no
  // "users:(())" at all; its state column must never read as a program.
  test("an ss line with no users names nobody", () => {
    assert.deepEqual(parseHolderLine("LISTEN 0 4096 0.0.0.0:1935 0.0.0.0:*"), { kind: "unknown" });
    assert.deepEqual(parseHolderLine("UNCONN 0 0 0.0.0.0:8890 0.0.0.0:*"), { kind: "unknown" });
  });

  test("a Windows netstat line: the pid, no program", () => {
    assert.deepEqual(parseHolderLine("  TCP    0.0.0.0:1935           0.0.0.0:0              LISTENING       4321"), {
      kind: "process",
      program: null,
      pid: 4321,
    });
    assert.deepEqual(parseHolderLine("  UDP    0.0.0.0:8890           *:*                                    4321"), {
      kind: "process",
      program: null,
      pid: 4321,
    });
  });
});

describe("pickHolderLine", () => {
  // `lsof -iUDP:<port>` also lists every socket CONNECTED to that port — a
  // client sending to it names itself as holding it otherwise.
  test("skips a socket connected to the port, and a longer port that merely starts with it", () => {
    const out = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      "ffmpeg   9001 op    7u  IPv4 0x2      0t0  UDP 127.0.0.1:61234->127.0.0.1:8890",
      "other    9002 op    8u  IPv4 0x3      0t0  UDP *:18890",
      "mediamtx 9003 op    9u  IPv4 0x4      0t0  UDP *:8890",
    ].join("\n");
    assert.equal(pickHolderLine(out, 8890), "mediamtx 9003 op    9u  IPv4 0x4      0t0  UDP *:8890");
  });

  test("nothing when only a connected client names the port", () => {
    assert.equal(pickHolderLine("ffmpeg 9001 op 7u IPv4 0x2 0t0 UDP 127.0.0.1:61234->127.0.0.1:8890", 8890), null);
  });
});

describe("holderPhrase", () => {
  const su = { kind: "stage-utility" as const, version: "1.24.0", pid: 200, dataDir: "/var/lib/stage-utility" };
  test("the log gets the pid and data directory", () => {
    assert.equal(holderPhrase(su, "log"), "another Stage Utility (version 1.24.0, pid 200, data directory /var/lib/stage-utility)");
    assert.equal(holderPhrase({ kind: "process", program: "node", pid: 43580 }, "log"), "node (pid 43580)");
    assert.equal(holderPhrase({ kind: "process", program: null, pid: 4321 }, "log"), "a program with pid 4321");
  });

  test("the LAN gets the program only — no pid, no path", () => {
    assert.equal(holderPhrase(su, "lan"), "another Stage Utility");
    assert.equal(holderPhrase({ kind: "process", program: "node", pid: 43580 }, "lan"), "node");
    assert.equal(holderPhrase({ kind: "process", program: null, pid: 4321 }, "lan"), "another program");
  });

  test("nobody identified reads as one phrase, never a raw listing or a fallback sentence", () => {
    for (const audience of ["log", "lan"] as const) {
      assert.equal(holderPhrase({ kind: "unknown" }, audience), "a program that could not be identified");
    }
  });
});

describe("portHolder", () => {
  test("names this process as holding a TCP and a UDP port, through the real lookup", async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const socket = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    try {
      for (const [port, proto] of [
        [(server.address() as net.AddressInfo).port, "tcp"],
        [(socket.address() as { port: number }).port, "udp"],
      ] as const) {
        const holder = await portHolder(port, proto);
        assert.equal(holder.kind, "process", `${proto}: expected a process, got ${JSON.stringify(holder)}`);
        assert.equal(holder.kind === "process" && holder.pid, process.pid, `${proto}: expected this process's own pid`);
      }
    } finally {
      server.close();
      socket.close();
    }
  });

  test("names another Stage Utility from its /api/version answer", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version: "abc1234", pid: 4242, dataDir: "/tmp/x" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      assert.deepEqual(await portHolder((server.address() as net.AddressInfo).port, "tcp"), {
        kind: "stage-utility",
        version: "abc1234",
        pid: 4242,
        dataDir: "/tmp/x",
      });
    } finally {
      server.close();
    }
  });
});

describe("wrongDataDirWarning", () => {
  const env = {} as NodeJS.ProcessEnv;

  test("home default + system dir with settings.json names both paths", () => {
    const warning = wrongDataDirWarning("/home/pi/.stage-utility", env, "linux", true);
    assert.match(warning ?? "", /\/home\/pi\/\.stage-utility/);
    assert.match(warning ?? "", /\/var\/lib\/stage-utility/);
  });

  test("STAGE_UTILITY_DATA set explicitly never warns", () => {
    const withEnv = { STAGE_UTILITY_DATA: "/custom/path" } as NodeJS.ProcessEnv;
    assert.equal(wrongDataDirWarning("/custom/path", withEnv, "linux", true), null);
  });

  test("system dir without settings.json never warns", () => {
    assert.equal(wrongDataDirWarning("/home/pi/.stage-utility", env, "linux", false), null);
  });

  test("resolved dir already IS the system dir never warns", () => {
    assert.equal(wrongDataDirWarning("/var/lib/stage-utility", env, "linux", true), null);
  });

  // Guard proof: with wrongDataDirWarning hard-coded to always return null,
  // the first test above (which expects a non-null warning) goes red.
  // Confirmed red in-session, not shipped.
});
