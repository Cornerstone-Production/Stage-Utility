// bundle-server.ts — collapse the backend into one file for a packaged install.
//
// A git checkout runs `server.ts` through tsx, resolving imports from
// node_modules as it goes. A packaged install ships neither, so the backend is
// bundled ahead of time into a single ESM file that needs only a Node binary.
//
// Every third-party package the server imports is bundled in — fflate,
// read-excel-file, write-excel-file, all pure JavaScript — except one. sharp
// (stage-plot backgrounds) loads a compiled libvips build for the machine it runs
// on, so it cannot be inlined: it stays an `import("sharp")`, and each archive
// carries a node_modules/ beside server.mjs holding sharp, its JavaScript
// dependencies and that platform's native build, staged from package-lock.json by
// stage-native-modules.ts. Everything else in `dependencies` is interface code
// that Vite compiles into build/.
//
// Usage: node scripts/bundle-server.ts [--outfile build/server.mjs]

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build, type BuildOptions } from "esbuild";

import { errorMessage } from "../main/services/errors.ts";
import { isMain } from "./is-main.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Node's version floor, so esbuild leaves syntax the runtime already supports
// rather than downlevelling it.
const TARGET = "node24";

/** Packages left out of the bundle, because they load native code; the archive
 *  ships them in node_modules/ instead. */
export const EXTERNAL_PACKAGES = ["sharp"];

/** The bundle's esbuild options. Exported so a test can build it in memory. */
export const bundleOptions = (outfile: string): BuildOptions => ({
  absWorkingDir: ROOT,
  entryPoints: [path.join(ROOT, "server.ts")],
  outfile,
  bundle: true,
  external: EXTERNAL_PACKAGES,
  platform: "node",
  format: "esm",
  target: TARGET,
  sourcemap: "linked", // a stack trace from a display should still be readable
  logLevel: "info",
  // Some dependencies are published as CommonJS and call `require` at runtime.
  // ESM output has no `require`, so give them one built from this module's URL.
  banner: {
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
});

/** A port nothing holds right now. */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/**
 * Run the bundle the way an install does, on an empty data dir and a free port, until it
 * answers GET /api/version, then stop it. Resolves with the version it reports; rejects, with
 * what it printed, when it exits first or does not answer in time. A bundle that dropped the
 * server, or needs a module the archive does not ship, fails here and nowhere earlier.
 */
export async function smokeBundle(file: string, timeoutMs = 30_000): Promise<string> {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-smoke-"));
  const port = await freePort();
  const child = spawn(process.execPath, [file], {
    cwd: path.dirname(file),
    env: { ...process.env, STAGE_UTILITY_DATA: data, HOME: data, STAGE_UTILITY_PORT: String(port), STAGE_UTILITY_FRIENDLY_PORT: "0", STAGE_UTILITY_KEY: "", STAGE_UTILITY_KEY_FILE: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let exited: number | null | undefined;
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (c: Buffer) => (output += c.toString()));
  child.on("exit", (code) => (exited = code));
  try {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
      if (exited !== undefined) throw new Error(`${path.basename(file)} exited ${exited} before it answered:\n${output.slice(-2000)}`);
      const body = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(2000) })
        .then((res) => (res.ok ? (res.json() as Promise<{ version?: unknown; pid?: unknown }>) : null))
        .catch(() => null); // not listening yet
      if (body) {
        // /api/version names the pid to a loopback caller: it must be OUR child that answered.
        if (body.pid !== child.pid) throw new Error(`port ${port} was answered by pid ${String(body.pid)}, not the bundle (pid ${child.pid})`);
        return String(body.version ?? "");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${path.basename(file)} did not answer /api/version within ${timeoutMs} ms:\n${output.slice(-2000)}`);
  } finally {
    if (exited === undefined) {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await gone;
    }
    fs.rmSync(data, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  const argOut = process.argv.indexOf("--outfile");
  const OUTFILE = path.resolve(ROOT, argOut > -1 ? process.argv[argOut + 1] : "build/server.mjs");
  const result = await build({ ...bundleOptions(OUTFILE), metafile: true });

  const bytes = fs.statSync(OUTFILE).size;
  const inputs = Object.keys(result.metafile.inputs).length;
  console.log(
    `[bundle] ${path.relative(ROOT, OUTFILE)} — ${(bytes / 1024).toFixed(0)} KB from ${inputs} modules`,
  );

  // A bundle can be a valid file and still not be the server, or need a module the archive
  // does not carry. Start it the way an install does.
  try {
    console.log(`[bundle] started and answered /api/version: ${await smokeBundle(OUTFILE)}`);
  } catch (error) {
    console.error(`[bundle] FAILED — ${errorMessage(error)}`);
    process.exit(1);
  }
}
