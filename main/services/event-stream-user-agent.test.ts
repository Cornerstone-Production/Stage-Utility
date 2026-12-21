// The browser a client runs, on /log, when it connects.
//
// The Ultritouch panels run a fallback browser nobody could name, and the log
// held only a poll client's id. A start line now carries the User-Agent, cut and
// scrubbed (it is outside text), once per distinct browser rather than per
// connection. Its own file because what was said lately is module state: each
// test here uses a User-Agent no other has.

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, before, test } from "node:test";

import { tcpPort } from "./fixtures/free-port.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { until } from "./fixtures/within.js";

tempDataDir("stage-event-ua-", { home: true });
const port = await tcpPort();
process.env.STAGE_UTILITY_PORT = String(port);
process.env.STAGE_UTILITY_FRIENDLY_PORT = "0";

const { RemoteServer } = await import("./remote-server.js");
const server = new RemoteServer();

const startLines: string[] = [];
const realLog = console.log;
console.log = (...args: unknown[]): void => {
  const line = args.map(String).join(" ");
  if (line.startsWith("[events]") && line.includes(" started, browser: ")) startLines.push(line);
  realLog(...args);
};

before(async () => {
  await server.start();
});
after(async () => {
  console.log = realLog;
  await server.stop();
});

/** One poll request, with the headers given; `userAgent: null` sends none. */
function poll(cid: string, userAgent: string | null): Promise<void> {
  const headers: http.OutgoingHttpHeaders = userAgent === null ? {} : { "User-Agent": userAgent };
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: `/api/events/poll?cid=${cid}`, headers, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve());
      })
      .on("error", reject);
  });
}

test("a missing User-Agent reads unknown", async () => {
  await poll("ua-none", null);
  await until(() => startLines.length > 0, "no start line");
  assert.equal(startLines.at(-1), "[events] poll client started, browser: unknown");
});

test("a poll client's start line carries its User-Agent, once however often it polls", async () => {
  await poll("ua-panel", "UltriPanel/9.5 (Chromium 49)");
  await poll("ua-panel", "UltriPanel/9.5 (Chromium 49)");
  await poll("ua-panel-2", "UltriPanel/9.5 (Chromium 49)");
  const lines = startLines.filter((l) => l.includes("UltriPanel"));
  assert.deepEqual(lines, ["[events] poll client started, browser: UltriPanel/9.5 (Chromium 49)"]);
});

test("a stream's start line carries its User-Agent", async () => {
  await new Promise<void>((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events", headers: { "User-Agent": "StreamBrowser/1.0" }, agent: false }, (res) => {
      res.once("data", () => {
        req.destroy();
        resolve();
      });
    });
    req.on("error", (err: NodeJS.ErrnoException) => (err.code === "ECONNRESET" ? undefined : reject(err)));
  });
  assert.ok(startLines.includes("[events] stream started, browser: StreamBrowser/1.0"), startLines.join("\n"));
});

test("a User-Agent with a newline or an escape cannot forge or repaint a line", async () => {
  // Node's own parser refuses a newline or ESC in a header, so the wire cannot
  // carry them to this function; a handler that is handed one directly (a proxy
  // that lets it through, a later parser change) must still scrub it. Driven
  // directly with the bytes the wire cannot send, then over the wire with the
  // ones it can: a tab and the C1 range, whose U+009B is a terminal CSI.
  const { pollEvents } = await import("./event-stream.js");
  const reply = { writeHead: () => reply, end: () => undefined } as unknown as http.ServerResponse;
  const req = { headers: { "user-agent": "Evil\n[security] forged\x1b[2Jx" } } as unknown as http.IncomingMessage;
  pollEvents(req, reply, new URL("http://x/api/events/poll?cid=ua-forged"));
  await poll("ua-c1", "Wire\t\u009b[2J\u0085[security] forged");
  for (const marker of ["Evil", "Wire"]) {
    const line = startLines.find((l) => l.includes(marker));
    assert.ok(line, `no start line for ${marker}`);
    assert.ok(!/\p{Cc}/u.test(line), `a control character reached the line: ${JSON.stringify(line)}`);
    assert.ok(line.startsWith("[events] poll client started, browser: "), line);
  }
});

test("a 2,000-character User-Agent is cut", async () => {
  await poll("ua-long", "L".repeat(2000));
  const line = startLines.find((l) => l.includes("LLLL"));
  assert.ok(line, "no start line");
  const agent = line.slice(line.indexOf("browser: ") + "browser: ".length);
  assert.equal(agent, "L".repeat(120));
});
