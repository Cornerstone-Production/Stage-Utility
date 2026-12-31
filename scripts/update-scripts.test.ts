// update-scripts.test.ts — the update scripts, run whole, decide what to build.
//
// update.sh and update.ps1 pull a release into a git checkout and then run `npm ci` and
// `npm run build` only if something they read changed. A decision line moved above the
// variable it sets, or a regex left behind in one of the two scripts, passes every test
// that reads the text. So this runs the real scripts, on a real git repository with two
// commits and a remote, with a stand-in `npm` first on the PATH that records how it was
// called, and asserts what ran.
//
// update.ps1 runs under pwsh where there is one. CI's `worker` job runs on ubuntu, which
// has pwsh, and sets UPDATE_REQUIRE_PWSH so that a missing pwsh there is a failure.
//
// A pinned release is checked before the checkout moves: its signed manifest
// (release-commit.txt) is downloaded from GitHub and verified against the release signing
// key of the tree installed now, by scripts/verify-release.ts. GitHub is the one thing
// stood in for: a module every node of the run loads first (NODE_OPTIONS=--import)
// replaces fetch, and serves each release's assets from the case's folder the way GitHub
// does (a redirect to its asset host, then the file).
// The key pair is made for this run (main/services/fixtures/test-signing-key.ts) and its
// public half committed into the scratch checkout, where a real install has the real one.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { recordConsole } from "../main/services/fixtures/console-record.ts";
import { killIfStillOurs, ownProcess, pidOrThrow, type OwnedProcess } from "../main/services/fixtures/own-process.ts";
import { tempDataDir } from "../main/services/fixtures/temp-data-dir.ts";
import { scratchDir } from "../main/services/fixtures/scratch-dir.ts";
import { testSigningKey, type TestSigningKey } from "../main/services/fixtures/test-signing-key.js";
import { writeShim } from "../main/services/fixtures/write-shim.ts";
import { GITHUB_RELEASE_DOWNLOAD } from "../main/services/github-repo.ts";
import { FIRST_SIGNED } from "./update-gate.ts";
import { type Entry, lineFor, packedPages, pages, tar } from "./web-build-test-helpers.ts";

const DATA = tempDataDir("update-scripts-data-");
const { RunMonitor } = await import("../main/services/update/run-monitor.ts");

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH = scratchDir();

const KEY = testSigningKey();
const OTHER_KEY = testSigningKey(3072, "other");

// Versions either side of FIRST_SIGNED, so moving it moves nothing here: the installed
// version and the next release above it, a signed release older than what is installed,
// and a release from before anything was signed.
const MAJOR = Number(/^v(\d+)\./.exec(FIRST_SIGNED)?.[1]) + 1;
const INSTALLED = `${MAJOR}.0.0`;
const NEXT = `v${MAJOR}.0.1`;
// A stable release, so it is on the main track the scratch checkout follows.
const OLDER_SIGNED = FIRST_SIGNED.replace(/-.*/, "");
const UNSIGNED_ERA = "v0.1.0";
/** What a box that follows a branch tip runs: it has never had a signed release, which
 *  is the only kind of box the gate lets follow one. */
const TIP_INSTALL = "1.0.0";
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const DOWNLOAD = `${GITHUB_RELEASE_DOWNLOAD}/`;

/** The two installs: with the build tools when the pages are built here, without when they came built. */
const CI_BUILD = "ci --include=dev --no-audit --no-fund";
const CI_RUN = "ci --omit=dev --no-audit --no-fund";

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" }).status === 0;
const pwshRequired = process.env.UPDATE_REQUIRE_PWSH === "1";
if (pwshRequired && !pwsh) throw new Error("UPDATE_REQUIRE_PWSH=1 but pwsh is not installed");

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const write = (root: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};

/** A stand-in for npm: records its arguments, one call per line, and the pages the server
 *  would serve meanwhile (`pages-at-npm`), and succeeds, unless they are the line in `npm-fails`, which it fails as a dropped connection or a broken
 *  build would. */
function stubBin(dir: string): string {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const fails = path.join(dir, "npm-fails");
  writeShim(
    bin,
    "npm",
    `echo "$@" >> "${path.join(dir, "npm-calls")}"\ncat "$STAGE_UPDATE_PROGRESS" >> "${path.join(dir, "steps")}"\necho "$(cat build/renderer/index.html)$(cat build/servicecue/deploy.json)" >> "${path.join(dir, "pages-at-npm")}"\n[ -z "$STAGE_UPDATE_EXIT_TOKEN" ] || echo "the update's token reached npm" >> "${path.join(dir, "npm-calls")}"\nif [ -f "${fails}" ] && [ "$*" = "$(cat "${fails}")" ]; then exit 1; fi`,
  );
  return bin;
}

/** Fakes for launchctl, brew, systemctl and sudo that refuse whatever they are asked. */
function refusingBin(): string {
  const dir = path.join(SCRATCH, "refusing");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const tool of ["launchctl", "brew", "systemctl", "sudo"]) {
      writeShim(dir, tool, `echo "refusing fake ${tool}: an update script under test reached it" >&2\nexit 97`);
    }
  }
  return dir;
}

/** A stand-in for GitHub's release downloads, as a module node loads before the script:
 *  it replaces fetch. A download from DOWNLOAD/<tag>/<name> answers with a redirect to the
 *  asset host (or to `assets/.redirect`'s host), and the asset host serves
 *  `assets/<tag>/<name>` or a 404. `assets/.unreachable` makes GitHub fail as an outage
 *  would (a refused connection). Every https request is recorded in `fetch-calls`, with
 *  how it was asked to treat a redirect and whether it carried a timeout; one to any other
 *  host is answered 200 and empty, so a download steered there would show.
 *
 *  A body named in `assets/.stall` never ends, and every time limit is then a hundredth of
 *  what it was asked to be, so a test sees one pass. `assets/.die` stops the script part way
 *  through a swap of the pages: "<n> script" kills the node making the nth rename just
 *  before it, and "<n> run <pid>" the update script above it too, up to but not including
 *  <pid>, the test. Every one of those is a process this test started. A rename from a path
 *  holding a line of `assets/.held` fails, as one of a file a scanner holds does, and the
 *  clock then runs a hundred times faster, so giving up on it takes one pass too. */
function stubFetch(dir: string): string {
  const assets = path.join(dir, "assets");
  fs.mkdirSync(assets, { recursive: true });
  const file = path.join(dir, "fetch-stub.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const assets = ${JSON.stringify(assets)};
const calls = ${JSON.stringify(path.join(dir, "fetch-calls"))};
const DOWNLOAD = ${JSON.stringify(DOWNLOAD)};
const ASSET = "https://release-assets.githubusercontent.com/";
const real = globalThis.fetch;
const stall = fs.existsSync(assets + "/.stall") ? fs.readFileSync(assets + "/.stall", "utf8") : null;
if (stall !== null) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => timeout(Math.ceil(ms / 100));
}
if (fs.existsSync(assets + "/.die")) {
  const [nth, what, test] = fs.readFileSync(assets + "/.die", "utf8").split(" ");
  const rename = fs.renameSync;
  let n = 0;
  fs.renameSync = (from, to) => {
    if (++n === Number(nth)) {
      const above = [];
      for (let p = process.ppid; what === "run" && p !== Number(test); p = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(p)], { encoding: "utf8" }))) {
        if (!(p > 1)) throw new Error("the test is not above this process");
        above.push(p);
      }
      for (const p of above.reverse()) process.kill(p, "SIGKILL");
      process.kill(process.pid, "SIGKILL");
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
}
if (fs.existsSync(assets + "/.held")) {
  const held = fs.readFileSync(assets + "/.held", "utf8").split("\\n");
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (held.some((h) => String(from).split("\\\\").join("/").endsWith(h))) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const now = performance.now.bind(performance);
  performance.now = () => now() * 100;
}
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith("https://")) return real(input, init);
  fs.appendFileSync(calls, url + " redirect=" + init?.redirect + " signal=" + Boolean(init?.signal) + "\\n");
  if (url.startsWith(DOWNLOAD)) {
    // What a concurrent \`git fetch --tags --force\` from an origin that moved the tag does
    // while the signature downloads: the tag now names another commit.
    if (fs.existsSync(assets + "/.move-tag")) {
      const [repo, tag, to] = fs.readFileSync(assets + "/.move-tag", "utf8").trim().split(" ");
      fs.rmSync(assets + "/.move-tag");
      execFileSync("git", ["-C", repo, "update-ref", "refs/tags/" + tag, to]);
    }
    if (fs.existsSync(assets + "/.unreachable")) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
    const rest = url.slice(DOWNLOAD.length);
    if (!fs.existsSync(assets + "/" + rest)) return new Response("", { status: 404 });
    const host = fs.existsSync(assets + "/.redirect") ? fs.readFileSync(assets + "/.redirect", "utf8") : "release-assets.githubusercontent.com";
    return new Response(null, { status: 302, headers: { location: "https://" + host + "/" + rest + "?sig=signed-url-token" } });
  }
  if (url.startsWith(ASSET)) {
    const rest = url.slice(ASSET.length).replace(/\\?.*/, "");
    // The step the update says it is at while the pages download.
    if (rest.endsWith("/web-build.tar.gz")) fs.appendFileSync(${JSON.stringify(path.join(dir, "steps"))}, fs.readFileSync(process.env.STAGE_UPDATE_PROGRESS));
    if (stall !== null && rest.endsWith("/" + stall)) {
      // A real download holds its socket open, and node with it.
      const open = setInterval(() => {}, 1000);
      return new Response(new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(1)), init.signal.addEventListener("abort", () => (clearInterval(open), c.error(init.signal.reason)))) }));
    }
    return fs.existsSync(assets + "/" + rest) ? new Response(fs.readFileSync(assets + "/" + rest)) : new Response("", { status: 404 });
  }
  return new Response("", { status: 200 });
};
`,
  );
  return file;
}

/** A stand-in for the running server: a process the script may signal. Started
 *  through sh so it is not this process's child, and is reaped when it dies. */
const standIns: OwnedProcess[] = [];
function standInServer(): number {
  const pid = Number(spawnSync("sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim());
  standIns.push(startedAs(pid, "sleep 60"));
  return pid;
}

/** A busy stand-in, as the real server is: a node process run as `node <dir>/server.mjs`
 *  that burns CPU and allocates on a timer, so its CPU time and memory move between
 *  any two reads (a `sleep` stand-in's never do, so a field that moves on a live
 *  server would pass every test that uses one). With `portFile` it also answers
 *  /api/version with the version package.json held when it started (read from its
 *  working directory) and /api/update/may-restart with a yes, and appends
 *  "<pid> <port>" to `portFile`; a restarted copy takes the port the first one did.
 *  It exits on its own after two minutes, so a leak cannot burn a core for long. */
function busyServerScript(dir: string): string {
  const file = path.join(dir, "server.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import http from "node:http";
let junk = [];
setInterval(() => {
  const end = Date.now() + 20;
  while (Date.now() < end) junk.push(Math.random());
  if (junk.length > 1e6) junk = [];
}, 25);
setTimeout(() => process.exit(0), 120_000);
const portFile = process.env.STANDIN_PORT_FILE;
if (portFile) {
  const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  const taken = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\\n")[0].split(" ")[1] : "0";
  http
    .createServer((q, r) => {
      r.setHeader("content-type", "application/json");
      if (q.url === "/api/update/may-restart") r.end('{"mayRestart":true,"reasons":[]}');
      else if (q.url === "/api/version") r.end(JSON.stringify({ version }));
      else { r.statusCode = 404; r.end(); }
    })
    .listen(Number(taken), "127.0.0.1", function () {
      fs.appendFileSync(portFile, process.pid + " " + this.address().port + "\\n");
    });
}
`,
  );
  return file;
}

/** One busy stand-in (busyServerScript), not this process's child, so it is reaped when it dies. */
function busyServer(dir: string): number {
  const script = busyServerScript(dir);
  const pid = Number(
    spawnSync("sh", ["-c", `"${process.execPath}" "${script}" >/dev/null 2>&1 & echo $!`], { cwd: dir, encoding: "utf8" }).stdout.trim(),
  );
  standIns.push(startedAs(pid, process.execPath));
  return pid;
}

/** Wait, blocking, up to ten seconds for `get` to return something; throws naming `what`.
 *  Blocking, as runUpdate is, so it can run inside a Case's start(). */
function waitFor<T>(get: () => T | undefined, what: string): T {
  for (let i = 0; i < 200; i++) {
    const v = get();
    if (v !== undefined) return v;
    spawnSync("sleep", ["0.05"]);
  }
  throw new Error(`no ${what} after ten seconds`);
}

/** The process a shell put in the background, once it runs `command`. Until its exec it
 *  shows the shell's own command line, and one remembered by that is never ended. */
function startedAs(pid: number, command: string): OwnedProcess {
  return waitFor(() => {
    const now = ownProcess(pid);
    // `ps -o lstart=,command=`: a 24-character start time, then the command line.
    return now.identity?.slice(24).trim().startsWith(command) ? now : undefined;
  }, `"${command}" as pid ${pid}`);
}

/** What the server at `url` says its version is, or undefined while nothing answers. */
function versionAt(url: string): string | undefined {
  const r = spawnSync("curl", ["-fsS", "--max-time", "2", `${url}/api/version`], { encoding: "utf8" });
  return r.status === 0 ? (JSON.parse(r.stdout) as { version: string }).version : undefined;
}

/**
 * A busy stand-in server (busyServerScript) run from `repo` under a supervisor that
 * starts it again when it exits, as systemd's Restart=always and launchd's KeepAlive
 * do for the real one: the update scripts restart the server only by signalling it,
 * and the relaunch is the service manager's. Bounded to three runs and a stop file.
 * Returns the first server's URL and pid, every "<pid> <port>" it and its successors
 * wrote, and an end() that stops the supervisor and ends only processes still running
 * this file's server.mjs.
 */
function supervisedServer(repo: string): { url: string; serverPid: number; started: () => number[]; end: () => void } {
  const dir = scratchDir();
  const script = busyServerScript(dir);
  const ports = path.join(dir, "ports");
  const stop = path.join(dir, "stop");
  const loop = `i=0; while [ $i -lt 3 ] && [ ! -e "${stop}" ]; do "${process.execPath}" "${script}"; i=$((i+1)); done`;
  const supervisor = startedAs(
    Number(spawnSync("sh", ["-c", `sh -c '${loop}' >/dev/null 2>&1 & echo $!`], { cwd: repo, env: { ...process.env, STANDIN_PORT_FILE: ports }, encoding: "utf8" }).stdout.trim()),
    "sh -c i=0",
  );
  const lines = () => (fs.existsSync(ports) ? fs.readFileSync(ports, "utf8").split("\n").filter((l) => /^\d+ \d+$/.test(l)) : []);
  const [pid, port] = waitFor(() => lines()[0], "first stand-in server").split(" ").map(Number);
  const url = `http://127.0.0.1:${port}`;
  waitFor(() => versionAt(url), `answer from the stand-in at ${url}`);
  return {
    url,
    serverPid: pidOrThrow(pid),
    started: () => lines().map((l) => Number(l.split(" ")[0])),
    end: () => {
      fs.writeFileSync(stop, "");
      for (const l of lines()) {
        const owned = ownProcess(pidOrThrow(Number(l.split(" ")[0])));
        if (owned.identity?.includes(script)) killIfStillOurs(owned);
      }
      if (supervisor.identity?.includes(stop)) killIfStillOurs(supervisor);
    },
  };
}

/** A stand-in for a server whose pid another program holds by the restart: once
 *  `trigger` exists it execs `sleep`, keeping its pid under a new command line; it
 *  gives up on a trigger that never comes after five minutes, so none outlives a run.
 *  The kernel will not hand a pid on to order; this is the same thing as the
 *  script sees it. Returns the pid and an end() for after the test, since the
 *  stranger it becomes is not the process standInServer() records. */
