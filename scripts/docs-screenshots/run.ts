// run.ts — make the documentation screenshots.
//
//   npm run docs:screenshots                 every image
//   npm run docs:screenshots -- --only home-dashboard,screens-overview
//   npm run docs:screenshots -- --serve      seed a server and leave it running to look at
//
// See scripts/docs-screenshots/README.md.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeApi } from "./lib/api.ts";
import { parseArgs, staleBuild } from "./lib/preflight.ts";
import { REPO_ROOT, assertScratchDir, startServer } from "./lib/server.ts";
import { seedHistoryFiles } from "./seed/history.ts";
import { seedApp } from "./seed/app.ts";
import { capture } from "./capture/index.ts";

const args = parseArgs(process.argv.slice(2));
if (!fs.existsSync(path.join(REPO_ROOT, "build/renderer/app.html"))) {
  throw new Error("the app is not built: run `npm run build` first, so the screenshots show this checkout and not an old build");
}
const stale = staleBuild();
if (stale.length > 0) {
  throw new Error(`the build is older than the source it is made from (${stale.slice(0, 5).join(", ")}${stale.length > 5 ? `, and ${stale.length - 5} more` : ""}): run \`npm run build\` first, so the screenshots show this checkout and not an old build`);
}
const scratch = args.data ? path.resolve(args.data) : fs.mkdtempSync(path.join(os.tmpdir(), "stage-docs-shots-"));
const dataDir = path.join(scratch, "data");
assertScratchDir(dataDir);
const stateFile = path.join(scratch, "state.json");
const now = new Date();
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(stateFile, JSON.stringify({ live: false }));

console.log(`scratch data dir: ${dataDir}`);
seedHistoryFiles(dataDir, now);

const server = await startServer({ dataDir, port: args.port, now, stateFile, logFile: path.join(scratch, "server.log") });
// startServer has already tied the server's life to this process: a signal or an exit stops it by its own pid.

try {
  const api = makeApi(server.base);
  const world = await seedApp(api, { now });
  if (args.serve) {
    console.log(`serving ${server.base} (data ${dataDir}); stop with Ctrl-C or SIGTERM to pid ${process.pid}`);
    await new Promise(() => {});
  }
  await capture({ base: server.base, api, world, only: args.only, outDir: args.out, setLive: (live: boolean) => fs.writeFileSync(stateFile, JSON.stringify({ live })) });
} finally {
  if (!args.serve) await server.stop();
}
