// scripts/kiosk/install-linux.sh and the launcher it writes, run for real.
//
// The launcher is rendered from the installer's here-document the way the
// installer renders it, then run whole with the network and the browser stubbed:
// `socat` answers each probe from a file and records what was sent, and
// `chromium-browser` records its argv instead of opening a window. So what these
// tests see is what a Pi would hand Chromium for a given set of discovery replies,
// which a text scan of the script could not show.
//
// A discovery reply is unauthenticated: any host on the LAN can send one. The
// replies below are the ones such a host could send.
//
// The start page's script is run here with the server down (a stubbed fetch that
// fails): what it shows while it waits, and that it tries again. Whether Chromium
// lets a file:// page fetch a server on a private LAN address, and that the page
// then goes to /enroll, needs a real Chromium and a real server, so it is not
// tested here. It was driven that way, server down then up, when the page was
// written.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts/kiosk/install-linux.sh");
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, "helper/macos/Fixtures/release-handover.json"), "utf8")) as {
  servers: Record<"a", { url: string }>;
  replies: Record<"aClaimed", string>;
};
const A = FIXTURE.servers.a.url;
const A_CLAIMED = FIXTURE.replies.aClaimed;
const reply = (fields: Record<string, unknown>): string =>
  JSON.stringify({ stageUtility: "server", v: 1, serverId: "srv-x", name: "X", url: A, claimed: true, ...fields });
/** The device's secret, as the state folder holds it, and where it should take the screen. */
const TOKEN = "device-secret-1";
const ENROLL = `${A}/enroll?device=dev-1&token=${TOKEN}`;
const IGNORED = "[kiosk] ignored a discovery reply whose url or serverId is not a Stage Utility server's";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-linux-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const has = (cmd: string): boolean => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;

/** The launcher the installer writes, for a state folder at `dir`. */
/** The installer's own list of ports a browser will not connect to. */
const BAD_PORTS = /^BAD_PORTS="([0-9 ]+)"$/m.exec(fs.readFileSync(SCRIPT, "utf8"))?.[1];
assert.ok(BAD_PORTS, "install-linux.sh sets no BAD_PORTS");