function recycledServer(trigger: string): { pid: number; end: () => void } {
  const pid = Number(
    spawnSync("sh", ["-c", `sh -c 'i=0; while [ ! -e "$0" ]; do [ $i -lt 6000 ] || exit; i=$((i+1)); sleep 0.05; done; exec sleep 61' "${trigger}" >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim(),
  );
  const before = startedAs(pid, "sh -c i=0");
  standIns.push(before);
  const startedAt = before.identity?.slice(0, 24);
  return {
    pid,
    // Only this process under its new command line: same start time, `sleep 61`.
    end: () => {
      const now = ownProcess(pid);
      if (startedAt && now.identity?.slice(0, 24) === startedAt && now.identity.slice(24).trim() === "sleep 61") killIfStillOurs(now);
    },
  };
}
// A stand-in that outlived its 60 s has gone, and its number may now be another
// process's: only one that is still the sleep this file started is ended.
after(() => {
  for (const owned of standIns) killIfStillOurs(owned);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A server in its own process answering the may-restart question with `body`,
 *  so it can answer while a synchronous script run blocks this one. With `touch`,
 *  it creates that file as it answers: the moment the script is about to restart. */
async function gate(body: unknown, touch?: string): Promise<{ url: string; close: () => void }> {
  const mark = touch ? `require("fs").writeFileSync(${JSON.stringify(touch)}, ""); ` : "";
  const p = spawn(process.execPath, [
    "-e",
    `require("http").createServer((q, r) => { ${mark}r.setHeader("content-type", "application/json"); r.end(${JSON.stringify(JSON.stringify(body))}); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`,
  ]);
  const port = await new Promise<string>((resolve) => p.stdout.once("data", (d) => resolve(String(d).trim())));
  return { url: `http://127.0.0.1:${port}`, close: () => p.kill() };
}

/** A server answering the may-restart question with `body` exactly as written, and
 *  `status`: the spacing and case of a JSON answer, or one that is not JSON at all. Typed
 *  as JSON, as the server's own answer is: without a text type PowerShell 7 hands the
 *  body over as bytes. */
async function rawGate(status: number, body: string): Promise<{ url: string; close: () => void }> {
  const p = spawn(process.execPath, [
    "-e",
    `require("http").createServer((q, r) => { r.statusCode = ${status}; r.setHeader("content-type", "application/json"); r.end(${JSON.stringify(body)}); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`,
  ]);
  const port = await new Promise<string>((resolve) => p.stdout.once("data", (d) => resolve(String(d).trim())));
  return { url: `http://127.0.0.1:${port}`, close: () => p.kill() };
}

/** An address nothing listens on: the server is down. */
async function nobody(): Promise<string> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise((resolve) => srv.close(resolve));
  return `http://127.0.0.1:${port}`;
}

/** A server that accepts the connection and never answers: alive, but too busy
 *  to reply before the script gives up (curl exit 28). Its own process, as
 *  gate()'s is, so it keeps accepting while a synchronous run blocks this one. */
async function silent(): Promise<{ url: string; close: () => void }> {
  const p = spawn(process.execPath, [
    "-e",
    `const held = []; require("net").createServer((s) => held.push(s)).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`,
  ]);
  const port = await new Promise<string>((resolve) => p.stdout.once("data", (d) => resolve(String(d).trim())));
  return { url: `http://127.0.0.1:${port}`, close: () => p.kill() };
}

/** Whether `pid` has exited, waiting up to ten seconds for it to: a signal is
 *  delivered at once but the process leaves on its own schedule, and a loaded
 *  runner can be slow to let it. */
function exited(pid: number): boolean {
  for (let i = 0; i < 200 && alive(pid); i++) spawnSync("sleep", ["0.05"]);
  return !alive(pid);
}

/** The pid of a process that has exited: the server is gone. */
function gonePid(): number {
  const pid = standInServer();
  process.kill(pidOrThrow(pid), "SIGKILL");
  assert.equal(exited(pid), true, `pid ${pid} did not exit`);
  return pid;
}

/** What each runAsync call in the running test ended with, for a test that fails: a script
 *  that crashed says why on stderr, and prints nothing for the test to compare. */
const ran: string[] = [];
afterEach((t) => {
  if (t && "passed" in t && !t.passed && ran.length > 0) console.error(`what ${JSON.stringify(t.name)} ran:\n${ran.join("\n")}`);
  ran.length = 0;
});

/** Run a command to completion without blocking this process, so several can
 *  wait out a timeout at once. Resolves with its trimmed stdout. */
function runAsync(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { env });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += String(d)));
    p.stderr.on("data", (d) => (err += String(d)));
    p.on("error", reject);
    p.on("close", (status, signal) => {
      ran.push(`${command}: exit status ${status}, signal ${signal}, stdout ${JSON.stringify(out.trim())}, stderr:\n${err.trim() || "(empty)"}`);
      resolve(out.trim());
    });
  });
}

interface Case {
  /** Files the update changes, by path. */
  changes: string[];
  /** Whether the checkout has the page's bundle from the last build. */
  hasBundle?: boolean;
  /** A track switch (STAGE_UPDATE_CHECKOUT) rather than an update on the same track. */
  trackSwitch?: boolean;
  /** The checkout was built before this change, so it has no record of the commit its last build finished on. */
  noBuiltRecord?: boolean;
  /** This npm call fails on the first run, which must then fail; the second run, with npm
   *  working again and nothing new on origin, is the one returned. */
  failOnce?: string;
  /** `npm run build` fails on the one run, as a broken build does. */
  buildFails?: boolean;
  /** Origin is gone when the run fetches, as an offline box finds it: the fetch fails. */
  originGone?: boolean;
  /** After the failed run, origin reverts the update, so the retry lands on a third commit
   *  whose files are the first's again: what is on disk is still not what the record names. */
  revertAfterFailure?: boolean;
  /** After the failed run, the release's signature is replaced by one from another key. */
  resignAfterFailure?: boolean;
  /** A failure marker left by the last build: for the commit the update starts from, or an older one. */
  marker?: "this-commit" | "older-commit";
  /** The checkout's change helpers exit non-zero without answering (3 and 4, so the log can tell them apart), as an unrunnable one does. */
  brokenHelpers?: boolean;
  /** The release tag the server pinned, and whether origin has it on the update's commit.
   *  By default NEXT, pushed and signed, as every unattended run has one. */
  tag?: { name: string; pushed: boolean; commit?: "the-tagged-one" | "another" };
  /** No release is pinned (STAGE_UPDATE_TAG empty): the run asks to follow the branch tip. */
  tip?: boolean;
  /** What the tag's GitHub release publishes. By default a release-commit.txt naming the
   *  tag at the update's commit and its signature by the installed key. */
  release?: Release;
  /** The installed tree's version (package.json at the commit it is on). INSTALLED, a
   *  signed release, when a tag is pinned; TIP_INSTALL when the run follows the tip. */
  installed?: string;
  /** The update's commit replaces the release signing key with another one. */
  keySwapped?: boolean;
  /** The update's commit replaces the release signing key, and the release is still signed
   *  with the one before it, as a rotation signs the release that brings the new key. */
  newKeyInTree?: boolean;
  /** The keys the installed tree trusts and those the update's commit does: the main key,
   *  then the optional second one. By default the main key alone, the same in both. */
  trusts?: { installed: [TestSigningKey, TestSigningKey?]; release: [TestSigningKey, TestSigningKey?] };
  /** Before the run, the checkout takes the new key by hand, as docs/ops/distribution.md
   *  says a box stranded by a key rotation does (run it as a track switch, too). */
  trustNewKey?: boolean;
  /** STAGE_UPDATE_STEP_DOWN, as switchTrack's launch passes it. */
  stepDown?: string;
  /** STAGE_UPDATE_ALLOW_UNSIGNED=1, as set by hand. */
  allowUnsigned?: boolean;
  /** Origin has a release tag older than the update, on the commit the checkout is on. */
  olderTagOnTrack?: boolean;
  /** Then origin force-moves that tag off the branch's history, as an origin that lies
   *  can, so after the fetch the branch has no release tags to show. */
  tagMovedOffTrack?: boolean;
  /** A release tag on a commit the checkout's commit is built on: a rollback target. */
  tagOnAncestor?: string;
  /** The checkout already has origin's update and a commit of its own on top: the tip it
   *  follows is an ancestor of where it is. */
  aheadOfOrigin?: boolean;
  /** The installed release check cannot decide: it exits with this status and says nothing, as a crash or a node too old to run it does. */
  brokenGate?: number;
  /** What that broken release check prints before it exits. */
  brokenGateSays?: string;
  /** While the signature downloads, the release tag is moved to a commit nothing signed, which the checkout already has. */
  tagMovedDuringVerify?: boolean;
  /** The installed signature check exits with this status and says nothing. */
  brokenVerifier?: number;
  /** The run is expected to fail: exit non-zero with ok:false. */
  fails?: boolean;
  /** Restart for real: no auto-install deferral, a stand-in server pid to signal,
   *  and the URL the script asks whether it may restart. */
  restart?: { url: string; serverPid?: number } | { start: (repo: string) => { url: string; serverPid: number } };
  /** The version the update commit sets in package.json. */
  bump?: string;
  /** The pages the release was built with. None by default, as a release from before they were published. */
  webBuild?: WebBuild;
  /** package-lock.json's packages, before and after the update, and what node_modules holds. */
  lock?: { before: Packages; after?: Packages; installed: Record<string, string> };
  /** `npm ci --omit=dev` fails on the one run. */
  installFails?: boolean;
  /** After the failed run, the release no longer has its web-build.txt. */
  pagesGoneAfterFailure?: boolean;
  /** build/.web-build is there before the run, holding pages stamped for this very release. */
  leftUnpacked?: boolean;
  /** The first run is killed part way through the swap, before the nth rename, the update
   *  script with it; the second run is the one returned. */
  killedAtRename?: number;
  /** The first run is killed while git moves the checkout, before it writes the main key: files
   *  mixed, HEAD still the old commit. The next run must fail and move nothing; then the
   *  checkout is cleaned by hand, and the run after that is the one returned. */
  killedMidMove?: boolean;
  /** The release's tree has no scripts/fetch-web-build.ts: an older one. */
  noFetcher?: boolean;
  /** The restart-pending marker's path is in a directory that does not exist, so no write to it can succeed. */
  markerUnwritable?: boolean;
}

type Packages = Record<string, { version: string; dev?: true }>;

/** What a release publishes for a git install to take. Whole and signed unless it says otherwise. */
interface WebBuild {
  /** This asset is not published. */
  missing?: "web-build.tar.gz" | "web-build.txt" | "web-build.txt.sig";
  /** The line, when not the one for the tag at the update's commit and the archive. */
  line?: (tag: string, commit: string, archive: Buffer) => string;
  /** The line is signed by a key other than the one the install had before the update. */
  key?: "other";
  /** The archive that is signed and served, when not the packed pages. */
  archive?: () => Buffer;
  /** Served in place of the archive the line names. */
  swapped?: () => Buffer;
  /** This body never ends. */
  stall?: "web-build.tar.gz" | "web-build.txt";
  /** The node swapping the pages in is killed just before this rename. */
  diesAtRename?: number;
  /** These paths under build/.web-build cannot be renamed. With failOnce, on the first run only. */
  held?: string[];
}

interface Release {
  /** The manifest's bytes, when not the line for the tag at the update's commit. */
  manifest?: (tag: string, commit: string, before: string) => string;
  /** The bytes the signature is over, when not the manifest's: one changed after signing. */
  signed?: string;
  /** Signed by a key other than the installed one. */
  key?: "other";
  /** Whose signature the release also publishes, as release-commit.txt.next.sig. */
  next?: TestSigningKey;
  /** This asset is not published. */
  missing?: "release-commit.txt" | "release-commit.txt.sig";
  /** GitHub cannot be reached. */
  unreachable?: boolean;
  /** GitHub's redirect names this host instead of its asset host. */
  redirectTo?: string;
  /** The signature is padded past the size cap. */
  oversize?: boolean;
}

/** Put `keys` where a tree holds the ones it trusts. */
function trust(root: string, [main, also]: [TestSigningKey, TestSigningKey?]): void {
  write(root, "scripts/kiosk/release-signing.pub.pem", main.publicPem);
  const second = "scripts/kiosk/release-signing-also.pub.pem";
  if (also) write(root, second, also.publicPem);
  else fs.rmSync(path.join(root, second), { force: true });
}

