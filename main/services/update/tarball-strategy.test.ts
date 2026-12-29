import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";

import { scratchDir } from "../fixtures/scratch-dir.js";
import { isThisRunsResult } from "./run-monitor.js";
import { installerUrl, TarballStrategy } from "./tarball-strategy.js";

const base = { track: "main", checkout: false, deferRestart: false, version: null, stepDown: null, env: {} };

describe("TarballStrategy", () => {
  it("always asks the installer for swap mode, so the service is never stopped first", () => {
    for (const platform of ["linux", "darwin", "win32"] as NodeJS.Platform[]) {
      const p = new TarballStrategy(platform).plan(base);
      assert.equal(p.env.STAGE_UPDATE_MODE, "swap", `${platform} must use swap mode`);
    }
  });

  it("never reaches for systemd-run: nothing stops the unit, so there is no cgroup to escape", () => {
    const p = new TarballStrategy("linux").plan(base);
    assert.equal(p.command, "bash");
    assert.ok(!p.args.join(" ").includes("systemd-run"), "swap mode removes the need for a scope");
  });

  it("runs the same shape on Linux and macOS", () => {
    assert.deepEqual(
      new TarballStrategy("linux").plan(base).args,
      new TarballStrategy("darwin").plan(base).args,
    );
  });

  it("can always apply, because it has no external prerequisite", () => {
    assert.equal(new TarballStrategy("linux").canApply().ok, true);
  });

  it("fetches the current installer rather than running a local copy", () => {
    const p = new TarballStrategy("darwin").plan(base);
    assert.ok(p.args.join(" ").includes(installerUrl("main", "darwin")), "must curl the published installer");
  });

  it("carries the track, and a pinned version only when one is given", () => {
    const s = new TarballStrategy("darwin");
    assert.equal(s.plan({ ...base, track: "beta" }).env.STAGE_TRACK, "beta");
    assert.equal(s.plan(base).env.STAGE_VERSION, undefined);
    assert.equal(s.plan({ ...base, version: "v1.9.6" }).env.STAGE_VERSION, "v1.9.6");
  });

  it("uses PowerShell and the ps1 installer on Windows", () => {
    const p = new TarballStrategy("win32").plan(base);
    assert.equal(p.command, "powershell.exe");
    assert.ok(p.args.join(" ").includes(installerUrl("main", "win32")));
    assert.ok(!p.args.join(" ").includes("install.sh"), "must not fetch the bash installer");
  });

  it("preserves the protocol env the updater passed in", () => {
    // The installer reports progress through these; dropping them would leave the
    // UI with nothing to poll and no way to leave the updating phase.
    const env = { STAGE_UPDATE_PROGRESS: "/tmp/p.json", STAGE_UPDATE_RESULT: "/tmp/r.json" };
    const p = new TarballStrategy("linux").plan({ ...base, env });
    assert.equal(p.env.STAGE_UPDATE_PROGRESS, "/tmp/p.json");
    assert.equal(p.env.STAGE_UPDATE_RESULT, "/tmp/r.json");
  });
});

describe("TarballStrategy — the installer follows the track", () => {
  const urlIn = (track: string, platform: NodeJS.Platform) =>
    new TarballStrategy(platform).plan({ ...base, track }).args.join(" ");

  it("a beta install runs BETA's installer, not main's", () => {
    // main only moves when a release is cut, so an installer fix that shipped
    // to beta would not reach a beta box for days — and the missing fix may be
    // the one that lets it install at all. That happened: a SIGPIPE on the
    // larger beta release JSON broke beta installs, the fix shipped to beta,
    // and the next attempt failed identically on main's copy.
    assert.match(urlIn("beta", "linux"), /Stage-Utility\/beta\/install\.sh/);
    assert.match(urlIn("beta", "win32"), /Stage-Utility\/beta\/install\.ps1/);
  });

  it("a stable install still runs main's", () => {
    assert.match(urlIn("main", "linux"), /Stage-Utility\/main\/install\.sh/);
    assert.match(urlIn("main", "win32"), /Stage-Utility\/main\/install\.ps1/);
  });

  it("an unrecognised track falls back to main rather than a branch that may not exist", () => {
    assert.match(urlIn("nightly", "linux"), /Stage-Utility\/main\/install\.sh/);
  });

  it("switching tracks fetches the installer of the track being switched TO", () => {
    // The switch is what changes the box's track, so the installer that
    // performs it must be the incoming track's.
    const p = new TarballStrategy("darwin").plan({ ...base, track: "beta", checkout: true });
    assert.match(p.args.join(" "), /Stage-Utility\/beta\/install\.sh/);
  });
});