function render(dir: string): string {
  const body = /<<LAUNCHER\n([\s\S]*?)\nLAUNCHER\n/.exec(fs.readFileSync(SCRIPT, "utf8"))?.[1];
  assert.ok(body, "install-linux.sh has no launcher");
  const r = spawnSync("bash", ["-c", `cat <<LAUNCHER\n${body}\nLAUNCHER`], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", STATE_DIR: dir, PORT: "8789", BAD_PORTS },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** A state folder as the installer leaves it. */
function stateDir(): string {
  const dir = fs.mkdtempSync(path.join(TMP, "state-"));
  fs.writeFileSync(path.join(dir, "device-id"), "dev-1");
  fs.writeFileSync(path.join(dir, "token"), TOKEN);
  return dir;
}

interface Boot {
  /** Every probe sent, as sent. */
  probes: string[];
  /** What Chromium was started with. */
  argv: string[];
  /** The launcher's stderr. */
  log: string;
  /** What bound-to holds after, or null. */
  bound: string | null;
}

/** One boot of the launcher in `dir`. Probe n (from 1) hears `answers[n - 1]`, the
 *  replies back to back as they arrive on the socket, or nothing. */
/** The launcher's address check, swapped for one that takes anything, so a test can
 *  hand the start page an address the check would have refused. */
const NO_ADDRESS_CHECK = "server_url() { printf '%s' \"$1\"; }";

function boot(dir: string, answers: string[][], hostname = "kiosk-1", addressCheck = true): Boot {
  const bin = fs.mkdtempSync(path.join(TMP, "bin-"));
  const shim = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const probes = path.join(dir, "probes");
  fs.rmSync(probes, { force: true });
  answers.forEach((r, n) => fs.writeFileSync(path.join(dir, `reply.${n + 1}`), r.join("")));
  shim("socat", [
    `cat >> "${probes}"; echo >> "${probes}"`,
    `n="$(wc -l < "${probes}" | tr -d ' ')"`,
    `[ -f "${dir}/reply.$n" ] && cat "${dir}/reply.$n"`,
    // Out of answers: stop the loop rather than probe for ever.
    `[ "$n" -gt ${answers.length + 2} ] && kill "$(cat "${dir}/pid")"`,
    "exit 0",
  ].join("\n"));
  shim("chromium-browser", `for a in "$@"; do printf '%s\\n' "$a"; done > "${dir}/argv"`);
  shim("sleep", "exit 0");
  shim("hostname", `printf '%s\\n' '${hostname.replace(/'/g, "'\\''")}'`);
  const launcher = path.join(dir, "launcher");
  let text = render(dir);
  if (!addressCheck) {
    const swapped = text.replace(/^server_url\(\) \{\n[\s\S]*?\n\}$/m, NO_ADDRESS_CHECK);
    assert.notEqual(swapped, text, "the launcher has no server_url() to swap");
    text = swapped;
  }
  fs.writeFileSync(launcher, text, { mode: 0o755 });
  // The launcher's pid is the shell's, as it execs, so the socat stub can end it.
  const r = spawnSync("bash", ["-c", 'echo $$ > "$1/pid"; exec bash "$1/launcher"', "bash", dir], {
    encoding: "utf8", timeout: 30_000, env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : null);
  return {
    probes: (read("probes") ?? "").split("\n").filter(Boolean),
    argv: (read("argv") ?? "").split("\n").filter(Boolean),
    log: r.stderr.trim(),
    bound: read("bound-to"),
  };
}

/** The one page Chromium was told to open: whatever follows `--`. */
function page(b: Boot): string {
  const at = b.argv.indexOf("--");
  assert.ok(at >= 0, `Chromium was started with no "--" before its page: ${JSON.stringify(b.argv)}`);
  assert.equal(at, b.argv.length - 2, `"--" is not the second-last argument: ${JSON.stringify(b.argv)}`);
  return b.argv[at + 1];
}

/** The start page's own values: the server it waits for, the host it names while
 *  waiting, and where it sends Chromium once the server answers. */
function start(b: Boot): { server: string; host: string; target: string } {
  const html = fs.readFileSync(fileURLToPath(page(b)), "utf8");
  const m = /^var server = "([^"]*)", host = "([^"]*)", target = "([^"]*)";$/m.exec(html);
  assert.ok(m, "the start page names no server, host and target");
  return { server: m[1], host: m[2], target: m[3] };
}
const target = (b: Boot): string => start(b).target;

/** Run the start page's script with the server down: what it says, and whether it
 *  schedules another try. Chromium is not here, so fetch is a stub that fails. */
async function whileDown(b: Boot): Promise<{ text: string; retries: number[] }> {
  const html = fs.readFileSync(fileURLToPath(page(b)), "utf8");
  const code = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
  assert.ok(code, "the start page has no script");
  const el = { textContent: "" };
  const retries: number[] = [];
  const errors: unknown[] = [];
  const ctx = {
    URL, AbortController,
    fetch: () => Promise.reject(new TypeError("Failed to fetch")),
    setTimeout: (_f: unknown, ms: number) => { retries.push(ms); return 0; },
    clearTimeout: () => undefined,
    document: { getElementById: () => el },
    location: { replace: () => assert.fail("navigated with the server down") },
  };
  const onRejection = (e: unknown) => errors.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    vm.runInNewContext(code, ctx);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  assert.deepEqual(errors.map(String), [], "the start page threw while the server was down");
  return { text: el.textContent, retries: retries.filter((ms) => ms === 3000) };
}

describe("the install-linux.sh launcher, against replies from anything on the LAN", () => {
  it("refuses a reply whose url would be a Chromium switch, says so, and opens the real server", () => {
    const evil = reply({ url: "--renderer-cmd-prefix=touch /tmp/x" });
    const b = boot(stateDir(), [[evil], [A_CLAIMED]]);
    assert.equal(target(b), ENROLL);
    assert.equal(b.log, IGNORED);
    assert.equal(b.probes.length, 2);
  });

  // A crafted reply that arrives first is dropped, not taken as "the first": the
  // first well-formed reply of the same answer is the one opened.
  it("opens the first well-formed reply when a crafted one arrives before two real ones", () => {
    const second = reply({ serverId: "srv-y", url: "http://192.0.2.20:8788", claimed: false });
    const b = boot(stateDir(), [[reply({ url: "javascript:alert(1)" }), reply({ claimed: false }), second]]);
    assert.equal(target(b), ENROLL);
    assert.equal(b.log, IGNORED);
    assert.equal(b.probes.length, 1);
    assert.equal(b.bound, null);
  });

  it("refuses a url with a path, a query or a quote, and keeps one with only a trailing slash", () => {
    for (const url of [
      `${A}/x`, `${A}?a=b`, `${A}"`, "file:///etc/passwd", `javascript:alert(1)`,
      // Addresses a browser refuses, so the start page could never wait on them.
      "http://999.1.1.1", "http://192.168.1.500", "http://192.168.1.50:99999", "http://192.0.2.10:0",
      "http://192.168.1.500.", "http://999.1.1.1.", "http://1.2.3.4.5.", "http://a.0x10",
      // Ports a browser will not connect to.
      "http://192.0.2.10:22", "http://192.0.2.10:6000", "http://192.0.2.10:010080",
    ]) {
      const b = boot(stateDir(), [[reply({ url })], [A_CLAIMED]]);
      assert.equal(b.log, IGNORED, url);
      assert.equal(b.probes.length, 2, url);
    }
    const b = boot(stateDir(), [[reply({ url: `${A}/` })]]);
    assert.equal(target(b), ENROLL);
  });

  it("keeps the token off Chromium's command line, in a start page only the kiosk user can read", () => {
    const dir = stateDir();
    const b = boot(dir, [[A_CLAIMED]]);
    const start = path.join(dir, "start.html");
    assert.equal(page(b), `file://${start}`);
    assert.ok(!b.argv.some((a) => a.includes(TOKEN)), `the token is on the command line: ${JSON.stringify(b.argv)}`);
    assert.equal(fs.statSync(start).mode & 0o777, 0o600);
    assert.equal(target(b), ENROLL);
  });

  it("puts only cleaned token text in the start page, so a quote in the token file cannot end its string", () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "token"), 'ffff"ffff');
    assert.equal(target(boot(dir, [[A_CLAIMED]])), `${A}/enroll?device=dev-1&token=ffffffff`);
  });

  it("names the server's host and port while it waits, and tries again", async () => {
    const b = boot(stateDir(), [[A_CLAIMED]]);
    assert.equal(start(b).host, "192.0.2.10:8788");
    assert.deepEqual(await whileDown(b), { text: "Waiting for Stage Utility at 192.0.2.10:8788", retries: [3000] });
  });

  // The page does not parse the address itself: a `new URL` there once threw, inside
  // its retry handler, on addresses the shell had let through, leaving a black screen
  // that never tried again. The launcher now refuses every address in the samples
  // below, so the page is given them with that check switched off, to hold the page
  // to not parsing whatever it is given.
  for (const host of ["192.168.1.500", "192.168.1.500.", "192.168.1.50:99999", "a.0x10"]) {
    it(`waits and tries again whatever address it is given, even ${host}`, async () => {
      const dir = stateDir();
      fs.writeFileSync(path.join(dir, "server"), `http://${host}\n`);
      const b = boot(dir, [], "kiosk-1", false);
      assert.equal(start(b).server, `http://${host}`);
      assert.deepEqual(await whileDown(b), { text: `Waiting for Stage Utility at ${host}`, retries: [3000] });
    });
  }

  it("puts nothing between the switches and the page that could be read as a switch", () => {
    const b = boot(stateDir(), [[A_CLAIMED]]);
    page(b);
    assert.ok(b.argv.slice(0, -2).every((a) => a.startsWith("--")), JSON.stringify(b.argv));
  });

  it("does not remember a crafted serverId, so the probe after a reboot is still JSON", () => {
    const dir = stateDir();
    const first = boot(dir, [[reply({ serverId: 'x\\"' })], [A_CLAIMED]]);
    assert.equal(first.log, IGNORED);
    assert.equal(first.bound, "srv-a");
    const second = boot(dir, [[A_CLAIMED]]);
    for (const p of [...first.probes, ...second.probes]) assert.doesNotThrow(() => JSON.parse(p), p);
    assert.equal((JSON.parse(second.probes[0]) as { boundTo?: string }).boundTo, "srv-a");
  });

  it("does not send a bound-to that is not a server id, so a screen poisoned before this fix recovers", () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "bound-to"), 'x\\"');
    const b = boot(dir, [[A_CLAIMED]]);
    const probe = JSON.parse(b.probes[0]) as { boundTo?: string };
    assert.equal(probe.boundTo, undefined);
    assert.equal(b.bound, "srv-a");
  });

  it("sends a probe that is JSON whatever this machine is called", () => {
    const b = boot(stateDir(), [[A_CLAIMED]], 'pi"},"boundTo":"evil\\');
    const probe = JSON.parse(b.probes[0]) as { hostname: string; boundTo?: string };
    assert.equal(probe.hostname, "piboundTo:evil");
    assert.equal(probe.boundTo, undefined);
  });

  it("finds the server by discovery when the server file is not an address", () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "server"), "--gpu-launcher=sh\n");
    const b = boot(dir, [[A_CLAIMED]]);
    assert.match(b.log, /^\[kiosk\] .*\/server is not an http:\/\/ or https:\/\/ address with only a host and port; finding the server by discovery instead$/);
    assert.equal(target(b), ENROLL);
  });

  it("uses a server file holding an address, trailing slash and all", () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "server"), `${A}/\n`);
    const b = boot(dir, []);
    assert.equal(b.probes.length, 0);
    assert.equal(target(b), ENROLL);
  });

  it("takes a server file with no scheme as http, as the Mac helper does", () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "server"), `${A.replace("http://", "")}\n`);
    const b = boot(dir, []);
    assert.equal(b.probes.length, 0);
    assert.equal(target(b), ENROLL);
  });

  // scripts/lint-shell.sh checks the installer, which holds the launcher as a
  // here-document ShellCheck reads as text. This checks what is written to disk.
  it("is clean under ShellCheck as written", { skip: !has("shellcheck") && "shellcheck is not installed" }, () => {
    const file = path.join(stateDir(), "launcher");
    fs.writeFileSync(file, render("/var/lib/stage-utility-display"));
    const r = spawnSync("shellcheck", ["-s", "bash", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
  });
});