/** One update, whole: what npm was asked to do, and the run's log as the result file carries it. */
function runUpdate(
  script: "update.sh" | "update.ps1",
  given: Case,
): { calls: string[]; steps: string[]; built: Record<"renderer" | "servicecue", string>; besidePages: string[]; live: Record<string, string>; pagesAtNpm: string[]; keptByFailure: string[]; fetchCalls: string[]; ancestor: string | null; marker: string | null; builtRev: string | null; updateLog: string; liveLog: string; head: string; before: string; second: string; log: string; unchanged: boolean; untried: boolean; status: number | null; readme: string; serverPid: number; restartPending: boolean; resultFile: string } {
  const c: Case = given.tip ? given : { tag: { name: NEXT, pushed: true }, ...given };
  const dir = scratchDir();
  const origin = path.join(dir, "origin.git");
  const repo = path.join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-b", "main");
  let ancestor: string | null = null;
  if (c.tagOnAncestor) {
    write(repo, "README.md", "zero\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "zero");
    git(repo, "tag", c.tagOnAncestor);
    ancestor = git(repo, "rev-parse", "HEAD").trim();
  }

  // What the scripts call from the checkout, and a manifest that never changes.
  for (const f of ["manifest-changed.ts", "build-inputs.ts", "build-tools.ts", "fetch-web-build.ts", "is-main.ts"]) write(repo, `scripts/${f}`, fs.readFileSync(path.join(SCRIPTS, f), "utf8"));
  if (c.brokenHelpers) {
    write(repo, "scripts/manifest-changed.ts", "process.exit(3);\n");
    write(repo, "scripts/build-inputs.ts", "process.exit(4);\n");
  }
  // What the release check runs from the installed tree, and the key it trusts.
  for (const f of ["update-gate.ts", "update-log-text.ts", "verify-release.ts"]) write(repo, `scripts/${f}`, fs.readFileSync(path.join(SCRIPTS, f), "utf8"));
  for (const f of ["release-tags.ts", "github-repo.ts"]) write(repo, `main/services/${f}`, fs.readFileSync(path.join(SCRIPTS, "..", "main", "services", f), "utf8"));
  trust(repo, c.trusts?.installed ?? [KEY]);
  if (c.brokenGate !== undefined) write(repo, "scripts/update-gate.ts", `${c.brokenGateSays ? `console.log(${JSON.stringify(c.brokenGateSays)}); ` : ""}process.exit(${c.brokenGate});\n`);
  if (c.brokenVerifier !== undefined) write(repo, "scripts/verify-release.ts", `process.exit(${c.brokenVerifier});\n`);
  write(repo, "package.json", `{"name":"x","version":"${c.installed ?? (c.tag ? INSTALLED : TIP_INSTALL)}","scripts":{}}\n`);
  const lockfile = (packages: Packages = {}) => `${JSON.stringify({ name: "x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0" }, ...packages } })}\n`;
  write(repo, "package-lock.json", lockfile(c.lock?.before));
  write(repo, ".gitignore", "build\nnode_modules\n");
  write(repo, "README.md", "first\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "push", "-q", "origin", "main");
  if (c.tagOnAncestor) git(repo, "push", "-q", "origin", c.tagOnAncestor);
  if (c.olderTagOnTrack) {
    git(repo, "tag", OLDER_SIGNED);
    git(repo, "push", "-q", "origin", OLDER_SIGNED);
  }

  // The checkout has been built before, on the commit it is on.
  const before = git(repo, "rev-parse", "HEAD").trim();
  write(repo, "build/renderer/index.html", "<display old>");
  for (const [name, version] of Object.entries(c.lock?.installed ?? {})) write(repo, `node_modules/${name}/package.json`, JSON.stringify({ version }));
  if (!c.noBuiltRecord) write(repo, "build/.built-rev", `${before}\n`);
  if (c.hasBundle !== false) write(repo, "build/servicecue/deploy.json", '{"build":"old"}');
  if (c.marker) write(repo, "build/servicecue.failed", `${c.marker === "this-commit" ? before : "0".repeat(40)}\nthe reason\n`);

  // The update lands: a second commit on origin, from another clone.
  const other = path.join(dir, "other");
  git(dir, "clone", "-q", origin, other);
  for (const f of c.changes) write(other, f, `changed ${f}\n`);
  if (c.keySwapped || c.newKeyInTree) write(other, "scripts/kiosk/release-signing.pub.pem", OTHER_KEY.publicPem);
  if (c.trusts) trust(other, c.trusts.release);
  if (c.lock?.after) write(other, "package-lock.json", lockfile(c.lock.after));
  if (c.noFetcher) fs.rmSync(path.join(other, "scripts/fetch-web-build.ts"));
  if (c.bump) write(other, "package.json", `{"name":"x","version":"${c.bump}","scripts":{}}\n`);
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "second");
  git(other, "push", "-q", "origin", "main");
  const second = git(other, "rev-parse", "HEAD").trim();
  if (c.tagMovedOffTrack) {
    git(other, "checkout", "-q", "--orphan", "elsewhere");
    git(other, "commit", "-q", "-m", "elsewhere");
    git(other, "tag", "-f", OLDER_SIGNED);
    git(other, "push", "-q", "-f", "origin", OLDER_SIGNED);
    git(other, "checkout", "-q", "main");
  }
  if (c.tag?.pushed) {
    git(other, "tag", c.tag.name);
    git(other, "push", "-q", "origin", c.tag.name);
  }

  if (c.leftUnpacked) {
    for (const [name, text] of Object.entries(pages("evil"))) write(repo, `build/.web-build/new/${name}`, text);
    write(repo, "build/.web-build/stamp", `${c.tag?.name} ${second}\n`);
  }
  if (c.aheadOfOrigin) {
    git(repo, "pull", "-q", "--ff-only", "origin", "main");
    write(repo, "local.txt", "local\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "local");
  }
  const bin = stubBin(dir);
  let manifest = "";
  if (c.tag) {
    const rel = c.release ?? {};
    const assets = path.join(dir, "assets");
    manifest = rel.manifest ? rel.manifest(c.tag.name, second, before) : `${c.tag.name} ${second}\n`;
    const key = rel.key === "other" || c.keySwapped ? OTHER_KEY : KEY;
    let sig = key.sign(rel.signed ?? manifest);
    if (rel.oversize) sig = Buffer.concat([sig, Buffer.alloc(5000)]);
    if (rel.missing !== "release-commit.txt") write(assets, `${c.tag.name}/release-commit.txt`, manifest);
    if (rel.missing !== "release-commit.txt.sig") {
      fs.mkdirSync(path.join(assets, c.tag.name), { recursive: true });
      fs.writeFileSync(path.join(assets, c.tag.name, "release-commit.txt.sig"), sig);
    }
    if (rel.next) fs.writeFileSync(path.join(assets, c.tag.name, "release-commit.txt.next.sig"), rel.next.sign(manifest));
    if (rel.unreachable) write(assets, ".unreachable", "");
    if (c.webBuild) {
      const web = c.webBuild;
      const archive = web.archive?.() ?? packedPages(dir, pages("new"));
      const line = web.line?.(c.tag.name, second, archive) ?? lineFor(c.tag.name, second, archive);
      const files = { "web-build.txt": line, "web-build.txt.sig": (web.key === "other" ? OTHER_KEY : KEY).sign(line), "web-build.tar.gz": web.swapped?.() ?? archive };
      fs.mkdirSync(path.join(assets, c.tag.name), { recursive: true });
      for (const [name, bytes] of Object.entries(files)) if (name !== web.missing) fs.writeFileSync(path.join(assets, c.tag.name, name), bytes);
      if (web.stall) write(assets, ".stall", web.stall);
      if (web.held) write(assets, ".held", web.held.map((h) => `build/.web-build/${h}`).join("\n"));
      if (web.diesAtRename) write(assets, ".die", `${web.diesAtRename} script`);
      if (c.killedAtRename) write(assets, ".die", `${c.killedAtRename} run ${process.pid}`);
    }
    if (c.tagMovedDuringVerify) {
      // A commit nothing signed, already in the checkout (an earlier fetch brought it).
      git(other, "checkout", "-q", "-b", "unsigned");
      write(other, "README.md", "UNSIGNED\n");
      git(other, "commit", "-q", "-am", "unsigned");
      git(other, "push", "-q", "origin", "unsigned");
      git(repo, "fetch", "-q", "origin", "unsigned");
      write(assets, ".move-tag", `${repo} ${c.tag.name} ${git(other, "rev-parse", "HEAD").trim()}`);
      git(other, "checkout", "-q", "main");
    }
    if (rel.redirectTo) write(assets, ".redirect", rel.redirectTo);
  }
  const server = !c.restart ? undefined : "start" in c.restart ? c.restart.start(repo) : { url: c.restart.url, serverPid: c.restart.serverPid ?? standInServer() };
  // The scripts the update runs are started by this path, through a link. node names a script by
  // its real path, so each must still know it is the one run (is-main.ts). A Mac's temporary
  // folder is behind a link and a Linux one is not, so the link is made here, not left to the machine.
  const repoByLink = path.join(scratchDir(), "repo");
  fs.symlinkSync(repo, repoByLink);
  const env = {
    ...process.env,
    // The stand-in npm first, then fakes that refuse anything a service manager or brew would
    // do, so no run can reach the machine's own.
    PATH: [bin, refusingBin(), process.env.PATH].join(path.delimiter),
    NODE_OPTIONS: `--import=${pathToFileURL(stubFetch(dir)).href}`,
    STAGE_UPDATE_REPO: repoByLink,
    STAGE_UPDATE_BRANCH: "main",
    STAGE_UPDATE_RESULT: path.join(dir, "result.json"),
    STAGE_UPDATE_PROGRESS: path.join(dir, "progress.json"),
    STAGE_UPDATE_LIVE_LOG: path.join(dir, "live.log"),
    STAGE_UPDATE_LOG: path.join(dir, "update.log"),
    STAGE_UPDATE_CHECKOUT: c.trackSwitch ? "1" : "",
    STAGE_UPDATE_DEFER_RESTART: c.restart ? "" : "1",
    STAGE_UPDATE_RESTART_PENDING: path.join(dir, c.markerUnwritable ? "missing/restart-pending" : "restart-pending"),
    ...(server ? { STAGE_UPDATE_SERVER_URL: server.url, STAGE_UPDATE_SERVER_PID: String(server.serverPid) } : {}),
    // Taken out of the environment before anything starts: the stand-in npm says so if it sees it.
    STAGE_UPDATE_EXIT_TOKEN: "FAKE-TOKEN-1",
    STAGE_UPDATE_TAG: c.tag?.name ?? "",
    STAGE_UPDATE_STEP_DOWN: c.stepDown ?? "",
    STAGE_UPDATE_ALLOW_UNSIGNED: c.allowUnsigned ? "1" : "",
    // What the server read from GitHub for the tag: the commit origin tagged, or another one.
    STAGE_UPDATE_TAG_COMMIT: c.tag?.commit === "the-tagged-one" ? second : c.tag?.commit === "another" ? before : "",
  };
  if (c.trustNewKey && c.tag) {
    // docs/ops/distribution.md, "Rotating it", for a git install.
    git(repo, "fetch", "-q", "--tags", "--force", "origin", "main");
    git(repo, "checkout", c.tag.name, "--", "scripts/kiosk/release-signing.pub.pem");
    git(repo, "commit", "-q", "-m", "Trust the new release signing key", "scripts/kiosk/release-signing.pub.pem");
  }
  const calls = path.join(dir, "npm-calls");
  const kept = path.join(repo, "build/.web-build/old");
  let keptByFailure: string[] = [];
  let status: number | null = null;
  const start = () =>
    script === "update.sh"
      ? spawnSync("bash", [path.join(SCRIPTS, "update.sh")], { env, encoding: "utf8" })
      : spawnSync("pwsh", ["-NoProfile", "-File", path.join(SCRIPTS, "update.ps1")], { env, encoding: "utf8" });
  const runOnce = (fails: boolean) => {
    const run = start();
    const log = fs.existsSync(path.join(dir, "live.log")) ? fs.readFileSync(path.join(dir, "live.log"), "utf8") : "";
    status = run.status;
    if (fails) assert.notEqual(run.status, 0, `${script} must fail: ${log}`);
    else assert.equal(run.status, 0, `${script}: ${run.stdout}${run.stderr}\n${log}`);
    const result = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8")) as { ok: boolean; log: string; unchanged?: boolean; untried?: boolean };
    assert.equal(result.ok, !fails, log);
    return result;
  };
  if (c.failOnce) {
    fs.writeFileSync(path.join(dir, "npm-fails"), `${c.failOnce}\n`);
    runOnce(true);
    assert.equal(git(repo, "rev-parse", "HEAD").trim(), second, "the failed run has moved the checkout to the new commit, as a real one does");
    fs.rmSync(path.join(dir, "npm-fails"));
    fs.rmSync(calls, { force: true });
    fs.rmSync(path.join(dir, "pages-at-npm"), { force: true });
    fs.rmSync(path.join(dir, "assets", ".held"), { force: true });
    keptByFailure = fs.existsSync(kept) ? fs.readdirSync(kept) : [];
    if (c.pagesGoneAfterFailure && c.tag) fs.rmSync(path.join(dir, "assets", c.tag.name, "web-build.txt"));
    if (c.revertAfterFailure) {
      git(other, "revert", "--no-edit", "HEAD");
      git(other, "push", "-q", "origin", "main");
    }
    if (c.resignAfterFailure && c.tag) fs.writeFileSync(path.join(dir, "assets", c.tag.name, "release-commit.txt.sig"), OTHER_KEY.sign(manifest));
  }
  if (c.killedAtRename) {
    assert.equal(start().signal, "SIGKILL", "the first run is killed part way");
    assert.ok(!fs.existsSync(path.join(dir, "result.json")), "a run that was killed has no result");
    assert.ok(!fs.existsSync(path.join(repo, "build/.built-rev")), "a run killed between the two swaps left a record of a finished build");
    assert.ok(fs.existsSync(path.join(repo, "build/.web-build")), "it left the folder it was working in");
    assert.ok(!fs.existsSync(calls), "nothing was installed or built yet");
    fs.rmSync(path.join(dir, "assets", ".die"));
  }
  if (c.killedMidMove) {
    // git runs a smudge filter as it writes a file: this one kills git, and the update script
    // that started it once its own parent is seen to be this process.
    const attributes = path.join(repo, ".git/info/attributes");
    fs.mkdirSync(path.dirname(attributes), { recursive: true });
    fs.writeFileSync(attributes, "scripts/kiosk/release-signing.pub.pem filter=die\n");
    git(repo, "config", "filter.die.smudge", `up=$(ps -o ppid= -p $PPID | tr -d ' '); [ "$(ps -o ppid= -p "$up" | tr -d ' ')" = ${process.pid} ] && kill -9 "$up" $PPID; cat`);
    assert.equal(start().signal, "SIGKILL", "the first run is killed part way");
    fs.rmSync(attributes);
    // What the server refuses to update from (updater.ts, "uncommitted changes").
    assert.notEqual(git(repo, "status", "--porcelain"), "", "the move had begun");
    const stuck = runOnce(true);
    assert.match(stuck.log, /git merge failed/);
    assert.match(stuck.log, /signed by the installed release signing key \(main, /, "the release is checked with HEAD's keys, not the files on disk");
    assert.equal(git(repo, "rev-parse", "HEAD").trim(), before);
    fs.rmSync(path.join(repo, ".git/index.lock"));
    git(repo, "checkout", "--", ".");
  }
  if (c.buildFails) fs.writeFileSync(path.join(dir, "npm-fails"), "run build\n");
  if (c.installFails) fs.writeFileSync(path.join(dir, "npm-fails"), `${CI_RUN}\n`);
  if (c.originGone) fs.renameSync(origin, `${origin}.gone`);
  const result = runOnce(c.fails === true);
  const serverPid = Number((env as Record<string, string | undefined>).STAGE_UPDATE_SERVER_PID ?? 0);
  const marker = path.join(repo, "build/servicecue.failed");
  const builtRev = path.join(repo, "build/.built-rev");
  const fetchCalls = path.join(dir, "fetch-calls");
  const steps = path.join(dir, "steps");
  const buildDir = path.join(repo, "build");
  /** Which build a page is from: "old", "new", "evil", or "gone". */
  const mark = (file: string) => (fs.existsSync(path.join(buildDir, file)) ? (/old|new|evil/.exec(fs.readFileSync(path.join(buildDir, file), "utf8"))?.[0] ?? "?") : "gone");
  return {
    // The step the update said it was at, at each npm call and at the pages' download.
    steps: fs.existsSync(steps) ? [...fs.readFileSync(steps, "utf8").matchAll(/"step":"(\w+)"/g)].map((m) => m[1]!) : [],
    built: { renderer: mark("renderer/index.html"), servicecue: mark("servicecue/deploy.json") },
    // Every file of the pages in use, and what the server would have served at each npm call.
    live: Object.fromEntries(["renderer", "servicecue"].flatMap((f) => (fs.existsSync(path.join(buildDir, f)) ? fs.readdirSync(path.join(buildDir, f), { recursive: true, encoding: "utf8" }).map((n) => path.join(f, n)) : [])).filter((n) => fs.statSync(path.join(buildDir, n)).isFile()).map((n) => [n, fs.readFileSync(path.join(buildDir, n), "utf8")])),
    pagesAtNpm: fs.existsSync(path.join(dir, "pages-at-npm")) ? fs.readFileSync(path.join(dir, "pages-at-npm"), "utf8").trim().split("\n") : [],
    keptByFailure,
    besidePages: fs.readdirSync(buildDir).filter((n) => n !== "renderer" && n !== "servicecue").sort(),
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [],
    fetchCalls: fs.existsSync(fetchCalls) ? fs.readFileSync(fetchCalls, "utf8").trim().split("\n") : [],
    ancestor,
    marker: fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : null,
    builtRev: fs.existsSync(builtRev) ? fs.readFileSync(builtRev, "utf8").trim() : null,
    updateLog: fs.readFileSync(path.join(dir, "update.log"), "utf8"),
    // The live log as the run left it: what follows the result file is only here.
    liveLog: fs.existsSync(path.join(dir, "live.log")) ? fs.readFileSync(path.join(dir, "live.log"), "utf8") : "",
    serverPid,
    restartPending: fs.existsSync(path.join(dir, "restart-pending")),
    head: git(repo, "rev-parse", "HEAD").trim(),
    before,
    second,
    log: result.log,
    resultFile: path.join(dir, "result.json"),
    unchanged: result.unchanged === true,
    untried: result.untried === true,
    status,
    readme: fs.readFileSync(path.join(repo, "README.md"), "utf8"),
  };
}

const SCRIPT_LIST: ["update.sh" | "update.ps1", boolean | string][] = [
  ["update.sh", true],
  ["update.ps1", pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
];

for (const [script, available] of SCRIPT_LIST) {
  describe(`${script}, run whole`, { skip: available === true ? false : String(available) }, () => {
    test("a renderer change builds, and does not reinstall", () => {
      assert.deepEqual(runUpdate(script, { changes: ["renderer/app/x.tsx"] }).calls, ["run build"]);
    });

    test("a change to the page's Worker builds", () => {
      assert.deepEqual(runUpdate(script, { changes: ["publish/servicecue/src/hub.ts"] }).calls, ["run build"]);
    });

    test("a change to a module the interface and the page share builds", () => {
      assert.deepEqual(runUpdate(script, { changes: ["main/services/clamp.ts"] }).calls, ["run build"]);
    });

    test("a change to docs only builds nothing", () => {
      assert.deepEqual(runUpdate(script, { changes: ["docs/ops/x.md", "README.md"] }).calls, []);
    });

    test("a checkout with no page bundle and no failure marker reinstalls and builds even for docs", () => {
      assert.deepEqual(runUpdate(script, { changes: ["docs/ops/x.md"], hasBundle: false }).calls, [CI_BUILD, "run build"]);
    });

    test("a missing bundle that the last build failed to make, on this commit, is not retried for docs, and the marker follows the commit", () => {
      const r = runUpdate(script, { changes: ["docs/ops/x.md"], hasBundle: false, marker: "this-commit" });
      assert.deepEqual(r.calls, []);
      assert.equal(r.marker, `${r.head}\nthe reason\n`, "the marker still names the commit the checkout is on, so the next update can tell");
    });

    test("a build input still builds, marker or not", () => {
      assert.deepEqual(runUpdate(script, { changes: ["publish/servicecue/src/hub.ts"], hasBundle: false, marker: "this-commit" }).calls, ["run build"]);
    });

    test("a marker from an older commit is not trusted: the bundle is retried", () => {
      assert.deepEqual(runUpdate(script, { changes: ["docs/ops/x.md"], hasBundle: false, marker: "older-commit" }).calls, [CI_BUILD, "run build"]);
    });

    test("a change helper that exits without answering reinstalls and builds, even for docs, and the log says which", () => {
      const r = runUpdate(script, { changes: ["docs/ops/x.md"], brokenHelpers: true });
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
      // manifest-changed failing already forces the build, so only the log can show build-inputs was heard.
      assert.match(r.log, /\[update\] manifest-changed\.ts exited 3 - reinstalling and rebuilding/);
      assert.match(r.log, /\[update\] build-inputs\.ts exited 4 - rebuilding/);
    });

    test("a checkout with no record of its last finished build reinstalls and builds, even for docs", () => {
      const r = runUpdate(script, { changes: ["docs/ops/x.md"], noBuiltRecord: true });
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
      assert.match(r.log, /\[update\] no record of a finished install and build \(build\/\.built-rev\) - reinstalling and rebuilding/);
    });

    // The failed run has already moved HEAD to the new commit, so a retry that judged from
    // HEAD would find nothing changed, skip the work and report success on an unbuilt tree.
    test("a retry after a failed npm ci reinstalls and builds", () => {
      assert.deepEqual(runUpdate(script, { changes: ["package-lock.json"], failOnce: CI_BUILD }).calls, [CI_BUILD, "run build"]);
    });

    test("a retry after a failed build reinstalls and builds", () => {
      assert.deepEqual(runUpdate(script, { changes: ["renderer/app/x.tsx"], failOnce: "run build" }).calls, [CI_BUILD, "run build"]);
    });

    // The failed run left the checkout on the release, so the retry's move is no move at
    // all. Its release is still checked exactly as the first run's was, before anything
    // is installed or built: a retry is not a way past the signature.
    test("a retry after a failed build checks the release's signature again before it builds", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], failOnce: "run build" });
      const manifests = r.fetchCalls.filter((c) => c.startsWith(`${DOWNLOAD}${NEXT}/release-commit.txt `));
      assert.equal(manifests.length, 2, `the retry did not download the signed manifest again: ${r.fetchCalls.join("\n")}`);
      assert.match(r.log, new RegExp(`\\[update\\] release-commit\\.txt is signed by the installed release signing key \\(main, SHA-256 [0-9a-f]{12}\\) and names ${esc(NEXT)} at ${r.second.slice(0, 12)}`));
    });

    test("a retry after a failed build refuses a release whose signature no longer verifies, and builds nothing", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], failOnce: "run build", resignAfterFailure: true, fails: true });
      assert.match(r.log, /release-commit\.txt\.sig does not verify against the installed release signing key/);
      assert.deepEqual(r.calls, [], "the retry installed or built a release whose signature did not verify");
    });

    // npm ci empties node_modules before it fails. A retry landing on a commit whose lockfile
    // matches the last finished build's would find nothing to install, if that record survived.
    test("a retry after a failed npm ci reinstalls, even onto a commit that undoes the update", () => {
      // A retry that lands on another commit: the tip, followed by hand with the override.
      const r = runUpdate(script, { changes: ["package-lock.json"], failOnce: CI_BUILD, revertAfterFailure: true, tip: true, allowUnsigned: true });
      assert.notEqual(r.head, r.second, "the retry landed on the revert");
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
    });

    // ---- the pages the release was built with, taken instead of built ----

    const page = { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true } };
    const NEW = { renderer: "new", servicecue: "new" };
    const OLD = { renderer: "old", servicecue: "old" };
    /** The pages in use before the update, whole, and as the stand-in npm records them. */
    const OLD_LIVE = { "renderer/index.html": "<display old>", "servicecue/deploy.json": '{"build":"old"}' };
    const OLD_AT_NPM = '<display old>{"build":"old"}';
    const VITE = { "node_modules/vite": { version: "8.0.0", dev: true as const } };
    const TSX = { "node_modules/tsx": { version: "4.0.0" } };

    test("a release's own pages are taken, checked, and nothing is built", () => {
      const r = runUpdate(script, { ...page, webBuild: {} });
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.built, NEW);
      assert.deepEqual(r.besidePages, [".built-rev"], "nothing it worked with is left");
      assert.equal(r.builtRev, r.second);
      assert.deepEqual(r.steps, ["pages"], "a download is not said to be a build");
      assert.match(r.log, new RegExp(`^\\[update\\] checked the pages ${esc(NEXT)} was built with \\(5 files\\): web-build\\.txt is signed by the installed release signing key and names web-build\\.tar\\.gz$`, "m"));
      assert.match(r.log, new RegExp(`^\\[update\\] using the pages ${esc(NEXT)} was built with$`, "m"));
      assert.doesNotMatch(r.log, /npm run build|building the pages here/);
      for (const call of r.fetchCalls) assert.match(call, / redirect=manual signal=true$/);
    });

    test("with the pages taken, only what the server runs is installed", () => {
      const r = runUpdate(script, { ...page, webBuild: {}, noBuiltRecord: true });
      assert.deepEqual(r.calls, [CI_RUN]);
      assert.deepEqual(r.steps, ["pages", "install"]);
      const changed = runUpdate(script, { ...page, webBuild: {}, lock: { before: { ...TSX, ...VITE }, after: { "node_modules/tsx": { version: "5.0.0" }, ...VITE }, installed: {} } });
      assert.deepEqual(changed.calls, [CI_RUN]);
      // Swapped in last: whatever the install does, the server beside it still has the old pages.
      assert.deepEqual(changed.pagesAtNpm, [OLD_AT_NPM]);
      assert.deepEqual(changed.built, NEW);
    });

    const RUNS_NEWER = { before: { ...TSX, ...VITE }, after: { "node_modules/tsx": { version: "5.0.0" }, ...VITE }, installed: {} };

    test("an install that fails after the pages were taken leaves the old pages in use, and nothing beside them", () => {
      const r = runUpdate(script, { ...page, webBuild: {}, lock: RUNS_NEWER, installFails: true, fails: true });
      assert.deepEqual(r.calls, [CI_RUN]);
      assert.match(r.log, /\[update\] checked the pages /);
      assert.match(r.log, /npm ci failed/);
      assert.deepEqual(r.live, OLD_LIVE);
      assert.deepEqual(r.besidePages, [], "no record of a finished build, and no pages waiting");
    });

    test("pages an earlier run left unpacked are not swapped in by a run that took none", () => {
      const r = runUpdate(script, { changes: ["docs/ops/x.md"], webBuild: {}, leftUnpacked: true });
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.live, OLD_LIVE);
    });

    test("with the pages taken, a lockfile that changed only build tools installs nothing", () => {
      const r = runUpdate(script, { ...page, webBuild: {}, lock: { before: { ...TSX, ...VITE }, after: { ...TSX, "node_modules/vite": { version: "9.0.0", dev: true } }, installed: { tsx: "4.0.0", vite: "8.0.0" } } });
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.built, NEW);
      assert.equal(r.builtRev, r.second);
      assert.match(r.log, /\[update\] only build tools changed, and the pages came built . skipping npm ci/);
    });

    test("taking the pages settles a build that had failed to make the ServiceCue page", () => {
      const r = runUpdate(script, { ...page, webBuild: {}, hasBundle: false, marker: "this-commit" });
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.built, NEW);
      assert.equal(r.marker, null, "the marker says the page is missing, and it is there");
    });

    /** Pages that are not taken: the box builds, the update succeeds, and one line says why. */
    const builds = (webBuild: WebBuild, why: string | RegExp, more: Partial<Case> = {}, calls = ["run build"]) => {
      const r = runUpdate(script, { ...page, webBuild, ...more });
      assert.equal(r.head, r.second, "the update is installed all the same");
      assert.deepEqual(r.calls, calls);
      assert.equal(r.builtRev, r.second);
      const said = r.log.split("\n").filter((l) => l.endsWith(" - building the pages here"));
      assert.equal(said.length, 1, r.log);
      assert.match(said[0]!, why instanceof RegExp ? why : new RegExp(`^\\[update\\] ${esc(why)} - building the pages here$`));
      assert.doesNotMatch(r.log, /using the pages|signed-url-token/);
      assert.ok(!r.besidePages.includes(".web-build"), "what it was working with is left");
      return r;
    };
    /** Refused before anything in build/ is touched, which the stand-in npm does not build over. */
    const refusedPages = (webBuild: WebBuild, why: string | RegExp, more?: Partial<Case>) => {
      const r = builds(webBuild, why, more);
      assert.deepEqual(r.built, OLD);
      return r;
    };

    for (const missing of ["web-build.txt", "web-build.txt.sig", "web-build.tar.gz"] as const) {
      test(`a release with no ${missing} builds here`, () => {
        const r = refusedPages({ missing }, `could not download ${missing} for ${NEXT} (HTTP 404)`);
        assert.equal(r.steps.at(-1), "build", "the step for a build is a build's");
      });
    }

    test("pages whose line is signed by another key are not taken", () => {
      refusedPages({ key: "other" }, "web-build.txt.sig does not verify against the installed release signing key");
    });

    // The key is the one the install had before it moved. The release's tree holds another.
    test("a release that changes the signing key has its pages checked with the key installed before it", () => {
      const r = runUpdate(script, { ...page, newKeyInTree: true, webBuild: {} });
      assert.deepEqual([r.calls, r.built], [[], NEW], r.log);
      builds({ key: "other" }, "web-build.txt.sig does not verify against the installed release signing key", { newKeyInTree: true });
    });

    // A failed run has already moved the checkout, so the retry's "installed before" is the
    // release itself. Its manifest is signed again here with the release's own key, so that
    // the retry gets as far as the pages; signed with the old one, it is refused before the move.
    test("a retry after a failed update to a release that changed the key refuses the pages the first run would have taken, and builds", () => {
      const r = runUpdate(script, { ...page, changes: ["package-lock.json"], newKeyInTree: true, webBuild: {}, failOnce: CI_RUN, resignAfterFailure: true });
      assert.match(r.log, /web-build\.txt\.sig does not verify against the installed release signing key - building the pages here/);
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
    });

    test("another release's signed line does not vouch for these pages", () => {
      refusedPages({ line: (_tag, commit, archive) => lineFor(OLDER_SIGNED, commit, archive) }, new RegExp(`the signed web-build\\.txt names '${esc(OLDER_SIGNED)} [0-9a-f ]+', not ${esc(NEXT)} at [0-9a-f]{40} -`));
      refusedPages({ line: (tag, _commit, archive) => lineFor(tag, "0".repeat(40), archive) }, new RegExp(`the signed web-build\\.txt names '${esc(NEXT)} 0{40} [0-9a-f]+', not ${esc(NEXT)} at [0-9a-f]{40} -`));
    });

    test("an archive other than the one the signed line names is not unpacked", () => {
      refusedPages({ swapped: () => tar() }, new RegExp(`web-build\\.tar\\.gz for ${esc(NEXT)} is not the archive its signed web-build\\.txt names \\(SHA-256 [0-9a-f]{12}, not [0-9a-f]{12}\\) -`));
    });

    // Signed, so only the reader can refuse these. fetch-web-build.test.ts has every form.
    for (const [label, entry, why] of [
      ["a path that leaves the folder", { name: "renderer/../../../escaped" }, "holds 'renderer/../../../escaped', which is not a plain relative path"],
      ["a symbolic link", { name: "renderer/link", type: "2", link: "../.." }, "holds 'renderer/link', which is not a plain file or folder"],
      ["a file beside the two folders", { name: ".built-rev", body: "x" }, "holds '.built-rev', which is not under renderer/ or servicecue/"],
    ] as [string, Entry, string][]) {
      test(`an archive with ${label} is refused whole`, () => {
        refusedPages({ archive: () => tar(entry) }, `web-build.tar.gz for ${NEXT} ${why}`);
      });
    }

    test("an archive over the size cap is refused by what arrives", () => {
      refusedPages({ archive: () => randomBytes(32 * 1024 * 1024 + 1) }, `web-build.tar.gz for ${NEXT} is larger than ${32 * 1024 * 1024} bytes`);
    });

    test("a small archive that unpacks past the cap is refused", () => {
      refusedPages({ archive: () => gzipSync(Buffer.alloc(129 * 1024 * 1024)) }, `web-build.tar.gz for ${NEXT} unpacks to more than 128 MB`);
    });

    test("a download that never ends is given up, on one limit for the three", () => {
      refusedPages({ stall: "web-build.tar.gz" }, `could not download web-build.tar.gz for ${NEXT} in time (the built pages have 60 s in all)`);
    });

    // Rename 3 takes the old servicecue/ away, with the new renderer/ in place.
    test("a script killed between the two swaps is followed by a build, and leaves nothing behind", () => {
      const r = builds({ diesAtRename: 3 }, new RegExp(`the check of the built pages \\(scripts/fetch-web-build\\.ts place\\) exited -?\\d+ without deciding -`));
      assert.equal(r.built.renderer, "new", "killed after the first swap");
    });

    const HELD = "could not put build/servicecue in place (EPERM)";

    test("a swap that fails for the second folder puts both back, and builds", () => {
      const r = builds({ held: ["new/servicecue"] }, HELD);
      assert.deepEqual(r.live, OLD_LIVE);
      assert.deepEqual(r.pagesAtNpm, [OLD_AT_NPM]);
    });

    test("a swap that fails after an install without the build tools installs them, then builds", () => {
      const r = builds({ held: ["new/servicecue"] }, HELD, { lock: RUNS_NEWER }, [CI_RUN, CI_BUILD, "run build"]);
      assert.deepEqual(r.live, OLD_LIVE);
      assert.deepEqual(r.steps, ["pages", "install", "install", "build"]);
    });

    test("a swap that fails after an install that was skipped installs the build tools, then builds", () => {
      // Skipped because only build tools changed: the update needs them after all.
      const tools = builds({ held: ["new/servicecue"] }, HELD, { lock: { before: { ...TSX, ...VITE }, after: { ...TSX, "node_modules/vite": { version: "9.0.0", dev: true } }, installed: { tsx: "4.0.0", vite: "8.0.0" } } }, [CI_BUILD, "run build"]);
      assert.match(tools.log, /only build tools changed, and the pages came built/);
      // Skipped because nothing changed, on a box an earlier update left without them.
      const none = builds({ held: ["new/servicecue"] }, HELD, { lock: { before: { ...TSX, ...VITE }, installed: { tsx: "4.0.0" } } }, [CI_BUILD, "run build"]);
      assert.match(none.log, /node_modules does not have vite@8\.0\.0, which a build needs - installing the build tools first/);
      // The new build tool is an optional one, whose absence scripts/build-tools.ts lets pass: the update knows it is needed.
      const optional = { ...TSX, ...VITE, "node_modules/faster": { version: "1.0.0", dev: true as const, optional: true as const } };
      builds({ held: ["new/servicecue"] }, HELD, { lock: { before: { ...TSX, ...VITE }, after: optional, installed: { tsx: "4.0.0", vite: "8.0.0" } } }, [CI_BUILD, "run build"]);
    });

    // The swap and the put-back both fail, and so does the build: the old folder is only in
    // build/.web-build/old, and stays there. The next update that succeeds removes it.
    for (const [how, more, calls, log] of [
      ["takes its pages", {}, [CI_RUN], /using the pages/],
      ["builds them", { pagesGoneAfterFailure: true }, [CI_BUILD, "run build"], /building the pages here/],
    ] as [string, Partial<Case>, string[], RegExp][]) {
      test(`old pages that could not be put back outlast a failed build, and the next update that ${how} puts them back first and leaves no copy`, () => {
        const r = runUpdate(script, { ...page, webBuild: { held: ["new/servicecue", "old/servicecue"] }, failOnce: "run build", ...more });
        assert.deepEqual(r.keptByFailure, ["servicecue"], "the only copy was removed, or never kept");
        assert.deepEqual(r.calls, calls);
        assert.match(r.log, log);
        assert.equal(r.pagesAtNpm[0], OLD_AT_NPM, "back in use before anything else");
        assert.deepEqual(r.besidePages, [".built-rev"]);
      });
    }

    test("an update killed between the two swaps leaves no record of a build, and the next one does the work again", () => {
      const r = runUpdate(script, { ...page, webBuild: {}, killedAtRename: 3 });
      assert.deepEqual(r.calls, [CI_RUN], "with no record, everything it runs is installed again");
      assert.deepEqual(r.built, NEW);
      assert.deepEqual(r.besidePages, [".built-rev"]);
    });

    test("a box with no build tools installs them before it builds, dependencies unchanged or not", () => {
      const lock = { before: { ...TSX, ...VITE }, installed: { tsx: "4.0.0" } };
      const r = runUpdate(script, { ...page, webBuild: { missing: "web-build.txt" }, lock });
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
      assert.match(r.log, /\[update\] node_modules does not have vite@8\.0\.0, which a build needs - installing the build tools first/);
      // The tools an earlier update skipped: there, and old.
      assert.deepEqual(runUpdate(script, { ...page, webBuild: { key: "other" }, lock: { ...lock, installed: { tsx: "4.0.0", vite: "7.0.0" } } }).calls, [CI_BUILD, "run build"]);
      // All there: the build needs no install.
      assert.deepEqual(runUpdate(script, { ...page, webBuild: { key: "other" }, lock: { ...lock, installed: { tsx: "4.0.0", vite: "8.0.0" } } }).calls, ["run build"]);
    });

    test("a box with no build tools that has nothing to build installs nothing", () => {
      const r = runUpdate(script, { changes: ["docs/ops/x.md"], webBuild: {}, lock: { before: { ...TSX, ...VITE }, installed: { tsx: "4.0.0" } } });
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.fetchCalls.filter((c) => c.includes("web-build")), [], "pages it does not need are not downloaded");
      assert.deepEqual(r.built, OLD);
    });

    test("a branch tip has no built pages: it builds, and asks for none", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tip: true, allowUnsigned: true, lock: { before: VITE, installed: {} } });
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
      assert.deepEqual(r.fetchCalls, []);
      assert.doesNotMatch(r.log, /building the pages here/);
    });

    test("a release from before there were built pages is built, and the log says so", () => {
      const r = runUpdate(script, { ...page, noFetcher: true });
      assert.deepEqual(r.calls, ["run build"]);
      assert.match(r.log, new RegExp(`\\[update\\] ${esc(NEXT)} is from before releases carried their built pages - building them here`));
    });

    test("a finished update records the commit it installed and built", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"] });
      assert.deepEqual(r.calls, ["run build"]);
      assert.equal(r.builtRev, r.second, "build/.built-rev names the commit the build finished on");
    });

    // The persisted update log's line for each run, which an operator greps in /log.
    test("the update log names an update an update, and a track switch a track switch", () => {
      assert.match(runUpdate(script, { changes: ["README.md"] }).updateLog, /\[update\.(sh|ps1)\] ==== update on main finished: success ====/);
      assert.match(runUpdate(script, { changes: ["README.md"], trackSwitch: true }).updateLog, /\[update\.(sh|ps1)\] ==== track-switch on main finished: success ====/);
    });

    test("a pinned release tag on origin is where the checkout lands", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true } });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`\\[update\\] now on release ${esc(NEXT)}`));
    });

    test("a pinned release tag at the commit GitHub names is where the checkout lands", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true, commit: "the-tagged-one" } });
      assert.equal(r.head, r.second);
    });

    test("a fetched tag at a commit other than the one GitHub names fails the run, and nothing moves", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true, commit: "another" }, fails: true });
      assert.equal(r.head, r.before, "the checkout must not move to a tag GitHub does not name");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.match(r.log, new RegExp(`\\[update\\] release tag ${esc(NEXT)} is at [0-9a-f]{12} after the fetch, but GitHub names [0-9a-f]{12} for it - refusing`));
    });

    test("a restart the server holds leaves the new build installed, a restart pending, and the server running", async () => {
      const g = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      try {
        const r = runUpdate(script, { changes: ["README.md"], restart: { url: g.url } });
        assert.equal(r.head, r.second, "the build is installed");
        assert.equal(alive(r.serverPid), true, "the server must not be restarted during a service");
        assert.equal(r.restartPending, true, "the restart waits for the operator");
        assert.match(r.log, /\[update\] restart held: the server says a service is under way/);
      } finally {
        g.close();
      }
    });

    // The marker is how the app learns at once that a restart waits. Without one the server
    // reads this run's files as a restart on its way, and gives up on it after its bound.
    test("a held restart whose marker cannot be written says so, and the server still ends up offering it", async (t) => {
      const g = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      try {
        const r = runUpdate(script, { changes: ["README.md"], restart: { url: g.url }, markerUnwritable: true });
        assert.equal(alive(r.serverPid), true);
        assert.match(
          script === "update.sh" ? r.liveLog : r.updateLog,
          /\[update(\.ps1)?\] could not write the restart-pending marker at .*missing.restart-pending; the app offers the restart in Settings only after a few minutes/,
        );
        // The server's own monitor, on what the script left.
        const said = recordConsole(t);
        t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
        let run: ReturnType<ConstructorParameters<typeof RunMonitor>[0]["run"]> = { phase: "updating", step: "pull" };
        const monitor = new RunMonitor({ run: () => run, set: (phase, step) => void (run = { phase, step }), broadcast: () => {}, restartPending: () => r.restartPending });
        monitor.prepare(null);
        fs.copyFileSync(r.resultFile, path.join(DATA, "update-result.json"));
        fs.writeFileSync(path.join(DATA, "update-live.log"), r.liveLog);
        monitor.follow({} as ReturnType<typeof spawn>);
        for (let i = 0; i < 200; i++) t.mock.timers.tick(1000);
        assert.deepEqual([run.phase, run.step, monitor.restartWaits], ["idle", null, true], "the page says the server is restarting for ever");
        // update.ps1 writes no live log, only update.log.
        const why = script === "update.sh" ? /it last said: could not write the restart-pending marker at .*restart-pending; the app offers/ : /has exited; see update\.log\)$/;
        assert.match(said.text("log").find((l) => /did not happen/.test(l)) ?? "", why, "the line says why");
      } finally {
        g.close();
      }
    });

    test("a restart the server allows goes ahead", async () => {
      const g = await gate({ mayRestart: true, reasons: [] });
      try {
        const r = runUpdate(script, { changes: ["README.md"], restart: { url: g.url } });
        assert.equal(exited(r.serverPid), true, "the server is signalled to restart");
        assert.equal(r.restartPending, false);
      } finally {
        g.close();
      }
    });

    // A server that exited mid-update frees its pid, and the restart must not end
    // whatever holds the number by then.
    test("a server pid that names another process by the restart is not signalled", async () => {
      const trigger = path.join(scratchDir(), "now");
      const stranger = recycledServer(trigger);
      const g = await gate({ mayRestart: true, reasons: [] }, trigger);
      try {
        const r = runUpdate(script, { changes: ["README.md"], restart: { url: g.url, serverPid: stranger.pid } });
        assert.equal(r.head, r.second, "the build is installed");
        assert.equal(alive(stranger.pid), true, "the process holding the old server's pid must not be signalled");
        assert.equal(r.restartPending, true, "the restart is left pending, so a server still running does not wait on it forever");
        assert.match(
          script === "update.sh" ? r.liveLog : r.updateLog,
          new RegExp(`not signalling pid ${stranger.pid}, which is no longer the server this update started beside`),
        );
      } finally {
        g.close();
        stranger.end();
      }
    });

    // The whole restart: the script signals the server it started beside, a busy node
    // process as the real one is, and the service manager's stand-in brings it back
    // on the commit the update installed.
    test("a restart the server allows brings it back on the new version", () => {
      let sup: ReturnType<typeof supervisedServer> | undefined;
      try {
        const r = runUpdate(script, {
          changes: ["README.md"],
          bump: NEXT.slice(1),
          tag: { name: NEXT, pushed: true, commit: "the-tagged-one" },
          restart: {
            start: (repo) => {
              sup = supervisedServer(repo);
              assert.equal(versionAt(sup.url), INSTALLED, "the server answers with the version it started on");
              return sup;
            },
          },
        });
        assert.ok(sup);
        const s = sup;
        assert.equal(r.head, r.second, "the update is installed");
        assert.equal(exited(r.serverPid), true, "the old server is signalled and gone");
        const next = waitFor(() => s.started()[1], "restarted server");
        assert.notEqual(next, r.serverPid);
        assert.equal(alive(next), true, "the restarted server runs");
        assert.equal(waitFor(() => versionAt(s.url), "answer from the restarted server"), NEXT.slice(1), "and answers with the new version");
        assert.equal(r.restartPending, false, "nothing is left pending");
      } finally {
        sup?.end();
      }
    });

    test("a server that refuses the connection is down, and is restarted: there is nothing to interrupt", async () => {
      const r = runUpdate(script, { changes: ["README.md"], restart: { url: await nobody() } });
      assert.equal(exited(r.serverPid), true);
      assert.match(r.log, /\[update\] the server refused the may-restart question/);
    });

    test("a pinned release tag missing from origin fails the run, and the branch tip is not installed", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: false }, fails: true });
      assert.equal(r.head, r.before, "the checkout must not move to the branch tip");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.match(r.log, new RegExp(`\\[update\\] release tag ${esc(NEXT)} is not on origin after the fetch - refusing`));
    });

    // ---- the release is ours: its signed manifest, checked before the checkout moves ----

    test("a release whose signed manifest verifies is installed, and the log says it was checked", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true } });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`\\[update\\] release-commit\\.txt is signed by the installed release signing key \\(main, SHA-256 [0-9a-f]{12}\\) and names ${esc(NEXT)} at ${r.second.slice(0, 12)}`));
      // GitHub, then its asset host, for each of the two files; never more than one hop, never unbounded.
      assert.deepEqual(r.fetchCalls.filter((c) => c.includes("/release-commit.txt")).map((c) => c.split(" ")[0].replace(/\?.*/, "")), [
        `${DOWNLOAD}${NEXT}/release-commit.txt`,
        `https://release-assets.githubusercontent.com/${NEXT}/release-commit.txt`,
        `${DOWNLOAD}${NEXT}/release-commit.txt.sig`,
        `https://release-assets.githubusercontent.com/${NEXT}/release-commit.txt.sig`,
      ]);
      // Redirects by hand, under a timeout: the cap and the timeout themselves are scripts/verify-release.test.ts's.
      for (const call of r.fetchCalls) assert.match(call, / redirect=manual signal=true$/);
    });

    /** A refused release: the run fails, the checkout stays where it was, nothing is built, and the log says why. */
    const refused = (c: Omit<Case, "fails">, why: RegExp) => {
      const r = runUpdate(script, { ...c, fails: true });
      assert.equal(r.head, r.before, "the checkout must not move");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.match(r.log, why);
      assert.doesNotMatch(r.log, /now on release/);
      return r;
    };
    const next = { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true } };
    const refusing = `- refusing ${esc(NEXT)}; nothing was changed`;

    test("a manifest changed after it was signed is refused", () => {
      refused({ ...next, release: { signed: `${NEXT} ${"0".repeat(40)}\n` } }, new RegExp(`\\[update\\] release-commit\\.txt\\.sig does not verify against the installed release signing key ${refusing}`));
    });

    test("a manifest signed by another key is refused", () => {
      refused({ ...next, release: { key: "other" } }, /release-commit\.txt\.sig does not verify against the installed release signing key - refusing/);
    });

    test("an update that brings its own signing key is checked against the installed one, and refused", () => {
      refused({ ...next, keySwapped: true }, /release-commit\.txt\.sig does not verify against the installed release signing key - refusing/);
    });

    test("a box stranded by a key rotation recovers with the documented commands, and still verifies the release", () => {
      const r = runUpdate(script, { ...next, keySwapped: true, trustNewKey: true, trackSwitch: true });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`release-commit\\.txt is signed by the installed release signing key \\(main, SHA-256 [0-9a-f]{12}\\) and names ${esc(NEXT)}`));
    });

    for (const [label, installed] of [
      ["brings a spare key", [KEY]],
      ["comes after the spare key", [KEY, OTHER_KEY]],
    ] as const) {
      test(`an update that ${label} is checked with the main key and installed`, () => {
        const r = runUpdate(script, { ...next, trusts: { installed: [...installed], release: [KEY, OTHER_KEY] } });
        assert.equal(r.head, r.second);
        assert.match(r.log, new RegExp(`release-commit\\.txt is signed by the installed release signing key \\(main, SHA-256 [0-9a-f]{12}\\) and names ${esc(NEXT)} at ${r.second.slice(0, 12)}$`, "m"));
      });
    }

    // A change of signing key: the checkout moves to a tree that trusts other keys, npm ci
    // fails, and the retry checks the same release with the keys of the tree it is now in.
    for (const [label, installed, release, by, asked] of [
      ["makes the new key the main one", [KEY, OTHER_KEY], [OTHER_KEY, KEY], ["also", KEY], ["release-commit.txt", "release-commit.txt.sig"]],
      ["stops trusting the old key", [OTHER_KEY, KEY], [OTHER_KEY], ["main", OTHER_KEY], ["release-commit.txt", "release-commit.txt.sig", "release-commit.txt.next.sig"]],
    ] as const) {
      test(`an update that ${label} is installed, and a retry after a failed npm ci checks it with the keys it brought`, () => {
        const r = runUpdate(script, { changes: ["package-lock.json"], failOnce: CI_BUILD, trusts: { installed: [...installed], release: [...release] }, release: { next: OTHER_KEY } });
        assert.equal(r.head, r.second);
        assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
        const fingerprint = createHash("sha256").update(createPublicKey(by[1].publicPem).export({ type: "spki", format: "der" })).digest("hex").slice(0, 12);
        assert.match(r.log, new RegExp(`^\\[update\\] release-commit\\.txt is signed by the installed release signing key \\(${by[0]}, SHA-256 ${fingerprint}\\) and names ${esc(NEXT)} at ${r.second.slice(0, 12)}$`, "m"));
        // The first run needs only the first signature; the retry, what its own keys call for.
        const downloads = r.fetchCalls.filter((c) => c.startsWith(`${DOWNLOAD}${NEXT}/release-commit.txt`)).map((c) => c.split(" ")[0]!.split("/").pop());
        assert.deepEqual(downloads, ["release-commit.txt", "release-commit.txt.sig", ...asked]);
      });
    }

    test("an update killed while the checkout moves to new keys leaves the old commit's in force, and works again once the checkout is cleaned", () => {
      const r = runUpdate(script, { changes: ["package-lock.json"], killedMidMove: true, trusts: { installed: [KEY, OTHER_KEY], release: [OTHER_KEY, KEY] } });
      assert.equal(r.head, r.second);
      assert.deepEqual(r.calls, [CI_BUILD, "run build"]);
      assert.match(r.log, /signed by the installed release signing key \(main, /);
    });

    test("a second key that cannot be used stops nothing the main key signed, and is said on the line that says who signed the release, or why it was refused", () => {
      const notAKey = { ...OTHER_KEY, publicPem: OTHER_KEY.privatePem };
      const trusts: Case["trusts"] = { installed: [KEY, notAKey], release: [KEY] };
      const said = "; the second release signing key \\(scripts/kiosk/release-signing-also\\.pub\\.pem\\) is not one RSA public key, so it was not used";
      const r = runUpdate(script, { ...next, trusts });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`names ${esc(NEXT)} at ${r.second.slice(0, 12)}${said}$`, "m"));
      refused({ ...next, trusts, release: { key: "other" } }, new RegExp(`does not verify against the installed release signing key${said} ${refusing}`));
    });

    test("a signed manifest naming another commit is refused", () => {
      refused({ ...next, release: { manifest: (tag, _commit, before) => `${tag} ${before}\n` } }, new RegExp(`the signed manifest names '${esc(NEXT)} [0-9a-f]{40}', not ${esc(NEXT)} at [0-9a-f]{40} ${refusing}`));
    });

    test("a signed manifest naming another tag is refused", () => {
      refused({ ...next, release: { manifest: (_tag, commit) => `${OLDER_SIGNED} ${commit}\n` } }, new RegExp(`the signed manifest names '${esc(OLDER_SIGNED)} [0-9a-f]{40}', not ${esc(NEXT)} at`));
    });

    // A body that is no manifest, whose signature does not verify: whatever is in the way
    // of GitHub. Refused all the same, saying how much came back and how it starts.
    for (const [label, body, came] of [
      ["an empty manifest", "", "0 bytes"],
      ["an HTML page for its manifest", "<!DOCTYPE html><html><body>Bad gateway</body></html>\n", "53 bytes, starts '??DOCTYPE html??html??body?Bad gateway?/...'"],
    ] as const) {
      test(`a release served ${label} is refused`, () => {
        refused({ ...next, release: { manifest: () => body, signed: "other bytes" } }, new RegExp(`\\[update\\] release-commit\\.txt for ${esc(NEXT)} came back empty or unreadable ${esc(`(${came})`)} ${refusing}`));
      });
    }

    test("a release with no signature is refused", () => {
      refused({ ...next, release: { missing: "release-commit.txt.sig" } }, new RegExp(`could not download release-commit\\.txt\\.sig for ${esc(NEXT)} \\(HTTP 404\\) ${refusing}`));
    });

    test("a release with no manifest is refused", () => {
      refused({ ...next, release: { missing: "release-commit.txt" } }, new RegExp(`could not download release-commit\\.txt for ${esc(NEXT)} \\(HTTP 404\\) ${refusing}`));
    });

    test("a download that fails is refused: no way past a check that could not be made", () => {
      refused({ ...next, release: { unreachable: true } }, new RegExp(`could not download release-commit\\.txt for ${esc(NEXT)} \\(ECONNREFUSED\\) ${refusing}`));
    });

    test("a redirect anywhere but GitHub's asset host is refused, and not followed", () => {
      const r = refused({ ...next, release: { redirectTo: "release-assets.githubusercontent.com.example.net" } }, /GitHub sent the download of release-commit\.txt for .* to https:\/\/release-assets\.githubusercontent\.com\.example\.net\/.*, which is not its release asset host - refusing/);
      assert.equal(r.fetchCalls.length, 1, "only the GitHub request was made");
      assert.doesNotMatch(r.log, /signed-url-token/, "the redirect's query string is not logged");
    });

    test("an asset larger than the cap is refused", () => {
      refused({ ...next, release: { oversize: true } }, new RegExp(`release-commit\\.txt\\.sig for ${esc(NEXT)} is larger than 4096 bytes ${refusing}`));
    });

    // ---- which versions may be installed at all ----

    test("a tag older than the first signed release is refused", () => {
      refused({ changes: ["renderer/app/x.tsx"], tag: { name: UNSIGNED_ERA, pushed: true } }, new RegExp(`\\[update\\] ${esc(UNSIGNED_ERA)} is older than ${esc(FIRST_SIGNED)}, the first release with a signed manifest - refusing a rollback`));
    });

    test("the override set by hand installs a tag older than the first signed release, unverified, and says so", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: UNSIGNED_ERA, pushed: true }, release: { missing: "release-commit.txt" }, allowUnsigned: true, noFetcher: true });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`\\[update\\] ${esc(UNSIGNED_ERA)} is older than ${esc(FIRST_SIGNED)}, the first release with a signed manifest: installing it unverified over v${esc(INSTALLED)} because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`));
      assert.deepEqual(r.fetchCalls, [], "nothing to download: no release before the first signed one has a manifest");
    });

    test("a release older than the installed version is refused, signed or not", () => {
      refused({ changes: ["renderer/app/x.tsx"], tag: { name: OLDER_SIGNED, pushed: true } }, new RegExp(`\\[update\\] ${esc(OLDER_SIGNED)} is older than the installed v${esc(INSTALLED)} - refusing a downgrade; nothing was changed`));
    });

    test("the override set by hand installs an older signed release, still checks its signature, and says so", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: OLDER_SIGNED, pushed: true }, allowUnsigned: true });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`\\[update\\] ${esc(OLDER_SIGNED)} is older than the installed v${esc(INSTALLED)}: allowed because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`));
      assert.match(r.log, /release-commit\.txt is signed by the installed release signing key/);
      refused({ changes: ["renderer/app/x.tsx"], tag: { name: OLDER_SIGNED, pushed: true }, allowUnsigned: true, release: { key: "other" } }, /does not verify against the installed release signing key - refusing/);
    });

    test("a rollback to an older release the checkout is built on moves it there only as a checkout, and never reports a move that did not happen", () => {
      const rollback = { changes: ["renderer/app/x.tsx"], tag: { name: UNSIGNED_ERA, pushed: false }, tagOnAncestor: UNSIGNED_ERA, allowUnsigned: true };
      // A fast-forward to an ancestor succeeds and moves nothing.
      const r = refused(rollback, new RegExp(`\\[update\\] the checkout is not at ${esc(UNSIGNED_ERA)} \\([0-9a-f]{12}\\) after the move \\(a fast-forward cannot go back; STAGE_UPDATE_CHECKOUT=1 moves it\\) - refusing`));
      assert.doesNotMatch(r.log, /nothing was changed/);
      // The documented rollback, with STAGE_UPDATE_CHECKOUT=1, lands on the tag.
      const done = runUpdate(script, { ...rollback, trackSwitch: true });
      assert.equal(done.head, done.ancestor);
      assert.match(done.log, new RegExp(`\\[update\\] now on release ${esc(UNSIGNED_ERA)}`));
    });

    test("following a tip the checkout is already past fails rather than reporting an update it did not make", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tip: true, allowUnsigned: true, aheadOfOrigin: true, fails: true });
      assert.notEqual(r.head, r.second, "the checkout stays on its own commit");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.match(r.log, /\[update\] the checkout is not at origin\/main \([0-9a-f]{12}\) after the move \(a fast-forward cannot go back; STAGE_UPDATE_CHECKOUT=1 moves it\) - refusing/);
    });

    test("a track switch steps down to the release it was given, checks its signature, and names both versions", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: OLDER_SIGNED, pushed: true }, trackSwitch: true, stepDown: OLDER_SIGNED });
      assert.equal(r.head, r.second);
      assert.match(r.log, new RegExp(`\\[update\\] the track switch to main steps down from v${esc(INSTALLED)} to ${esc(OLDER_SIGNED)}, the newest release on main: allowed for this switch only`));
      assert.match(r.log, /release-commit\.txt is signed by the installed release signing key/);
      refused({ changes: ["renderer/app/x.tsx"], tag: { name: OLDER_SIGNED, pushed: true }, trackSwitch: true, stepDown: OLDER_SIGNED, release: { key: "other" } }, /does not verify against the installed release signing key - refusing/);
    });

    test("the track-switch permission moves nothing but the switch it was given for", () => {
      const older = { changes: ["renderer/app/x.tsx"], tag: { name: OLDER_SIGNED, pushed: true } };
      // An ordinary update carrying it, as an inherited environment would.
      refused({ ...older, stepDown: OLDER_SIGNED }, /refusing a downgrade \(a step down is allowed only on a track switch\)/);
      // A switch whose permission names another release.
      refused({ ...older, trackSwitch: true, stepDown: NEXT }, new RegExp(`refusing a downgrade \\(this track switch may step down only to ${esc(NEXT)}\\)`));
      // A switch to main may not step down to a prerelease, which main never offers.
      refused({ changes: ["renderer/app/x.tsx"], tag: { name: FIRST_SIGNED, pushed: true }, trackSwitch: true, stepDown: FIRST_SIGNED }, new RegExp(`refusing a downgrade \\(${esc(FIRST_SIGNED)} is not a release on main\\)`));
      // Never below the first signed release.
      refused({ changes: ["renderer/app/x.tsx"], tag: { name: UNSIGNED_ERA, pushed: true }, trackSwitch: true, stepDown: UNSIGNED_ERA }, /the first release with a signed manifest - refusing a rollback/);
    });

    test("with no release tag and the override, a track that has releases refuses to follow its tip", () => {
      refused({ changes: ["renderer/app/x.tsx"], tip: true, allowUnsigned: true, olderTagOnTrack: true }, new RegExp(`\\[update\\] no release tag was given, but main has releases \\(newest ${esc(OLDER_SIGNED)}\\) - refusing to follow its tip unverified; nothing was changed`));
    });

    test("an origin that moves the release tags off the branch cannot lead a box onto its tip", () => {
      for (const installed of [INSTALLED, TIP_INSTALL]) {
        refused(
          { changes: ["renderer/app/x.tsx"], tip: true, installed, olderTagOnTrack: true, tagMovedOffTrack: true },
          /\[update\] no release tag was given - refusing to follow the tip of main unverified \(to follow it on purpose, run the update by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1\); nothing was changed/,
        );
      }
      // The override set by hand follows it on purpose, and says it is unverified.
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tip: true, installed: INSTALLED, olderTagOnTrack: true, tagMovedOffTrack: true, allowUnsigned: true });
      assert.equal(r.head, r.second);
      assert.match(r.log, /\[update\] following the tip of origin\/main UNVERIFIED, because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set/);
    });

    test("only a release check's explicit pass installs a pinned release: every other exit refuses, said or silent, 3 included", () => {
      const said = "[update] something the release check printed";
      // The unverified go-ahead is kept for a hand run with the override alone, and silent
      // it refuses there too. Without the override a tip is refused like a pinned release.
      refused({ changes: ["renderer/app/x.tsx"], tip: true, allowUnsigned: true, brokenGate: 3 }, /\[update\] the release check \(scripts\/update-gate\.ts\) exited 3 without deciding - refusing; nothing was changed/);
      refused({ ...next, brokenGate: 3, allowUnsigned: true }, /\[update\] the release check \(scripts\/update-gate\.ts\) exited 3 without deciding - refusing; nothing was changed/);
      refused({ changes: ["renderer/app/x.tsx"], tip: true, brokenGate: 3, brokenGateSays: said }, /\[update\] the release check \(scripts\/update-gate\.ts\) let origin\/main through unverified without STAGE_UPDATE_ALLOW_UNSIGNED=1 - refusing; nothing was changed/);
      // Its reason is a line of its own that starts with "[update] ", in both scripts:
      // the tag anywhere else in what it printed is not a decision.
      for (const status of [1, 3]) {
        refused({ ...next, allowUnsigned: true, brokenGate: status, brokenGateSays: "node: [update] a crash that quotes the tag" }, new RegExp(`\\[update\\] the release check \\(scripts/update-gate\\.ts\\) exited ${status} without deciding - refusing; nothing was changed`));
      }
      for (const status of [1, 2, 3, 7, 42]) {
        for (const says of [undefined, said]) {
          const why =
            status === 1 && says
              ? /\[update\] something the release check printed/
              : status === 3 && says
                ? new RegExp(`\\[update\\] the release check \\(scripts/update-gate\\.ts\\) let ${esc(NEXT)} through unverified without STAGE_UPDATE_ALLOW_UNSIGNED=1 - refusing; nothing was changed`)
                : new RegExp(`\\[update\\] the release check \\(scripts/update-gate\\.ts\\) exited ${status} without deciding - refusing; nothing was changed`);
          const r = refused({ ...next, brokenGate: status, brokenGateSays: says }, why);
          assert.deepEqual(r.fetchCalls, [], `exit ${status}${says ? " with output" : ""}: nothing is downloaded`);
        }
      }
      // The pass: said or silent, it still has the release verified, and installs it.
      for (const says of [undefined, said]) {
        const r = runUpdate(script, { ...next, brokenGate: 0, brokenGateSays: says });
        assert.equal(r.head, r.second);
        assert.match(r.log, /release-commit\.txt is signed by the installed release signing key/, "exit 0 still verifies the release");
      }
    });

    test("installs the commit it verified, even when the tag moves while the signature downloads", () => {
      const r = runUpdate(script, { ...next, tagMovedDuringVerify: true });
      assert.equal(r.head, r.second, "the checkout is on the signed commit");
      assert.equal(r.readme, "first\n", "nothing of the unsigned commit is in the tree");
      assert.match(r.log, new RegExp(`names ${esc(NEXT)} at ${r.second.slice(0, 12)}`));
      assert.match(r.log, new RegExp(`\\[update\\] git merge --ff-only ${r.second} \\(${esc(NEXT)}\\)`));
    });

    test("a track switch moves to the commit it verified, even when the tag moves while the signature downloads", () => {
      const r = runUpdate(script, { ...next, trackSwitch: true, tagMovedDuringVerify: true });
      assert.equal(r.head, r.second, "the checkout is on the signed commit");
      assert.equal(r.readme, "first\n", "nothing of the unsigned commit is in the tree");
      assert.match(r.log, new RegExp(`\\[update\\] git checkout -B main ${r.second} \\(${esc(NEXT)}\\)`));
    });

    test("a checkout already past the newest release has nothing to install, and does not fail", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: NEXT, pushed: true }, installed: NEXT.slice(1), aheadOfOrigin: true });
      assert.notEqual(r.head, r.second, "the checkout stays on its own commit");
      assert.equal(r.unchanged, true, "the result says nothing was installed");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.deepEqual(r.fetchCalls, [], "nothing is downloaded");
      assert.match(r.log, new RegExp(`\\[update\\] this install is newer than ${esc(NEXT)}, the latest release; it will update at the next one - nothing was changed`));
      assert.match(r.updateLog, /finished: nothing to do/);
      assert.equal(r.restartPending, false, "no restart is waiting");
    });

    test("a signature check that cannot decide refuses, and says so, whatever it exits with, a silent 0 included", () => {
      for (const status of [0, 1, 3]) {
        refused({ ...next, brokenVerifier: status }, new RegExp(`\\[update\\] the signature check \\(scripts/verify-release\\.ts\\) exited ${status} without deciding ${refusing}`));
      }
    });

    // A run that changed nothing because it could not read is untried: the app tries the
    // release again at its next scheduled time. One that failed after it moved is not.
    test("a fetch that fails changes nothing and says the release was not tried (untried), exit status 1 as before", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], originGone: true, fails: true });
      assert.equal(r.untried, true, r.log);
      assert.equal(r.status, 1);
      assert.equal(r.head, r.before, "the checkout moved");
      assert.deepEqual(r.calls, []);
    });

    test("a build that fails is a real failure, not untried", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], buildFails: true, fails: true });
      assert.equal(r.untried, false, r.log);
      assert.equal(r.head, r.second);
    });

    test("with no release tag, a track that has never released follows its tip only with the override, and says it is unverified", () => {
      for (const installed of [INSTALLED, TIP_INSTALL]) {
        refused({ changes: ["renderer/app/x.tsx"], tip: true, installed }, /\[update\] no release tag was given - refusing to follow the tip of main unverified/);
      }
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tip: true, allowUnsigned: true });
      assert.equal(r.head, r.second);
      assert.match(r.log, /\[update\] following the tip of origin\/main UNVERIFIED, because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set/);
      assert.deepEqual(r.fetchCalls, []);
    });
  });
}