// `curl … | bash` exits with bash's status, so a download that failed ran an empty
// script, exited 0 and wrote no result: the updater waited out its ten-minute
// stall and said nothing about why. The plan is RUN here, through the real bash
// and PowerShell, with the download stubbed.
describe("TarballStrategy — a download that fails says why, at once", () => {
  /** A scratch dir with the protocol files, and a stub curl first on PATH. */
  function rig(t: TestContext, curlBody: string) {
    const dir = scratchDir(t);
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    // The stub records every call: if it is never called, the real curl could
    // have fetched and run the real installer on this machine.
    fs.writeFileSync(
      path.join(bin, "curl"),
      `#!/bin/bash\necho called >> "${dir}/curl-calls"\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\n${curlBody}\n`,
      { mode: 0o755 },
    );
    const files = {
      result: path.join(dir, "result.json"),
      live: path.join(dir, "live.log"),
      ran: path.join(dir, "installer-ran"),
      calls: path.join(dir, "curl-calls"),
      tmp: path.join(dir, "tmp"),
    };
    fs.mkdirSync(files.tmp);
    return { dir, bin, files };
  }

  function runBash(t: TestContext, curlBody: string, extra: Record<string, string> = {}) {
    const { bin, files } = rig(t, curlBody);
    const plan = new TarballStrategy("linux").plan({ ...base, env: { STAGE_UPDATE_RESULT: files.result, STAGE_UPDATE_LIVE_LOG: files.live, ...extra } });
    const startedAt = Date.now();
    const r = spawnSync(plan.command, plan.args, {
      env: {
        ...plan.env,
        PATH: `${bin}:/usr/bin:/bin`,
        TMPDIR: files.tmp,
        RAN: files.ran,
        // Belt and braces: were the stub missed, nothing reaches the network.
        https_proxy: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        ALL_PROXY: "http://127.0.0.1:9",
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ok(fs.existsSync(files.calls), "the stub curl was never called");
    return { r, files, startedAt };
  }

  it("a failed download exits non-zero and writes the result with curl's error, in time for the poller", (t) => {
    const { r, files, startedAt } = runBash(t, `echo 'curl: (6) Could not resolve host: raw.githubusercontent.com' >&2; exit 6`);
    assert.notEqual(r.status, 0, "a failed download exited 0");
    assert.ok(fs.existsSync(files.result), "a failed download wrote no result: the updater waits out its stall");
    const raw = fs.readFileSync(files.result, "utf8");
    const res = JSON.parse(raw) as { ok: boolean; finishedAt: string; log: string };
    assert.equal(res.ok, false);
    assert.match(res.log, /^could not download the installer from https:\/\/\S+\/install\.sh: curl: \(6\) Could not resolve host/);
    // The poller's own test, against the moment the run started: no second of slack.
    assert.ok(isThisRunsResult(res.finishedAt, startedAt), `the poller would discard ${raw}`);
    assert.match(fs.readFileSync(files.live, "utf8"), /^\[update\] could not download the installer .*Could not resolve host/m);
    assert.ok(!fs.existsSync(files.ran));
  });

  it("an empty download is refused, not run", (t) => {
    const { r, files } = runBash(t, `: > "$out"; exit 0`);
    assert.notEqual(r.status, 0);
    assert.match((JSON.parse(fs.readFileSync(files.result, "utf8")) as { log: string }).log, /is empty$/);
  });

  it("an error carrying quotes, backslashes and newlines still makes a result JSON can read", (t) => {
    const { files } = runBash(t, `printf 'curl: (22) "bad" \\\\path\\nsecond line\\n' >&2; exit 22`);
    const res = JSON.parse(fs.readFileSync(files.result, "utf8")) as { log: string };
    assert.match(res.log, /curl: \(22\) "bad" \\path second line/);
  });

  it("a good download runs the installer with the protocol env, and leaves no temp file", (t) => {
    const { r, files } = runBash(t, `printf '%s\\n' 'echo "$STAGE_UPDATE_MODE" > "$RAN"' > "$out"; exit 0`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(files.ran, "utf8").trim(), "swap", "the installer did not run, or ran without the env");
    assert.ok(!fs.existsSync(files.result), "a successful download wrote a result of its own");
    assert.deepEqual(fs.readdirSync(files.tmp), [], "the downloaded installer was left behind");
  });

  // The token the installer asks the server to stop with (exit-for-update.ts) is
  // for the installer alone: curl, started before it, does not inherit it.
  it("hands the update's token to the installer and not to curl", (t) => {
    const { r, files } = runBash(
      t,
      `printf '%s\\n' "\${STAGE_UPDATE_EXIT_TOKEN:-none}" > "$RAN.curl"; printf '%s\\n' 'echo "\${STAGE_UPDATE_EXIT_TOKEN:-none}" > "$RAN"' > "$out"; exit 0`,
      { STAGE_UPDATE_EXIT_TOKEN: "FAKE-TOKEN-1" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(`${files.ran}.curl`, "utf8").trim(), "none", "curl inherited the token");
    assert.equal(fs.readFileSync(files.ran, "utf8").trim(), "FAKE-TOKEN-1", "the installer did not get the token");
  });

  it("the installer's own exit status is the run's", (t) => {
    const { r } = runBash(t, `printf 'exit 3\\n' > "$out"; exit 0`);
    assert.equal(r.status, 3);
  });

  // PowerShell is not on the CI runners; where it is, the Windows command runs too.
  const pwsh = ["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh", "/usr/bin/pwsh"].find((p) => fs.existsSync(p));
  it("on Windows, a failed download writes the result and the line too", { skip: pwsh ? false : "pwsh is not installed" }, (t) => {
    const { files } = rig(t, "exit 1");
    const plan = new TarballStrategy("win32").plan({ ...base, env: { STAGE_UPDATE_RESULT: files.result, STAGE_UPDATE_LIVE_LOG: files.live } });
    const command = plan.args[plan.args.length - 1];
    const startedAt = Date.now();
    // A function named for the cmdlet takes precedence over it: the stub download.
    const stub = `function Invoke-RestMethod { throw 'No such host is known. (raw.githubusercontent.com:443)' }\n`;
    const r = spawnSync(pwsh!, ["-NoProfile", "-Command", stub + command], { env: { ...process.env, ...plan.env }, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(r.status, 0);
    const raw = fs.readFileSync(files.result, "utf8");
    const res = JSON.parse(raw) as { ok: boolean; finishedAt: string; log: string };
    assert.equal(res.ok, false);
    assert.match(res.log, /^could not download the installer from https:\/\/\S+\/install\.ps1: No such host is known/);
    assert.ok(isThisRunsResult(res.finishedAt, startedAt), `the poller would discard ${raw}`);
    assert.match(fs.readFileSync(files.live, "utf8"), /^\[update\] could not download the installer/m);
  });

  it("on Windows, the command carries no double quote, which powershell.exe 5.1 reads back unreliably from Node's quoting", () => {
    const command = new TarballStrategy("win32").plan(base).args.at(-1)!;
    assert.ok(!command.includes('"'), command);
  });

  it("on Windows, a good download runs the installer", { skip: pwsh ? false : "pwsh is not installed" }, (t) => {
    const { files } = rig(t, "exit 1");
    const plan = new TarballStrategy("win32").plan({ ...base, env: { STAGE_UPDATE_RESULT: files.result } });
    const stub = `function Invoke-RestMethod { 'Set-Content -LiteralPath $env:RAN -Value $env:STAGE_UPDATE_MODE' }\n`;
    const r = spawnSync(pwsh!, ["-NoProfile", "-Command", stub + plan.args[plan.args.length - 1]], {
      env: { ...process.env, ...plan.env, RAN: files.ran },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(files.ran, "utf8").trim(), "swap");
  });
});