interface Install {
  status: number | null;
  err: string;
  /** The scratch root every system path was moved under. */
  root: string;
  chown: string[];
  /** The token's mode just before each chmod of it. */
  tokenChmod: string[];
  /** Each runuser call, up to its "--". */
  runuser: string[];
  systemctl: string[];
  unit: string | null;
  launcher: string | null;
}

/** The installer's system paths, each moved under a scratch root. Each must appear in the script. */
const SYSTEM_PATHS = [
  "/etc/systemd/system/stage-utility-kiosk.service",
  "/etc/xdg/autostart/stage-utility-noblank.desktop",
  "/usr/local/bin/stage-utility-kiosk",
  "/usr/sbin/runuser",
  "/var/lib/stage-utility-display",
];

interface InstallOptions {
  env?: Record<string, string>;
  /** Called with the scratch root before the installer runs. */
  prepare?: (root: string) => void;
  /** False: runuser notes the call and runs nothing. */
  runAsKiosk?: boolean;
  /** Where runuser is: on PATH, only in /usr/sbin (off PATH), or nowhere. */
  runuserAt?: "path" | "sbin" | "none";
  /** The umask root runs the installer under. */
  umask?: string;
}

/** Run the installer as root would, with `users` ("name:uid:gid") as the only
 *  accounts, every system path under a scratch root and every system tool stubbed. */
