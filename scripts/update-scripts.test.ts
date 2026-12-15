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

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "update-scripts-"));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" }).status === 0;
const pwshRequired = process.env.UPDATE_REQUIRE_PWSH === "1";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const write = (root: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};

/** A stand-in for npm: records its arguments, one call per line, and succeeds. */
function stubBin(dir: string): string {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "$@" >> "${path.join(dir, "npm-calls")}"\n`, { mode: 0o755 });
  return bin;
}

/** A stand-in for the running server: a process the script may signal. Started
 *  through sh so it is not this process's child, and is reaped when it dies. */
const standIns: number[] = [];
function standInServer(): number {
  const pid = Number(spawnSync("sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim());
  standIns.push(pid);
  return pid;
}
after(() => {
  for (const pid of standIns) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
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
 *  so it can answer while a synchronous script run blocks this one. */
async function gate(body: unknown): Promise<{ url: string; close: () => void }> {
  const p = spawn(process.execPath, [
    "-e",
    `require("http").createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(${JSON.stringify(JSON.stringify(body))}); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`,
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

interface Case {
  /** Files the update changes, by path. */
  changes: string[];
  /** Whether the checkout has the page's bundle from the last build. */
  hasBundle?: boolean;
  /** A failure marker left by the last build: for the commit the update starts from, or an older one. */
  marker?: "this-commit" | "older-commit";
  /** The checkout's change helpers exit non-zero without answering (3 and 4, so the log can tell them apart), as an unrunnable one does. */
  brokenHelpers?: boolean;
  /** The release tag the server pinned, and whether origin has it on the update's commit. */
  tag?: { name: string; pushed: boolean; commit?: "the-tagged-one" | "another" };
  /** The run is expected to fail: exit non-zero with ok:false. */
  fails?: boolean;
  /** Restart for real: no auto-install deferral, a stand-in server pid to signal,
   *  and the URL the script asks whether it may restart. */
  restart?: { url: string };
}

/** One update, whole: what npm was asked to do, and the run's log as the result file carries it. */
function runUpdate(
  script: "update.sh" | "update.ps1",
  c: Case,
): { calls: string[]; marker: string | null; head: string; before: string; second: string; log: string; serverAlive: boolean; restartPending: boolean } {
  const dir = fs.mkdtempSync(path.join(SCRATCH, "case-"));
  const origin = path.join(dir, "origin.git");
  const repo = path.join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-b", "main");

  // What the scripts call from the checkout, and a manifest that never changes.
  for (const f of ["manifest-changed.ts", "build-inputs.ts", "is-main.ts"]) write(repo, `scripts/${f}`, fs.readFileSync(path.join(SCRIPTS, f), "utf8"));
  if (c.brokenHelpers) {
    write(repo, "scripts/manifest-changed.ts", "process.exit(3);\n");
    write(repo, "scripts/build-inputs.ts", "process.exit(4);\n");
  }
  write(repo, "package.json", '{"name":"x","version":"1.0.0","scripts":{}}\n');
  write(repo, "package-lock.json", '{"name":"x","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"x","version":"1.0.0"}}}\n');
  write(repo, "README.md", "first\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "push", "-q", "origin", "main");

  // The checkout has been built before.
  fs.mkdirSync(path.join(repo, "build/renderer"), { recursive: true });
  if (c.hasBundle !== false) write(repo, "build/servicecue/deploy.json", "{}");
  if (c.marker) write(repo, "build/servicecue.failed", `${c.marker === "this-commit" ? git(repo, "rev-parse", "HEAD").trim() : "0".repeat(40)}\nthe reason\n`);

  const before = git(repo, "rev-parse", "HEAD").trim();

  // The update lands: a second commit on origin, from another clone.
  const other = path.join(dir, "other");
  git(dir, "clone", "-q", origin, other);
  for (const f of c.changes) write(other, f, `changed ${f}\n`);
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "second");
  git(other, "push", "-q", "origin", "main");
  const second = git(other, "rev-parse", "HEAD").trim();
  if (c.tag?.pushed) {
    git(other, "tag", c.tag.name);
    git(other, "push", "-q", "origin", c.tag.name);
  }

  const bin = stubBin(dir);
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    STAGE_UPDATE_REPO: repo,
    STAGE_UPDATE_BRANCH: "main",
    STAGE_UPDATE_RESULT: path.join(dir, "result.json"),
    STAGE_UPDATE_PROGRESS: path.join(dir, "progress.json"),
    STAGE_UPDATE_LIVE_LOG: path.join(dir, "live.log"),
    STAGE_UPDATE_DEFER_RESTART: c.restart ? "" : "1",
    STAGE_UPDATE_RESTART_PENDING: path.join(dir, "restart-pending"),
    ...(c.restart ? { STAGE_UPDATE_SERVER_URL: c.restart.url, STAGE_UPDATE_SERVER_PID: String(standInServer()) } : {}),
    STAGE_UPDATE_TAG: c.tag?.name ?? "",
    // What the server read from GitHub for the tag: the commit origin tagged, or another one.
    STAGE_UPDATE_TAG_COMMIT: c.tag?.commit === "the-tagged-one" ? second : c.tag?.commit === "another" ? before : "",
  };
  const run =
    script === "update.sh"
      ? spawnSync("bash", [path.join(SCRIPTS, "update.sh")], { env, encoding: "utf8" })
      : spawnSync("pwsh", ["-NoProfile", "-File", path.join(SCRIPTS, "update.ps1")], { env, encoding: "utf8" });
  const log = fs.existsSync(path.join(dir, "live.log")) ? fs.readFileSync(path.join(dir, "live.log"), "utf8") : "";
  if (c.fails) assert.notEqual(run.status, 0, `${script} must fail: ${log}`);
  else assert.equal(run.status, 0, `${script}: ${run.stdout}${run.stderr}\n${log}`);
  const result = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8")) as { ok: boolean; log: string };
  assert.equal(result.ok, !c.fails, log);
  const serverPid = Number((env as Record<string, string | undefined>).STAGE_UPDATE_SERVER_PID ?? 0);
  const calls = path.join(dir, "npm-calls");
  const marker = path.join(repo, "build/servicecue.failed");
  return {
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [],
    marker: fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : null,
    serverAlive: serverPid > 0 && alive(serverPid),
    restartPending: fs.existsSync(path.join(dir, "restart-pending")),
    head: git(repo, "rev-parse", "HEAD").trim(),
    before,
    second,
    log: result.log,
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
      assert.deepEqual(runUpdate(script, { changes: ["docs/ops/x.md"], hasBundle: false }).calls, ["ci --include=dev", "run build"]);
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
      assert.deepEqual(runUpdate(script, { changes: ["docs/ops/x.md"], hasBundle: false, marker: "older-commit" }).calls, ["ci --include=dev", "run build"]);
    });

    test("a change helper that exits without answering reinstalls and builds, even for docs, and the log says which", () => {
      const r = runUpdate(script, { changes: ["docs/ops/x.md"], brokenHelpers: true });
      assert.deepEqual(r.calls, ["ci --include=dev", "run build"]);
      // manifest-changed failing already forces the build, so only the log can show build-inputs was heard.
      assert.match(r.log, /\[update\] manifest-changed\.ts exited 3 - reinstalling and rebuilding/);
      assert.match(r.log, /\[update\] build-inputs\.ts exited 4 - rebuilding/);
    });

    test("a pinned release tag on origin is where the checkout lands", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: "v1.0.1", pushed: true } });
      assert.equal(r.head, r.second);
      assert.match(r.log, /\[update\] now on release v1\.0\.1/);
    });

    test("a pinned release tag at the commit GitHub names is where the checkout lands", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: "v1.0.1", pushed: true, commit: "the-tagged-one" } });
      assert.equal(r.head, r.second);
    });

    test("a fetched tag at a commit other than the one GitHub names fails the run, and nothing moves", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: "v1.0.1", pushed: true, commit: "another" }, fails: true });
      assert.equal(r.head, r.before, "the checkout must not move to a tag GitHub does not name");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.match(r.log, /\[update\] release tag v1\.0\.1 is at [0-9a-f]{12} after the fetch, but GitHub names [0-9a-f]{12} for it - refusing/);
    });

    test("a restart the server holds leaves the new build installed, a restart pending, and the server running", async () => {
      const g = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      try {
        const r = runUpdate(script, { changes: ["README.md"], restart: { url: g.url } });
        assert.equal(r.head, r.second, "the build is installed");
        assert.equal(r.serverAlive, true, "the server must not be restarted during a service");
        assert.equal(r.restartPending, true, "the restart waits for the operator");
        assert.match(r.log, /\[update\] restart held: the server says a service is under way/);
      } finally {
        g.close();
      }
    });

    test("a restart the server allows goes ahead", async () => {
      const g = await gate({ mayRestart: true, reasons: [] });
      try {
        const r = runUpdate(script, { changes: ["README.md"], restart: { url: g.url } });
        assert.equal(r.serverAlive, false, "the server is signalled to restart");
        assert.equal(r.restartPending, false);
      } finally {
        g.close();
      }
    });

    test("a server that cannot be asked is restarted: there is nothing to interrupt", async () => {
      const r = runUpdate(script, { changes: ["README.md"], restart: { url: await nobody() } });
      assert.equal(r.serverAlive, false);
      assert.match(r.log, /\[update\] could not ask the server whether it may restart/);
    });

    test("a pinned release tag missing from origin fails the run, and the branch tip is not installed", () => {
      const r = runUpdate(script, { changes: ["renderer/app/x.tsx"], tag: { name: "v1.0.1", pushed: false }, fails: true });
      assert.equal(r.head, r.before, "the checkout must not move to the branch tip");
      assert.deepEqual(r.calls, [], "nothing is installed or built");
      assert.match(r.log, /\[update\] release tag v1\.0\.1 is not on origin after the fetch - refusing/);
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
    assert.deepEqual(run("manifest-changed.mjs", ["HEAD", "HEAD"]), { status: 0, stdout: '{"deps":false,"manifest":false}' });
    assert.deepEqual(run("manifest-changed.mjs", ["HEAD", "HEAD"]), run("manifest-changed.ts", ["HEAD", "HEAD"]));
  });

  test("build-inputs.mjs passes its input through", () => {
    assert.deepEqual(run("build-inputs.mjs", [], "README.md\n"), { status: 0, stdout: "false" });
    assert.deepEqual(run("build-inputs.mjs", [], "renderer/app/x.tsx\n"), { status: 0, stdout: "true" });
  });

  for (const name of ["manifest-changed", "build-inputs"]) {
    test(`${name}.mjs exits with its target's status`, () => {
      const dir = fs.mkdtempSync(path.join(SCRATCH, "forwarder-"));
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
describe("the installers ask before they restart, as the update scripts do", () => {
  const ROOT = path.dirname(SCRIPTS);
  const fn = (file: string, start: RegExp): string => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const from = lines.findIndex((l) => start.test(l));
    assert.ok(from >= 0, `${file} has no ${start}`);
    const to = lines.findIndex((l, i) => i > from && l === "}");
    return lines.slice(from, to + 1).join("\n");
  };
  const bashFn = (file: string) => fn(file, /^may_restart\(\) \{$/);
  const psFn = (file: string) => fn(file, /^function Ask-MayRestart \{$/);

  test("install.sh and update.sh carry the same function; install.ps1 and update.ps1 too", () => {
    assert.equal(bashFn(path.join(ROOT, "install.sh")), bashFn(path.join(SCRIPTS, "update.sh")));
    assert.equal(psFn(path.join(ROOT, "install.ps1")), psFn(path.join(SCRIPTS, "update.ps1")));
  });

  const runBash = (url: string) =>
    spawnSync("bash", ["-c", `set -euo pipefail; ${bashFn(path.join(ROOT, "install.sh"))}\nif out="$(may_restart)"; then echo "go|$out"; else echo "hold|$out"; fi`], {
      env: { ...process.env, STAGE_UPDATE_SERVER_URL: url },
      encoding: "utf8",
    }).stdout.trim();
  const runPs = (url: string) =>
    spawnSync("pwsh", ["-NoProfile", "-Command", `${psFn(path.join(ROOT, "install.ps1"))}\n$g = Ask-MayRestart; "$(if ($g[0]) { 'go' } else { 'hold' })|$($g[1])"`], {
      env: { ...process.env, STAGE_UPDATE_SERVER_URL: url },
      encoding: "utf8",
    }).stdout.trim();

  const shells: [string, (url: string) => string, boolean | string][] = [
    ["install.sh", runBash, true],
    ["install.ps1", runPs, pwsh || pwshRequired ? true : "pwsh is not installed (CI requires it)"],
  ];
  for (const [name, run, available] of shells) {
    test(`${name}: held during a service, allowed otherwise, and allowed when the server cannot be asked`, { skip: available === true ? false : String(available) }, async () => {
      const hold = await gate({ mayRestart: false, reasons: ["A PCO service is live"] });
      const go = await gate({ mayRestart: true, reasons: [] });
      try {
        assert.match(run(hold.url), /^hold\|restart held: the server says a service is under way/);
        assert.equal(run(go.url), "go|");
        assert.match(run(await nobody()), /^go\|could not ask the server whether it may restart/);
      } finally {
        hold.close();
        go.close();
      }
    });
  }
});
