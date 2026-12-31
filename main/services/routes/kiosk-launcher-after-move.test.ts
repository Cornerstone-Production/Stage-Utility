// An update moves the checkout's files, then installs and builds for minutes before the
// server restarts. A Windows kiosk asks every five minutes, so one asks in between: what it
// is offered, what it downloads and what it checks that against must all be the running
// version's.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import { after, before, test } from "node:test";

import { recordConsole } from "../fixtures/console-record.js";
import { scratchDir } from "../fixtures/scratch-dir.js";
import { serveOnSocket, type SocketServer } from "../fixtures/socket-server.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { testSigningKey } from "../fixtures/test-signing-key.js";

recordConsole();
tempDataDir("su-launcher-");

const OLD = "# the running version's launcher\r\n";
const NEW = "# the launcher the update brought\r\n";
const root = scratchDir();
const launcher = path.join(root, "scripts/kiosk/kiosk-windows.ps1");
fs.mkdirSync(path.dirname(launcher), { recursive: true });
fs.writeFileSync(launcher, OLD);
fs.writeFileSync(path.join(root, "package.json"), '{"version":"1.2.3"}');

const key = testSigningKey();
const signature = key.sign(OLD);
const sha = (data: Buffer | string) => crypto.createHash("sha256").update(data).digest("hex");

// Read as the server starts, so set before it is imported.
process.env.STAGE_UTILITY_ROOT = root;
process.env.STAGE_UTILITY_TEST_SIGNING_KEY_FILE = key.publicFile();
const { kioskDeviceRoutes } = await import("./kiosk-device-routes.js");

const appHandler: http.RequestListener = (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  void kioskDeviceRoutes({ req, res, url, pathname: url.pathname, method: req.method ?? "GET" });
};
/** GitHub, holding the running version's release: the signature of its launcher. */
const githubHandler: http.RequestListener = (req, res) => {
  const sig = "kiosk-windows.ps1.sig";
  if (req.url === `/v1.2.3/${sig}`) res.end(signature);
  else if (req.url === "/api/releases/tags/v1.2.3") res.end(JSON.stringify({ assets: [{ name: sig, digest: `sha256:${sha(signature)}` }] }));
  else res.writeHead(404).end();
};
let app: SocketServer;
let github: SocketServer;
let base: string;

before(async () => {
  app = await serveOnSocket(appHandler);
  github = await serveOnSocket(githubHandler);
  base = `http://${app.host}`;
  process.env.STAGE_UTILITY_TEST_RELEASE_BASE = `http://${github.host}`;
});
after(async () => {
  await app?.close();
  await github?.close();
});

test("a Windows kiosk that asks after an update moved the files and before the restart gets a launcher its signature fits", async () => {
  const get = async (at: string) => {
    const res = await fetch(`${base}${at}`);
    assert.equal(res.status, 200, at);
    return Buffer.from(await res.arrayBuffer());
  };
  fs.writeFileSync(launcher, NEW);

  const offered = JSON.parse((await get(`/api/machine-updates/check?machine=pc1&platform=windows&have=${sha("an older one")}&state=idle`)).toString()) as { version: string };
  const served = await get("/kiosk/kiosk-windows.ps1");
  // What the updater on the PC checks, in its order (kiosk-update-windows.ps1).
  assert.equal(sha(served), offered.version, "the launcher downloaded is not the one offered");
  assert.ok(crypto.verify("sha256", served, key.publicPem, await get("/kiosk/kiosk-windows.ps1.sig")), "the signature is not of the launcher offered");
  assert.equal(served.toString(), OLD);
});