// An older install's update script calls the .mjs paths, and reads both the answer and the exit
// status, so each forwarder must pass on its arguments, its input and its target's exit status.
describe("the .mjs forwarders older update scripts call", () => {
  const run = (file: string, args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, file), ...args], { cwd: path.dirname(SCRIPTS), input, encoding: "utf8" });
    return { status: r.status, stdout: r.stdout };
  };

  test("manifest-changed.mjs passes its arguments through", () => {
    assert.deepEqual(run("manifest-changed.mjs", ["HEAD", "HEAD"]), { status: 0, stdout: '{"deps":false,"manifest":false,"runtime":false}' });
    assert.deepEqual(run("manifest-changed.mjs", ["HEAD", "HEAD"]), run("manifest-changed.ts", ["HEAD", "HEAD"]));
  });

  test("build-inputs.mjs passes its input through", () => {
    assert.deepEqual(run("build-inputs.mjs", [], "README.md\n"), { status: 0, stdout: "false" });
    assert.deepEqual(run("build-inputs.mjs", [], "renderer/app/x.tsx\n"), { status: 0, stdout: "true" });
  });

  for (const name of ["manifest-changed", "build-inputs"]) {
    test(`${name}.mjs exits with its target's status`, () => {
      const dir = scratchDir();
      fs.copyFileSync(path.join(SCRIPTS, `${name}.mjs`), path.join(dir, `${name}.mjs`));
      write(dir, `${name}.ts`, "process.exit(3);\n");
      assert.equal(spawnSync(process.execPath, [path.join(dir, `${name}.mjs`)], { input: "", encoding: "utf8" }).status, 3);
    });
  }
});