function install(users: string[], opts: InstallOptions = {}): Install {
  const { env = {}, prepare, runAsKiosk = true, runuserAt = "path", umask = "022" } = opts;
  const root = fs.mkdtempSync(path.join(TMP, "root-"));
  let script = fs.readFileSync(SCRIPT, "utf8");
  for (const p of SYSTEM_PATHS) {
    assert.ok(script.includes(p), `install-linux.sh no longer names ${p}; move it under the scratch root here`);
    script = script.split(p).join(root + p);
    fs.mkdirSync(path.dirname(root + p), { recursive: true });
  }
  const file = path.join(root, "install-linux.sh");
  fs.writeFileSync(file, script);
  prepare?.(root);
  const bin = path.join(root, "stub-bin");
  fs.mkdirSync(bin);
  const shim = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const passwd = path.join(root, "passwd");
  fs.writeFileSync(passwd, users.map((u) => `${u}\n`).join(""));
  shim("id", [
    'if [ $# -eq 1 ]; then echo 0; exit 0; fi',
    `line="$(grep "^$2:" "${passwd}")" || exit 1`,
    'case $1 in -u) echo "$line" | cut -d: -f2 ;; -g) echo "$line" | cut -d: -f3 ;; esac',
  ].join("\n"));
  shim("getent", `awk -F: -v u="$2" '$2 == u { print $1 ":x:" $2 ":" $3 }' "${passwd}"`);
  shim("chown", `echo "$*" >> "${root}/chown.log"`);
  shim("chmod", [
    `case $2 in */token) ls -ln "$2" | cut -c1-10 >> "${root}/chmod.log" ;; esac`,
    `exec ${REAL_CHMOD} "$@"`,
  ].join("\n"));
  // Tests are not root, so this cannot switch user; it notes who the command was
  // for and runs it, or, with runAsKiosk false, notes it and runs nothing.
  const runuser = [
    "#!/bin/sh",
    `a=""; while [ "$1" != "--" ]; do a="$a $1"; shift; done; shift`,
    `echo "\${a# } --" >> "${root}/runuser.log"`,
    runAsKiosk ? 'exec "$@"' : "exit 0",
  ].join("\n");
  if (runuserAt === "path") fs.writeFileSync(path.join(bin, "runuser"), runuser, { mode: 0o755 });
  if (runuserAt === "sbin") fs.writeFileSync(root + "/usr/sbin/runuser", runuser, { mode: 0o755 });
  shim("systemctl", `echo "$*" >> "${root}/systemctl.log"`);
  for (const t of ["apt-get", "chromium-browser", "socat", "unclutter"]) shim(t, "exit 0");
  // Started under the usual umask unless a test says otherwise, so a file the
  // script does not protect shows it.
  const r = spawnSync("sh", ["-c", `umask ${umask}; exec sh "$0"`, file], {
    encoding: "utf8", timeout: 30_000, env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
  });
  const read = (p: string) => (fs.existsSync(root + p) ? fs.readFileSync(root + p, "utf8") : null);
  const lines = (p: string) => (read(p) ?? "").split("\n").filter(Boolean);
  return {
    status: r.status, err: r.stderr, root,
    chown: lines("/chown.log"), systemctl: lines("/systemctl.log"),
    tokenChmod: lines("/chmod.log"), runuser: lines("/runuser.log"),
    unit: read("/etc/systemd/system/stage-utility-kiosk.service"),
    launcher: read("/usr/local/bin/stage-utility-kiosk"),
  };
}