// install.sh and install.ps1 are the tarball installs' update scripts, and end the
// same way. They cannot run whole here (they download a release), so their
// may-restart function is run on its own against the same answers, and held to
// the same text as update.sh's and update.ps1's so the copies cannot drift.
/** A function as written in a script: from the line `start` matches to the first `}` alone on a line. */
const fn = (file: string, start: RegExp): string => {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const from = lines.findIndex((l) => start.test(l));
  assert.ok(from >= 0, `${file} has no ${start}`);
  const to = lines.findIndex((l, i) => i > from && l === "}");
  return lines.slice(from, to + 1).join("\n");
};

describe("the installers ask before they restart, as the update scripts do", () => {
  const ROOT = path.dirname(SCRIPTS);
  const bashFn = (file: string) => fn(file, /^may_restart\(\) \{$/);
  const psFn = (file: string) => fn(file, /^function Ask-MayRestart \{$/);

  test("install.sh and update.sh carry the same function; install.ps1 and update.ps1 too", () => {
    assert.equal(bashFn(path.join(ROOT, "install.sh")), bashFn(path.join(SCRIPTS, "update.sh")));
    assert.equal(psFn(path.join(ROOT, "install.ps1")), psFn(path.join(SCRIPTS, "update.ps1")));
  });

  const env = (url: string, pid?: number) => ({ ...process.env, STAGE_UPDATE_SERVER_URL: url, STAGE_UPDATE_SERVER_PID: pid === undefined ? "" : String(pid) });
  const bashIn = (file: string) => (url: string, pid?: number) =>
    runAsync("bash", ["-c", `set -euo pipefail; ${bashFn(file)}\nif out="$(may_restart)"; then echo "go|$out"; else echo "hold|$out"; fi`], env(url, pid));
  const psIn = (file: string) => (url: string, pid?: number) =>
    runAsync("pwsh", ["-NoProfile", "-Command", `${psFn(file)}\n$g = Ask-MayRestart; "$(if ($g[0]) { 'go' } else { 'hold' })|$($g[1])"`], env(url, pid));
  const runBash = bashIn(path.join(ROOT, "install.sh"));
  const runPs = psIn(path.join(ROOT, "install.ps1"));

  // One rule, four copies: each is run as written in its own file, so a copy that reads an
  // answer differently is red here even while the text checks above pass. The server sends
  // compact JSON; anything else a proxy or a future server could send must not split them.
  // An answer decides whatever the server's pid says; only a failure to ask looks at the pid.
  // So each answer is asked three ways: with the server's process running, gone, and unknown.
  const ANSWERS: [string, number, string, "go" | "hold"][] = [
    ["compact JSON allowing it", 200, '{"mayRestart":true,"reasons":[]}', "go"],
    ["spaced JSON allowing it", 200, '{"mayRestart": true, "reasons": []}', "go"],
    ["JSON across lines allowing it", 200, '{\n  "mayRestart" : true\n}', "go"],
    ["JSON refusing it", 200, '{"mayRestart":false,"reasons":["A PCO service is live"]}', "hold"],
    ["the string \"true\"", 200, '{"mayRestart":"true"}', "hold"],
    ["another key's case", 200, '{"MayRestart":true}', "hold"],
    ["an empty answer", 200, "", "hold"],
    ["a page that is not JSON", 200, "<html>mayRestart</html>", "hold"],
    ["an error status carrying a yes", 500, '{"mayRestart":true}', "hold"],
    ["a redirect", 302, "", "hold"],
  ];
  const copies: [string, (url: string, pid?: number) => Promise<string>, boolean | string][] = [
    ["install.sh", runBash, true],
    ["scripts/update.sh", bashIn(path.join(SCRIPTS, "update.sh")), true],
    ["install.ps1", runPs, pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
    ["scripts/update.ps1", psIn(path.join(SCRIPTS, "update.ps1")), pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
  ];
  for (const [name, run, available] of copies) {
    test(`${name} reads every answer by the one rule`, { skip: available === true ? false : String(available) }, async () => {
      const pids: [string, number | undefined][] = [
        ["running", standInServer()],
        ["gone", gonePid()],
        ["unknown", undefined],
      ];
      const got = await Promise.all(
        ANSWERS.map(async ([label, status, body]) => {
          const g = await rawGate(status, body);
          try {
            return await Promise.all(pids.map(async ([state, pid]) => `${label}, server ${state}: ${(await run(g.url, pid)).split("|")[0]}`));
          } finally {
            g.close();
          }
        }),
      );
      assert.deepEqual(
        got.flat(),
        ANSWERS.flatMap(([label, , , want]) => pids.map(([state]) => `${label}, server ${state}: ${want}`)),
      );
    });
  }

  const shells: [string, (url: string, pid?: number) => Promise<string>, boolean | string][] = [
    ["install.sh", runBash, true],
    ["install.ps1", runPs, pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
  ];
  for (const [name, run, available] of shells) {
    const skip = available === true ? false : String(available);
    test(`${name}: held during a service, allowed otherwise, and allowed when the server refuses the connection`, { skip }, async () => {
      const hold = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      const go = await gate({ mayRestart: true, reasons: [] });
      try {
        const live = standInServer();
        assert.match(await run(hold.url, live), /^hold\|restart held: the server says a service is under way/);
        assert.equal(await run(go.url, live), "go|");
        assert.match(await run(await nobody(), live), /^go\|the server refused the may-restart question[^:]*: it is down/);
      } finally {
        hold.close();
        go.close();
      }
    });

    // A slow server is not a down one. Each case waits out the 10 s ask, so they run at once.
    test(`${name}: a server that accepts and never answers holds while its process runs, and restarts once it is gone`, { skip }, async () => {
      const busy = await silent();
      try {
        const [whileRunning, unknown, gone] = await Promise.all([run(busy.url, standInServer()), run(busy.url), run(busy.url, gonePid())]);
        assert.match(whileRunning, /^hold\|restart held: the server did not answer whether it may restart \(.+\) but its process \(pid \d+\) is still running/);
        assert.match(unknown, /^hold\|restart held: the server did not answer whether it may restart \(.+\) and no server pid was given/);
        assert.match(gone, /^go\|could not ask the server whether it may restart \(.+\) and its process \(pid \d+\) has exited; restarting/);
      } finally {
        busy.close();
      }
    });
  }
});

// The restart signals the server's pid, and a server that exits during an update
// frees that number for any other process. Each script reads the server's identity
// as it starts and signals only while the pid still names it. Four copies of one
// pair of functions, each run here as written in its own file.
describe("the scripts signal only the server they started beside", () => {
  const ROOT = path.dirname(SCRIPTS);
  const bashFns = (file: string) =>
    [/^take_exit_token\(\) \{$/, /^server_identity\(\) \{$/, /^request_server_exit\(\) \{$/, /^stop_server\(\) \{$/].map((re) => fn(file, re)).join("\n");
  const psFns = (file: string) =>
    [/^function Read-ExitToken \{$/, /^function Get-ServerIdentity \{$/, /^function Request-ServerExit \{$/, /^function Stop-Server \{$/].map((re) => fn(file, re)).join("\n");

  test("install.sh and update.sh carry the same functions; install.ps1 and update.ps1 too", () => {
    assert.equal(bashFns(path.join(ROOT, "install.sh")), bashFns(path.join(SCRIPTS, "update.sh")));
    assert.equal(psFns(path.join(ROOT, "install.ps1")), psFns(path.join(SCRIPTS, "update.ps1")));
  });

  // An operator who changes the system time zone mid-update must not make the server
  // fail its own match. Linux reads /proc, which has no time zone, so this can only go
  // red where the ps branch runs (macOS); there ps prints lstart in local time unless
  // the script pins TZ.
  for (const file of [path.join(ROOT, "install.sh"), path.join(SCRIPTS, "update.sh")]) {
    test(`${path.relative(ROOT, file)} reads the same identity in any time zone`, async () => {
      const pid = standInServer();
      const read = (tz: string) =>
        runAsync("bash", ["-c", `set -euo pipefail; ${bashFns(file)}\nserver_identity`], { ...process.env, TZ: tz, STAGE_UPDATE_SERVER_PID: String(pid) });
      const [utc, tokyo] = await Promise.all([read("UTC"), read("Asia/Tokyo")]);
      assert.notEqual(utc, "", "the identity is read");
      assert.equal(tokyo, utc);
    });
  }

  type Between = "nothing" | "it becomes another program" | "it was not identified" | "a second passes";
  /** Reads the identity, lets `between` happen, then stops: "<signalled|kept>|<what it said>". */
  const bashIn = (file: string) => (pid: number, between: Between, trigger: string, marker: string) =>
    runAsync(
      "bash",
      [
        "-c",
        `set -euo pipefail; ${bashFns(file)}\nSERVER_ID="$(server_identity)"\n` +
          (between === "it becomes another program" ? `: >"${trigger}"; sleep 0.5\n` : between === "it was not identified" ? `SERVER_ID=""\n` : between === "a second passes" ? "sleep 1\n" : "") +
          `if out="$(stop_server)"; then echo "signalled|"; else echo "kept|$out"; fi`,
      ],
      { ...process.env, STAGE_UPDATE_SERVER_PID: String(pid), STAGE_UPDATE_RESTART_PENDING: marker },
    );
  const psIn = (file: string) => (pid: number, between: Between, trigger: string, marker: string) =>
    runAsync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `${psFns(file)}\n$script:ServerId = Get-ServerIdentity\n` +
          (between === "it becomes another program"
            ? `New-Item -ItemType File -Path '${trigger}' | Out-Null; Start-Sleep -Milliseconds 500\n`
            : between === "it was not identified"
              ? `$script:ServerId = ""\n`
              : between === "a second passes"
                ? "Start-Sleep -Seconds 1\n"
                : "") +
          // What it says when it stops the server is the next describe's: here, only whether.
          `$s = Stop-Server; if ($s[0]) { "signalled|" } else { "kept|$($s[1])" }`,
      ],
      { ...process.env, STAGE_UPDATE_SERVER_PID: String(pid), STAGE_UPDATE_RESTART_PENDING: marker },
    );
  const copies: [string, ReturnType<typeof bashIn>, boolean | string][] = [
    ["install.sh", bashIn(path.join(ROOT, "install.sh")), true],
    ["scripts/update.sh", bashIn(path.join(SCRIPTS, "update.sh")), true],
    ["install.ps1", psIn(path.join(ROOT, "install.ps1")), pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
    ["scripts/update.ps1", psIn(path.join(SCRIPTS, "update.ps1")), pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
  ];
  for (const [name, run, available] of copies) {
    test(`${name} signals the server it started beside, and nothing else`, { skip: available === true ? false : String(available) }, async () => {
      const dir = scratchDir();
      const same = recycledServer(path.join(dir, "never"));
      const becomes = recycledServer(path.join(dir, "now"));
      const unknown = recycledServer(path.join(dir, "never"));
      const marker = (n: string) => path.join(dir, `pending-${n}`);
      try {
        const [a, b, c] = await Promise.all([
          run(same.pid, "nothing", path.join(dir, "never"), marker("a")),
          run(becomes.pid, "it becomes another program", path.join(dir, "now"), marker("b")),
          run(unknown.pid, "it was not identified", path.join(dir, "never"), marker("c")),
        ]);
        assert.equal(a, "signalled|");
        assert.equal(exited(same.pid), true, "the server it started beside is signalled");
        assert.equal(
          b,
          `kept|not signalling pid ${becomes.pid}, which is no longer the server this update started beside: that process has exited, and the number may now be another process's; the new build is installed and waits for a restart from Settings`,
        );
        assert.equal(alive(becomes.pid), true, "the process that holds the pid now is not");
        assert.match(c, new RegExp(`^kept\\|restart held: the server's process \\(pid ${unknown.pid}\\) could not be identified when this update started`));
        assert.equal(alive(unknown.pid), true, "a server it could not identify is not signalled");
        assert.deepEqual(["a", "b", "c"].map((n) => fs.existsSync(marker(n))), [false, true, true], "what is not signalled leaves the restart pending, for the operator");
      } finally {
        for (const p of [same, becomes, unknown]) p.end();
      }
    });

    // Every other stand-in here is an idle sleep, whose every stat holds still; a
    // server is busy for the second between the two reads.
    test(`${name} says when the restart it leaves pending cannot be marked`, { skip: available === true ? false : String(available) }, async () => {
      const dir = scratchDir();
      const pid = standInServer();
      const marker = path.join(dir, "missing", "pending");
      assert.equal(
        await run(pid, "it was not identified", path.join(dir, "never"), marker),
        `kept|restart held: the server's process (pid ${pid}) could not be identified when this update started, so it is not signalled; the new build is installed, but the restart-pending marker at ${marker} could not be written, so the app offers the restart in Settings only after a few minutes`,
      );
      assert.equal(alive(pid), true);
    });

    test(`${name} signals a busy server it started beside`, { skip: available === true ? false : String(available) }, async () => {
      const dir = scratchDir();
      const pid = busyServer(dir);
      assert.equal(await run(pid, "a second passes", path.join(dir, "never"), path.join(dir, "pending")), "signalled|");
      assert.equal(exited(pid), true, "the busy server is signalled");
      assert.equal(fs.existsSync(path.join(dir, "pending")), false);
    });
  }
});

// The installers' swap path, run whole: the call to the may-restart function is
// what a test of the function alone cannot see. A stand-in curl (install.sh) or
// stand-in cmdlets (install.ps1) serve a fixture release in place of GitHub and
// pass the may-restart question through to a real server.
//
// install.ps1 is not quite whole: off Windows its Administrator check cannot run
// (WindowsIdentity throws), so that one expression is replaced with $true, and
// its junction is made as a symlink. Everything from the download to the restart
// is the real script. Windows PowerShell 5.1 itself is not run here.
describe("the installers' swap path asks before it restarts", () => {
  const ROOT = path.dirname(SCRIPTS);
  const VERSION = "1.0.1";
  const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win-x64"];
  /** The pages a release carries for git installs, listed first: a packaged install takes its own archive. */
  const NOT_ARCHIVES = ["web-build.tar.gz", "web-build.txt", "web-build.txt.sig"];

  /** A release archive holding a runtime, and its sha256. */
  function fixture(dir: string): { archive: string; digest: string } {
    const pkg = path.join(dir, "pkg");
    fs.mkdirSync(pkg, { recursive: true });
    for (const f of ["node", "node.exe"]) writeShim(pkg, f, "#!/bin/sh\n");
    const archive = path.join(dir, "fixture.tar.gz");
    const tar = spawnSync("tar", ["-czf", archive, "-C", pkg, "."], { encoding: "utf8" });
    assert.equal(tar.status, 0, tar.stderr);
    const sum = spawnSync("shasum", ["-a", "256", archive], { encoding: "utf8" });
    const digest = sum.status === 0 ? sum.stdout.split(" ")[0] : spawnSync("sha256sum", [archive], { encoding: "utf8" }).stdout.split(" ")[0];
    assert.match(digest, /^[0-9a-f]{64}$/);
    return { archive, digest };
  }

  function runInstall(script: "install.sh" | "install.ps1", url: string, server?: number, opts: { markerUnwritable?: boolean; taskFails?: boolean } = {}) {
    const dir = scratchDir();
    const { archive, digest } = fixture(dir);
    const prefix = path.join(dir, "prefix");
    fs.mkdirSync(prefix);
    const serverPid = server ?? standInServer();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      STAGE_UPDATE_MODE: "swap",
      STAGE_VERSION: `v${VERSION}`,
      STAGE_PREFIX: prefix,
      STAGE_DATA: path.join(dir, "data"),
      STAGE_USER: os.userInfo().username,
      STAGE_UPDATE_RESULT: path.join(dir, "result.json"),
      STAGE_UPDATE_PROGRESS: path.join(dir, "progress.json"),
      STAGE_UPDATE_LIVE_LOG: path.join(dir, "live.log"),
      STAGE_UPDATE_RESTART_PENDING: path.join(dir, opts.markerUnwritable ? "missing/restart-pending" : "restart-pending"),
      // No server comes back here: with taskFails, the scheduled task cannot be started either.
      ...(opts.taskFails ? { STAGE_UPDATE_COMEBACK_WAIT_SEC: "1", TASK_FAILS: "1" } : {}),
      STAGE_UPDATE_DEFER_RESTART: "",
      STAGE_UPDATE_SERVER_URL: url,
      STAGE_UPDATE_SERVER_PID: String(serverPid),
      // The stand-ins below record it if anything the installer starts inherits it.
      STAGE_UPDATE_EXIT_TOKEN: "FAKE-TOKEN-1",
      STAGE_UPDATE_EXIT_WAIT_SEC: "2",
    };
    const leaked = path.join(dir, "token-leaked");
    let run;
    if (script === "install.sh") {
      // The releases API's pretty-printed form, which install.sh reads line by line.
      const release = path.join(dir, "release.json");
      fs.writeFileSync(
        release,
        `{\n  "tag_name": "v${VERSION}",\n  "assets": [\n` +
          [...NOT_ARCHIVES.map((n) => [n, "0".repeat(64)]), ...PLATFORMS.map((p) => [`stage-utility-${VERSION}-${p}.tar.gz`, digest])].map(([n, d]) => `    {\n      "name": "${n}",\n      "digest": "sha256:${d}"\n    }`).join(",\n") +
          `\n  ]\n}\n`,
      );
      const realCurl = spawnSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).stdout.trim();
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      writeShim(
        bin,
        "curl",
        `[ -z "$STAGE_UPDATE_EXIT_TOKEN" ] || echo "curl $*" >> "${leaked}"
case "$*" in
  *127.0.0.1*) exec "${realCurl}" "$@" ;;
  *api.github.com*) cat "${release}" ;;
  *releases/download*) while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done; cp "${archive}" "$out" ;;
  *) echo "unexpected curl $*" >&2; exit 99 ;;
esac`,
      );
      // A launchctl the installer reached would be refused, never the real one.
      run = spawnSync("bash", [path.join(ROOT, "install.sh")], { env: { ...env, PATH: [bin, refusingBin(), process.env.PATH].join(path.delimiter) }, encoding: "utf8" });
    } else {
      const source = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8");
      const admin = /\$isAdmin = \(\[Security\.Principal\.WindowsPrincipal\][\s\S]*?\.IsInRole\(\[Security\.Principal\.WindowsBuiltInRole\]::Administrator\)/g;
      assert.equal(source.match(admin)?.length, 1, "install.ps1's Administrator check moved; update this test");
      const copy = path.join(dir, "install.ps1");
      fs.writeFileSync(copy, source.replace(admin, "$isAdmin = $true"));
      const q = (p: string) => `'${p.replace(/'/g, "''")}'`;
      const shims = `
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing, $TimeoutSec, $MaximumRedirection, $ErrorAction, $Method, $Headers)
  if ($OutFile) { Copy-Item ${q(archive)} $OutFile; return }
  $m = if ($Method) { $Method } else { "Get" }
  $h = if ($Headers) { $Headers } else { @{} }
  Microsoft.PowerShell.Utility\\Invoke-WebRequest -Uri $Uri -Method $m -Headers $h -TimeoutSec $TimeoutSec -MaximumRedirection $MaximumRedirection -UseBasicParsing -ErrorAction Stop
}
function Invoke-RestMethod { param($Uri, $Headers)
  [pscustomobject]@{ tag_name = "v${VERSION}"; assets = @(${NOT_ARCHIVES.map((n) => `[pscustomobject]@{ name = "${n}"; digest = "sha256:${"0".repeat(64)}" }, `).join("")}[pscustomobject]@{ name = "stage-utility-${VERSION}-win-x64.tar.gz"; digest = "sha256:${digest}" }) }
}
function New-Item { param($Path, $ItemType, $Target, [switch]$Force)
  if ($ItemType -eq "Junction") { $ItemType = "SymbolicLink" }
  $a = @{ Path = $Path; ItemType = $ItemType; Force = $Force }
  if ($Target) { $a.Target = $Target }
  Microsoft.PowerShell.Management\\New-Item @a
}
# Native tar takes the script's Windows paths literally; pwsh's own cmdlets turn backslashes into slashes.
function Start-ScheduledTask { param($TaskName, $ErrorAction) if ($env:TASK_FAILS) { throw "The system cannot find the file specified." } }
function tar { if ($env:STAGE_UPDATE_EXIT_TOKEN) { Add-Content -Path ${q(leaked)} -Value "tar" }; & (Get-Command tar -CommandType Application)[0] @($args | ForEach-Object { $_ -replace '\\\\', '/' }) }
& ${q(copy)}
exit $LASTEXITCODE
`;
      run = spawnSync("pwsh", ["-NoProfile", "-Command", shims], { env: { ...env, PROCESSOR_ARCHITECTURE: "AMD64", TEMP: dir }, encoding: "utf8" });
    }
    const log = fs.existsSync(path.join(dir, "live.log")) ? fs.readFileSync(path.join(dir, "live.log"), "utf8") : "";
    assert.equal(run.status, opts.taskFails ? 1 : 0, `${script}: ${run.stdout}${run.stderr}\n${log}`);
    const result = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8").replace(/^\uFEFF/, "")) as { ok: boolean };
    assert.equal(result.ok, true, log);
    assert.equal(fs.existsSync(leaked) ? fs.readFileSync(leaked, "utf8") : "", "", "the update's token reached a command the installer ran");
    return {
      swapped: fs.realpathSync(path.join(prefix, "current")) === fs.realpathSync(path.join(prefix, "releases", VERSION)),
      serverPid,
      restartPending: fs.existsSync(path.join(dir, "restart-pending")),
      log,
    };
  }

  const installers: ["install.sh" | "install.ps1", boolean | string][] = [
    ["install.sh", true],
    ["install.ps1", pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
  ];
  for (const [script, available] of installers) {
    const skip = available === true ? false : String(available);
    test(`${script}: a restart the server holds leaves the release swapped in, a restart pending, and the server running`, { skip }, async () => {
      const g = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      try {
        const r = runInstall(script, g.url);
        assert.equal(r.swapped, true, "the new release is in place");
        assert.equal(alive(r.serverPid), true, "the server must not be restarted during a service");
        assert.equal(r.restartPending, true, "the restart waits for the operator");
        assert.match(r.log, /^\[update\] restart held: the server says a service is under way/m, "and /log says why");
      } finally {
        g.close();
      }
    });

    test(`${script}: a held restart whose marker cannot be written says so`, { skip }, async () => {
      const g = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      try {
        const r = runInstall(script, g.url, undefined, { markerUnwritable: true });
        assert.equal(r.swapped, true);
        assert.match(r.log, /^\[update\] could not write the restart-pending marker at .*missing.restart-pending; the app offers the restart in Settings only after a few minutes$/m);
      } finally {
        g.close();
      }
    });

    test(`${script}: a restart the server allows goes ahead`, { skip }, async () => {
      const g = await gate({ mayRestart: true, reasons: [] });
      try {
        const r = runInstall(script, g.url);
        assert.equal(r.swapped, true);
        assert.equal(exited(r.serverPid), true, "the server is signalled to restart");
        assert.equal(r.restartPending, false);
      } finally {
        g.close();
      }
    });

    if (script === "install.ps1") {
      test("install.ps1: a server that does not come back, with a task that cannot be started, is said and fails the run", { skip }, async () => {
        const g = await gate({ mayRestart: true, reasons: [] });
        try {
          const r = runInstall(script, g.url, undefined, { taskFails: true });
          assert.equal(exited(r.serverPid), true);
          assert.match(r.log, /^\[update\] the server did not come back within 1 s, and the scheduled task StageUtility could not be started: .+ Start it with: Start-ScheduledTask -TaskName StageUtility$/m, r.log);
        } finally {
          g.close();
        }
      });
    }

    test(`${script}: a server pid that names another process by the restart is not signalled`, { skip }, async () => {
      const trigger = path.join(scratchDir(), "now");
      const stranger = recycledServer(trigger);
      const g = await gate({ mayRestart: true, reasons: [] }, trigger);
      try {
        const r = runInstall(script, g.url, stranger.pid);
        assert.equal(r.swapped, true);
        assert.equal(alive(stranger.pid), true, "the process holding the old server's pid must not be signalled");
        assert.equal(r.restartPending, true, "the restart is left pending, so a server still running does not wait on it forever");
        assert.match(r.log, new RegExp(`^\\[update\\] not signalling pid ${stranger.pid}, which is no longer the server`, "m"), "and /log says why");
      } finally {
        g.close();
        stranger.end();
      }
    });
  }
});

// The stop sequence all four scripts share: ask the server to stop
// (POST /api/update/exit-for-update with the update's token), wait up to
// STAGE_UPDATE_EXIT_WAIT_SEC for it to exit, and only then force it. Run as
// written in each file against a stand-in server in its own process, with the
// wait shortened to 2 s. The stand-in records whether the token arrived, and
// whether `ps` showed it on any command line while the script was asking. Each
// case makes its own token, so another run on this machine cannot show it.
describe("the scripts ask the server to stop, wait, and only then force it", () => {
  const ROOT = path.dirname(SCRIPTS);
  const WAIT = 2;
  const newToken = () => `FAKE-${randomBytes(12).toString("hex")}`;
  const bashFns = (file: string) =>
    [/^take_exit_token\(\) \{$/, /^server_identity\(\) \{$/, /^request_server_exit\(\) \{$/, /^stop_server\(\) \{$/].map((re) => fn(file, re)).join("\n");
  const psFns = (file: string) =>
    [/^function Read-ExitToken \{$/, /^function Get-ServerIdentity \{$/, /^function Request-ServerExit \{$/, /^function Stop-Server \{$/, /^function Confirm-ServerBack\(\[string\]\$TaskName\) \{$/]
      .map((re) => fn(file, re))
      .join("\n");

  type Mode = "exits" | "ignores" | "too old" | "holds" | "no update" | "no marker" | "pid reused";
  /**
   * A stand-in server, not this process's child, answering the ask as `mode` says.
   * "pid reused": the stand-in is a shell whose node child answers; once it has, the
   * shell becomes `sleep 61` under the same pid, as a number handed to another
   * process would look to the script.
   */
  function askedServer(dir: string, mode: Mode, token: string): { pid: number; url: string; heard: () => string; askedAt: () => number; end: () => void } {
    const script = path.join(dir, "server.cjs");
    const heard = path.join(dir, "heard");
    const portFile = path.join(dir, "port");
    fs.writeFileSync(
      script,
      `const http = require("http"), fs = require("fs"), { execFileSync } = require("child_process");
setTimeout(() => process.exit(0), 60000);
const mode = ${JSON.stringify(mode)}, token = process.env.STANDIN_TOKEN;
http.createServer((q, r) => {
  if (q.method !== "POST" || q.url !== "/api/update/exit-for-update") { r.statusCode = 404; return r.end(); }
  const onCommandLine = execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" }).includes(token);
  fs.writeFileSync(${JSON.stringify(heard)}, (q.headers["x-stage-update-token"] === token ? "token" : "no token") + (onCommandLine ? ", on a command line" : ""));
  fs.writeFileSync(${JSON.stringify(heard + ".at")}, String(Date.now()));
  r.setHeader("content-type", "application/json");
  if (mode === "too old") { r.statusCode = 404; return r.end(); }
  if (mode === "holds") { r.statusCode = 409; return r.end('{"error":"Not stopping for an update: a restart is held (x).","reason":"restart-held"}'); }
  if (mode === "no update") { r.statusCode = 409; return r.end('{"error":"Not stopping for an update: no update is running.","reason":"no-update"}'); }
  if (mode === "no marker") return r.end('{"ok":true}');
  r.end('{"exiting":true}');
  if (mode === "exits") setTimeout(() => process.exit(0), 700);
  if (mode === "pid reused") setTimeout(() => process.exit(0), 100);
}).listen(0, "127.0.0.1", function () { fs.writeFileSync(${JSON.stringify(portFile)}, String(this.address().port)); });
`,
    );
    const run = mode === "pid reused" ? `sh -c '"$0" "$1"; exec sleep 61' "${process.execPath}" "${script}"` : `"${process.execPath}" "${script}"`;
    const pid = Number(spawnSync("sh", ["-c", `${run} >/dev/null 2>&1 & echo $!`], { encoding: "utf8", env: { ...process.env, STANDIN_TOKEN: token } }).stdout.trim());
    const first = startedAs(pid, mode === "pid reused" ? 'sh -c "$0"' : process.execPath);
    standIns.push(first);
    const port = waitFor(() => (fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8") !== "" ? fs.readFileSync(portFile, "utf8") : undefined), "stand-in port");
    return {
      pid,
      url: `http://127.0.0.1:${port}`,
      heard: () => (fs.existsSync(heard) ? fs.readFileSync(heard, "utf8") : "not asked"),
      // When the request reached it: the script's own start-up (pwsh takes seconds on a
      // loaded runner) is not part of any wait.
      askedAt: () => Number(fs.existsSync(`${heard}.at`) ? fs.readFileSync(`${heard}.at`, "utf8") : NaN),
      // Only this pid, and only while it is the sleep it became.
      end: () => {
        const now = ownProcess(pid);
        if (now.identity?.slice(0, 24) === first.identity?.slice(0, 24) && now.identity?.slice(24).trim() === "sleep 61") killIfStillOurs(now);
      },
    };
  }

  const envFor = (server: { pid: number; url: string }, dir: string, token: string) => ({
    ...process.env,
    STAGE_UPDATE_SERVER_PID: String(server.pid),
    STAGE_UPDATE_SERVER_URL: server.url,
    STAGE_UPDATE_EXIT_TOKEN: token,
    STAGE_UPDATE_EXIT_WAIT_SEC: String(WAIT),
    STAGE_UPDATE_RESTART_PENDING: path.join(dir, "pending"),
  });
  // Each wait the functions make is written to `<notes>.waits` as it is made, and then made:
  // that nothing was waited for is read from there, never from how long the run took, which
  // a loaded machine stretches past any limit.
  const bashIn = (file: string, edit: (text: string) => string = (text) => text) => (env: NodeJS.ProcessEnv, notes: string) =>
    runAsync(
      "bash",
      [
        "-c",
        `set -euo pipefail; ${edit(bashFns(file))}\nstop_note() { echo "$*" >> "${notes}"; }\nsleep() { echo "sleep $*" >> "${notes}.waits"; command sleep "$@"; }\ntake_exit_token\nSERVER_ID="$(server_identity)"\n` +
          `if out="$(stop_server)"; then echo "stopped|$out"; else echo "kept|$out"; fi`,
      ],
      env,
    );
  const psIn = (file: string, edit: (text: string) => string = (text) => text) => (env: NodeJS.ProcessEnv, notes: string) =>
    runAsync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `${edit(psFns(file))}\nfunction Write-StopNote($m) { Add-Content -Path '${notes}' -Value $m }\n` +
          ["Wait-Process", "Start-Sleep"].map((c) => `function ${c} { Add-Content -Path '${notes}.waits' -Value "${c} $args"; Microsoft.PowerShell.${c === "Wait-Process" ? "Management" : "Utility"}\\${c} @args }\n`).join("") +
          `Read-ExitToken\n$script:ServerId = Get-ServerIdentity\n` +
          `$s = Stop-Server; "$(if ($s[0]) { 'stopped' } else { 'kept' })|$($s[1])"`,
      ],
      env,
    );
  const unavailable = pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)";
  const sigterm = /; signalled it to stop \(SIGTERM\) instead$/;
  const forcedAtOnce = /; forced it to stop at once, and anything it had not written is lost$/;
  const copies: [string, ReturnType<typeof bashIn>, boolean | string, RegExp][] = [
    ["install.sh", bashIn(path.join(ROOT, "install.sh")), true, sigterm],
    ["scripts/update.sh", bashIn(path.join(SCRIPTS, "update.sh")), true, sigterm],
    ["install.ps1", psIn(path.join(ROOT, "install.ps1")), unavailable, forcedAtOnce],
    ["scripts/update.ps1", psIn(path.join(SCRIPTS, "update.ps1")), unavailable, forcedAtOnce],
  ];

  test("install.sh and update.sh carry the same functions; install.ps1 and update.ps1 too", () => {
    assert.equal(bashFns(path.join(ROOT, "install.sh")), bashFns(path.join(SCRIPTS, "update.sh")));
    assert.equal(psFns(path.join(ROOT, "install.ps1")), psFns(path.join(SCRIPTS, "update.ps1")));
  });

  /** One stop against a stand-in answering as `mode` says, and every wait the script made. */
  async function ask(mode: Mode, run: ReturnType<typeof bashIn>) {
    const dir = scratchDir();
    const token = newToken();
    const server = askedServer(dir, mode, token);
    const notes = path.join(dir, "notes");
    const out = await run(envFor(server, dir, token), notes);
    // From the ask to the script's end: a floor for a wait that must be long enough, never
    // a ceiling for one that must not happen.
    const ms = Date.now() - server.askedAt();
    const alivePid = alive(server.pid);
    server.end();
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "");
    return { mode, server, out, ms, alivePid, notes: read(notes), waits: read(`${notes}.waits`), pending: fs.existsSync(path.join(dir, "pending")) };
  }
  const NOT_ASKED = ["too old", "no update", "no marker"] as const;

  /** The same function with a wait put before it stops a server that could not be asked. */
  const waitsFirst = (text: string): string => {
    const [stop, wait] = text.includes("stop_server() {")
      ? ['        if kill "$pid" 2>/dev/null; then', "        sleep 0.2\n"]
      : ["      Stop-Process -Id ([int]$serverPid) -Force -ErrorAction SilentlyContinue\n      return @($true, \"$($asked[1]); forced it", "      Wait-Process -Id ([int]$serverPid) -Timeout 1 -ErrorAction SilentlyContinue\n"];
    assert.equal(text.split(stop).length, 2, "where the script stops a server it could not ask has moved; update this test");
    return text.replace(stop, () => wait + stop);
  };

  for (const [name, run, available, notAsked] of copies) {
    const skip = available === true ? false : String(available);
    // The check below that nothing was waited for, on a copy of the function that does wait.
    test(`${name}: a copy that waits for a server it could not ask is seen to wait`, { skip }, async () => {
      const file = name.startsWith("scripts/") ? path.join(SCRIPTS, path.basename(name)) : path.join(ROOT, name);
      const copy = (name.endsWith(".sh") ? bashIn : psIn)(file, waitsFirst);
      for (const c of await Promise.all(NOT_ASKED.map((mode) => ask(mode, copy)))) assert.match(c.waits, /^(sleep 0\.2|Wait-Process .*)$/, `${c.mode}: ${c.out}`);
    });

    test(`${name}: asked and exits, asked and ignores, too old to ask, holding, no update, no marker, pid reused`, { skip }, async () => {
      const modes: Mode[] = ["exits", "ignores", "too old", "holds", "no update", "no marker", "pid reused"];
      const cases = await Promise.all(modes.map((mode) => ask(mode, run)));
      const by = (m: Mode) => cases.find((c) => c.mode === m)!;
      const waiting = (pid: number) => `asked the server (pid ${pid}) to stop for the restart; waiting up to ${WAIT} s for it to exit`;

      const exits = by("exits");
      assert.match(exits.out, new RegExp(`^stopped\\|the server \\(pid ${exits.server.pid}\\) exited within \\d+ s of being asked to stop$`), exits.out);
      assert.equal(exits.notes, waiting(exits.server.pid), "it says it is waiting before it waits");
      assert.notEqual(exits.waits, "", "the wait for a server that was asked is not recorded, so none would be");
      assert.equal(exits.server.heard(), "token", "the token reached the server in its header, and on no command line");
      assert.equal(exited(exits.server.pid), true);

      const ignores = by("ignores");
      assert.match(ignores.out, new RegExp(`^stopped\\|the server \\(pid ${ignores.server.pid}\\) was still running ${WAIT} s after it was asked to stop; forced it to stop`), ignores.out);
      assert.ok(ignores.ms >= WAIT * 1000, `forced after ${ignores.ms} ms, before the ${WAIT} s it was to wait`);
      assert.equal(exited(ignores.server.pid), true, "a server that does not exit is forced");

      for (const [m, says] of [
        ["too old", /^stopped\|the server is too old to be asked to stop \(HTTP 404\)/],
        ["no update", /^stopped\|the server says it is not running this update \(HTTP 409\)/],
        ["no marker", /^stopped\|the server answered the request to stop without agreeing \(HTTP 200\)/],
      ] as const) {
        const c = by(m);
        assert.match(c.out, says, `${m}: ${c.out}`);
        assert.match(c.out, notAsked, `${m}: stopped as it was before the server could be asked`);
        assert.equal(c.waits, "", `${m}: waited for, as if it had been asked`);
        assert.equal(c.notes, "", `${m}: nothing is waited for`);
        assert.equal(exited(c.server.pid), true, m);
        assert.equal(c.pending, false, `${m}: no restart is left pending`);
      }

      const holds = by("holds");
      assert.match(holds.out, /^kept\|restart held: the server would not stop for the update while a restart is held \(HTTP 409\)/, holds.out);
      assert.equal(alive(holds.server.pid), true, "a held restart is not forced");
      assert.equal(holds.pending, true, "a held restart is left pending");

      const reused = by("pid reused");
      assert.match(reused.out, new RegExp(`^stopped\\|the server \\(pid ${reused.server.pid}\\) was asked to stop, and ${WAIT} s later that pid is not the server this update started beside; not forcing it$`), reused.out);
      assert.equal(reused.alivePid, true, "the process now holding the server's pid was killed");
    });

    test(`${name}: takes the token out of the environment before anything starts`, { skip }, async () => {
      const file = name.startsWith("scripts/") ? path.join(SCRIPTS, path.basename(name)) : path.join(ROOT, name);
      const token = newToken();
      const env = { ...process.env, STAGE_UPDATE_EXIT_TOKEN: token };
      const out = name.endsWith(".sh")
        ? await runAsync("bash", ["-c", `set -euo pipefail; ${fn(file, /^take_exit_token\(\) \{$/)}\ntake_exit_token\necho "child sees: $(sh -c 'echo "\${STAGE_UPDATE_EXIT_TOKEN:-nothing}"'); kept: $EXIT_TOKEN"`], env)
        : await runAsync("pwsh", ["-NoProfile", "-Command", `${fn(file, /^function Read-ExitToken \{$/)}\nRead-ExitToken\n"child sees: $(sh -c 'echo \${STAGE_UPDATE_EXIT_TOKEN:-nothing}'); kept: $($script:ExitToken)"`], env);
      assert.equal(out, `child sees: nothing; kept: ${token}`);
      // Called as a line of the script's own, not only defined.
      const lines = fs.readFileSync(file, "utf8").split("\n");
      assert.ok(lines.includes(name.endsWith(".sh") ? "take_exit_token" : "Read-ExitToken"), `${name} never takes the token`);
    });
  }

  // Windows: a server that exits cleanly may or may not be started again by its
  // scheduled task (restart-on-failure; unconfirmed). After the old one has gone the
  // script waits for a new one to answer, and starts the task only if none does, so
  // it never starts a second instance. Task Scheduler is stood in for: the
  // Start-ScheduledTask a test defines records each call, and "respawns" are stand-in
  // servers started on the old one's port after a delay.
  for (const [name, file] of [
    ["install.ps1", path.join(ROOT, "install.ps1")],
    ["scripts/update.ps1", path.join(SCRIPTS, "update.ps1")],
  ] as const) {
    test(`${name}: after the old server has gone, starts the task only when no new server answers`, { skip: unavailable === true ? false : String(unavailable) }, async () => {
      const BOUND = 3;
      /** A server answering /api/version with its own pid on `port`, `after` seconds from when the
       *  script starts waiting (it touches `start`), not from now: pwsh's start-up is not the wait. */
      const respawn = (dir: string, port: number, after: number, start: string) => {
        const script = path.join(dir, "version.cjs");
        fs.writeFileSync(
          script,
          `setTimeout(() => process.exit(0), 30000);
require("http").createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ version: "x", pid: process.pid })); }).listen(${port}, "127.0.0.1");`,
        );
        const pid = Number(
          spawnSync("sh", ["-c", `sh -c 'i=0; while [ ! -e "$2" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done; sleep ${after}; exec "$0" "$1"' "${process.execPath}" "${script}" "${start}" >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim(),
        );
        standIns.push(startedAs(pid, "sh -c i=0"));
      };
      const scenario = async (respawnAfter: number | null, taskFails = false) => {
        const dir = scratchDir();
        const url = await nobody();
        const port = Number(url.split(":").pop());
        const start = path.join(dir, "waiting");
        if (respawnAfter !== null) respawn(dir, port, respawnAfter, start);
        const calls = path.join(dir, "task-calls");
        const out = await runAsync(
          "pwsh",
          [
            "-NoProfile",
            "-Command",
            `${fn(file, /^function Confirm-ServerBack\(\[string\]\$TaskName\) \{$/)}\n` +
              `function Start-ScheduledTask { param($TaskName, $ErrorAction) Add-Content -Path '${calls}' -Value $TaskName; if ($env:TASK_FAILS) { throw "The system cannot find the file specified." } }\n` +
              `New-Item -ItemType File -Path '${start}' | Out-Null\n$b = Confirm-ServerBack "StageUtility"; "$(if ($b[0]) { 'ok' } else { 'failed' })|$($b[1])"`,
          ],
          { ...process.env, STAGE_UPDATE_SERVER_PID: String(gonePid()), STAGE_UPDATE_SERVER_URL: url, STAGE_UPDATE_COMEBACK_WAIT_SEC: String(BOUND), TASK_FAILS: taskFails ? "1" : "" },
        );
        return { out, starts: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean) : [] };
      };
      const [byItself, never, justInside, justOutside, fails] = await Promise.all([scenario(0), scenario(null), scenario(BOUND - 1.2), scenario(BOUND + 1.5), scenario(null, true)]);
      assert.match(byItself.out, /^ok\|the server came back by itself \(pid \d+\) within \d+ s of the old one stopping$/, byItself.out);
      assert.deepEqual(byItself.starts, [], "the task was started beside a server that came back by itself");
      assert.match(justInside.out, /^ok\|the server came back by itself/, justInside.out);
      assert.deepEqual(justInside.starts, []);
      for (const c of [never, justOutside]) {
        assert.equal(c.out, `ok|the server did not come back within ${BOUND} s; started the scheduled task StageUtility`);
        assert.deepEqual(c.starts, ["StageUtility"], "the task is started exactly once");
      }
      assert.equal(
        fails.out,
        `failed|the server did not come back within ${BOUND} s, and the scheduled task StageUtility could not be started: The system cannot find the file specified.. Start it with: Start-ScheduledTask -TaskName StageUtility`,
      );
    });
  }
});