const mode = (p: string) => fs.statSync(p).mode & 0o777;
const REAL_CHMOD = spawnSync("sh", ["-c", "command -v chmod"], { encoding: "utf8" }).stdout.trim();

describe("install-linux.sh, run as root with the system stubbed", () => {
  it("creates the token readable only by its owner from the first write, and leaves the launcher runnable", () => {
    const r = install(["pi:1000:1000"]);
    assert.equal(r.status, 0, r.err);
    const state = r.root + "/var/lib/stage-utility-display";
    assert.deepEqual(r.chown, [`-R -h 1000:1000 ${state}`]);
    assert.deepEqual(r.tokenChmod, ["-rw-------"]);
    assert.equal(mode(`${state}/token`), 0o600);
    assert.equal(mode(`${state}/device-id`), 0o644);
    assert.equal(mode(state), 0o700);
    assert.equal(mode(r.root + "/usr/local/bin/stage-utility-kiosk"), 0o755);
  });

  it("writes the device id, token and server file as the kiosk user, never as root", () => {
    const env = { STAGE_SERVER: "http://192.0.2.10:8788" };
    const r = install(["pi:1000:1000"], { env, runAsKiosk: false });
    const state = r.root + "/var/lib/stage-utility-display";
    assert.deepEqual(r.runuser, ["-u pi --", "-u pi --"]);
    assert.deepEqual(fs.readdirSync(state), []);
    const ran = install(["pi:1000:1000"], { env });
    assert.equal(ran.status, 0, ran.err);
    assert.deepEqual(fs.readdirSync(ran.root + "/var/lib/stage-utility-display").sort(), ["device-id", "server", "token"]);
  });

  it("stops before touching the state folder when runuser is nowhere to be found", () => {
    const r = install(["pi:1000:1000"], { runuserAt: "none" });
    assert.notEqual(r.status, 0);
    assert.match(r.err, /^runuser \(from util-linux\) was not found on PATH or in \/usr\/sbin; the installer needs it to write the state folder as pi\.$/m);
    assert.equal(fs.existsSync(r.root + "/var/lib/stage-utility-display"), false);
    assert.deepEqual(r.chown, []);
  });

  it("finds runuser in /usr/sbin when the PATH of a plain su shell lacks it", () => {
    const r = install(["pi:1000:1000"], { runuserAt: "sbin" });
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.runuser, ["-u pi --", "-u pi --"]);
  });

  it("leaves the launcher and the unit readable and runnable under a root umask of 077", () => {
    const r = install(["pi:1000:1000"], { umask: "077" });
    assert.equal(r.status, 0, r.err);
    assert.equal(mode(r.root + "/usr/local/bin/stage-utility-kiosk"), 0o755);
    assert.equal(mode(r.root + "/etc/systemd/system/stage-utility-kiosk.service"), 0o644);
    assert.equal(mode(r.root + "/var/lib/stage-utility-display/token"), 0o600);
  });

  it("runs the display as uid 1000 by number, so a rename after install is followed", () => {
    const r = install(["pi:1000:1000"]);
    assert.match(r.unit ?? "", /^User=1000$/m);
  });

  it("with no uid 1000, uses the sudo user's own uid and gid everywhere", () => {
    const r = install(["alice:1234:1235"], { env: { SUDO_USER: "alice" } });
    assert.equal(r.status, 0, r.err);
    assert.match(r.chown[0], /^-R -h 1234:1235 /);
    assert.equal(r.runuser[0], "-u alice --");
    assert.match(r.unit ?? "", /^User=1234$/m);
  });

  for (const name of ["", "device-id", "token", "server"]) {
    it(`refuses to write through a symlink at the state folder${name ? `'s ${name}` : ""}`, () => {
      let outside = "";
      const r = install(["pi:1000:1000"], { env: { STAGE_SERVER: "http://192.0.2.10:8788" }, prepare: (root) => {
        const state = root + "/var/lib/stage-utility-display";
        outside = path.join(root, "outside");
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, "victim"), "root's own file\n", { mode: 0o600 });
        if (name) {
          fs.mkdirSync(state);
          fs.writeFileSync(path.join(state, "device-id"), "dev-1");
          fs.writeFileSync(path.join(state, "token"), "f".repeat(8));
          fs.rmSync(path.join(state, name), { force: true });
          fs.symlinkSync(path.join(outside, "victim"), path.join(state, name));
        } else {
          fs.symlinkSync(outside, state);
        }
      } });
      assert.notEqual(r.status, 0);
      assert.match(r.err, /is a symbolic link, which the installer will not write through\. Remove it and run the installer again\.$/m);
      assert.equal(fs.readFileSync(path.join(outside, "victim"), "utf8"), "root's own file\n");
      assert.equal(mode(path.join(outside, "victim")), 0o600);
      assert.deepEqual(fs.readdirSync(outside), ["victim"]);
      assert.equal(r.launcher, null);
    });
  }

  it("refuses, writing nothing, when there is no user to run the display as", () => {
    const r = install([]);
    assert.notEqual(r.status, 0);
    assert.match(r.err, /There is no user pi to run the display as/);
    assert.equal(r.unit, null);
    assert.deepEqual(r.chown, []);
  });

  for (const [name, value] of [["STAGE_KIOSK_PORT", "8789; touch /tmp/x"], ["STAGE_KIOSK_UID", "1000; x"]] as const) {
    it(`refuses a ${name} that is not a number, before writing anything`, () => {
      const r = install(["pi:1000:1000"], { env: { [name]: value } });
      assert.notEqual(r.status, 0);
      assert.match(r.err, new RegExp(`^${name} must be a number$`, "m"));
      assert.equal(r.launcher, null);
    });
  }

  it("writes STAGE_SERVER as an address the launcher takes, scheme added", () => {
    const r = install(["pi:1000:1000"], { env: { STAGE_SERVER: "192.0.2.10:8788/" } });
    assert.equal(r.status, 0, r.err);
    assert.equal(fs.readFileSync(r.root + "/var/lib/stage-utility-display/server", "utf8"), "http://192.0.2.10:8788\n");
  });

  // The installer's sh check and the launcher's bash one are two copies of one rule,
  // so each address is put to both and they must agree.
  it("refuses at the terminal exactly the STAGE_SERVER values the launcher would refuse", () => {
    const samples = [
      "192.0.2.10:8788", "http://192.0.2.10:8788/", "https://stage.example", "--gpu-launcher=sh", "http://h/x",
      "ftp://h", "http://h:1:2", "http://", "http://:80", "http://h:", "http://h:123456", "http://h:8a", "http://h\"",
      "http://192.168.1.500", "http://192.168.1.50:99999", "http://h:0", "http://999.1.1.1", "http://192.168.1.50:65535",
      "http://010.1.1.1", "http://1.2.3", "http://a.5", "http://stage-2.example:1",
      "http://192.168.1.500.", "http://999.1.1.1.", "http://1.2.3.4.5.", "http://a.0x10", "http://a.0xg",
      "http://h:22", "http://h:6000", "http://h:010080", "http://h:6001", "http://h:8788",
    ];
    for (const v of samples) {
      const dir = stateDir();
      fs.writeFileSync(path.join(dir, "server"), `${v}\n`);
      const launcherTakes = boot(dir, [[A_CLAIMED]]).probes.length === 0;
      const r = install(["pi:1000:1000"], { env: { STAGE_SERVER: v } });
      assert.equal(r.status === 0, launcherTakes, `${v}: installer exit ${r.status}, launcher ${launcherTakes ? "takes" : "refuses"} it`);
      if (!launcherTakes) {
        assert.match(r.err, /^STAGE_SERVER must be an http:\/\/ or https:\/\/ address with only a host and port$/m, v);
        assert.equal(r.launcher, null, v);
      }
    }
  });

  it("restarts the service, so a re-run replaces the launcher that is running", () => {
    const r = install(["pi:1000:1000"]);
    assert.deepEqual(r.systemctl, ["daemon-reload", "enable stage-utility-kiosk.service", "restart stage-utility-kiosk.service"]);
  });
});
