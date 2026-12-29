// The launcher install-macos.sh --browser writes, run for real.
//
// It is rendered from the installer's here-document the way the installer renders
// it, then run whole under /bin/bash (3.2 on a Mac, which is what runs it there)
// with the network and the browser stubbed: `nc` answers each probe from a file
// and records what was sent, `ifconfig` names the broadcast addresses, `open` and
// the Chrome binary record their argv instead of opening a window, and `logger`
// records what would reach the system log. Every other program it runs is a
// stand-in that notes its argv and runs the real one, and nothing else is on PATH.
// So what these tests see is what a Mac would hand its browser, and every other
// program, for a given set of discovery replies.
//
// A discovery reply is unauthenticated: any host on the LAN can send one. The
// replies below are the ones such a host could send.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../main/services/fixtures/scratch-dir.js";
import { writeShim } from "../main/services/fixtures/write-shim.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAC = path.join(ROOT, "scripts/kiosk/install-macos.sh");
const LINUX = path.join(ROOT, "scripts/kiosk/install-linux.sh");
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, "helper/macos/Fixtures/release-handover.json"), "utf8")) as {
  servers: Record<"a", { url: string }>;
  replies: Record<"aClaimed", string>;
};
const A = FIXTURE.servers.a.url;
const A_CLAIMED = FIXTURE.replies.aClaimed;
const reply = (fields: Record<string, unknown>): string =>
  JSON.stringify({ stageUtility: "server", v: 1, serverId: "srv-x", name: "X", url: A, claimed: true, ...fields });
// Made up, and in the shape a token can take (clean() keeps only A-Za-z0-9._:-),
// so a copy of it anywhere is found whole.
const TOKEN = "fake-token-0123456789abcdef";
const ENROLL = `${A}/enroll?device=dev-1&token=${TOKEN}`;
const IGNORED = "[kiosk] ignored a discovery reply whose url or serverId is not a Stage Utility server's";
// The bash a Mac runs the launcher with. Elsewhere, whatever bash there is.
const BASH = fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";

// A space in it, as /Library/Application Support has, so the page's address is
// held to one. Every folder below is made inside a folder with a space in its name.
const spaced = (): string => {
  const dir = path.join(scratchDir(), "kiosk macos");
  fs.mkdirSync(dir);
  return dir;
};
const TMP = spaced();

const has = (cmd: string): boolean => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;

/** An installer's own list of ports a browser will not connect to. */
function badPorts(script: string): string {
  const found = [...fs.readFileSync(script, "utf8").matchAll(/^BAD_PORTS="([0-9 ]+)"$/gm)];
  assert.equal(found.length, 1, `${path.basename(script)} sets BAD_PORTS ${found.length} times`);
  return found[0][1];
}

/** The launcher an installer writes, with the installer's variables as given. */
function render(script: string, open: RegExp, vars: Record<string, string>): string {
  const body = open.exec(fs.readFileSync(script, "utf8"))?.[1];
  assert.ok(body, `${path.basename(script)} has no launcher`);
  const r = spawnSync(BASH, ["-c", `cat <<LAUNCHER\n${body}\nLAUNCHER`], {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...vars },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const MAC_LAUNCHER = /cat >"\$BIN" <<LAUNCHER\n([\s\S]*?)\nLAUNCHER\n/;
const LINUX_LAUNCHER = /<<LAUNCHER\n([\s\S]*?)\nLAUNCHER\n/;

/** A state folder as the installer leaves it, the folder the launcher looks for
 *  Chrome in, and the account's own temporary folder (DARWIN_USER_TEMP_DIR, 0700). */
interface State { dir: string; apps: string; user: string }
function stateDir(): State {
  const root = spaced();
  const dir = path.join(root, "state");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "device-id"), "dev-1");
  fs.writeFileSync(path.join(dir, "token"), TOKEN);
  const user = path.join(root, "user-T");
  fs.mkdirSync(user, { mode: 0o700 });
  fs.chmodSync(user, 0o700);
  return { dir, apps: path.join(dir, "Applications"), user };
}
/** Where the launcher writes its start page when the account's own folder is there. */
const startPage = (s: State) => path.join(s.user, "stage-utility-start.html");

// Every program the launcher runs that is not a stub below. The launcher is run
// with only the stubs' folder on PATH, so each of these is a stand-in that notes
// its argv and then runs the real one, and a program it runs BY NAME that is
// missing here fails the run. What this cannot see: a program run by its full
// path (/usr/bin/printf, /bin/sh -c), which skips PATH, and what a program is
// handed in its environment (an exported variable). The source guard in "the
// device token" below covers those, from the rendered launcher's text.
const TOOLS = ["awk", "cat", "grep", "head", "id", "rm", "sed", "sort", "tr", "wc"];
const REAL = new Map(TOOLS.map((t) => {
  // The system's own, not whatever wraps it on this PATH.
  const where = spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).stdout.trim();
  assert.ok(where.startsWith("/"), `no ${t} on this machine`);
  return [t, where];
}));

interface Boot {
  /** Every probe sent, as sent, one per nc call. */
  probes: string[];
  /** The browser it opened, as argv: `open -a Safari <page>`, or Chrome's. */
  argv: string[];
  /** Every program's argv, as each was started, one per line, arguments apart by \x1f. */
  calls: string;
  /** The launcher's stderr, and its stdout. */
  log: string;
  stdout: string;
  status: number | null;
  /** What reached the system log. */
  syslog: string[];
  /** What bound-to holds after, or null. */
  bound: string | null;
}

/**
 * One boot of the launcher. nc call n (from 1) hears `answers[n - 1]`, the replies
 * back to back as they arrive on the socket, or nothing. `broadcasts` are the
 * addresses ifconfig names; each probe goes to each of them, then 255.255.255.255.
 * What the stubs note goes to a folder of their own, so a state folder can be
 * made unwritable.
 */
function boot(
  s: State,
  answers: string[][],
  opts: { broadcasts?: string[]; chrome?: boolean; hostname?: string; ifconfig?: string; getconf?: string } = {},
): Boot {
  const { dir, apps, user } = s;
  const work = spaced();
  const out = path.join(work, "out");
  const bin = path.join(work, "bin");
  fs.mkdirSync(out);
  fs.mkdirSync(bin);
  const record = `{ printf '%s' "\${0##*/}"; for a in "$@"; do printf '\\037%s' "$a"; done; echo; } >> "${out}/calls"`;
  const shim = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeShim(path.dirname(file), path.basename(file), `${record}\n${body}`);
  };
  for (const [t, where] of REAL) shim(path.join(bin, t), `exec '${where}' "$@"`);
  const probes = path.join(out, "probes");
  answers.forEach((r, n) => fs.writeFileSync(path.join(out, `reply.${n + 1}`), r.join("")));
  shim(path.join(bin, "nc"), [
    `cat >> "${probes}"; echo >> "${probes}"`,
    `n="$(wc -l < "${probes}" | tr -d ' ')"`,
    `[ -f "${out}/reply.$n" ] && cat "${out}/reply.$n"`,
    // Out of answers: stop the loop rather than probe for ever.
    `[ "$n" -gt ${answers.length + 4} ] && kill "$(cat "${out}/pid")"`,
    "exit 0",
  ].join("\n"));
  const bcast = (opts.broadcasts ?? []).map((b) => `printf '\\tinet 10.0.0.2 netmask 0xffffff00 broadcast %s\\n' '${b}'`).join("\n");
  shim(path.join(bin, "ifconfig"), opts.ifconfig ?? (bcast || "exit 0"));
  shim(path.join(bin, "open"), `for a in "$@"; do printf '%s\\n' "$a"; done > "${out}/argv"`);
  shim(path.join(bin, "logger"), `printf '%s\\n' "$*" >> "${out}/syslog"`);
  shim(path.join(bin, "sleep"), "exit 0");
  // As macOS answers it: the folder, with a slash after it.
  shim(path.join(bin, "getconf"), opts.getconf ?? `[ "$1" = DARWIN_USER_TEMP_DIR ] && printf '%s/\\n' '${user}'`);
  const name = opts.hostname ?? "mac-1";
  fs.writeFileSync(path.join(out, "hostname"), `${name}\n`);
  shim(path.join(bin, "hostname"), `cat '${path.join(out, "hostname")}'`);
  if (opts.chrome) shim(path.join(apps, "Google Chrome.app/Contents/MacOS/Google Chrome"), `for a in "$@"; do printf '%s\\n' "$a"; done > "${out}/argv"`);
  writeShim(out, "launcher", render(MAC, MAC_LAUNCHER, { STATE_DIR: dir, PORT: "8789", BAD_PORTS: badPorts(MAC), APPS_DIR: apps }));
  // The launcher's pid is the shell's, as it execs, so the nc stub can end it.
  const r = spawnSync(BASH, ["-c", `echo $$ > "$1/pid"; exec ${BASH} "$1/launcher"`, "bash", out], {
    encoding: "utf8", timeout: 30_000, env: { PATH: bin },
  });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
  return {
    probes: (read(probes) ?? "").split("\n").filter(Boolean),
    argv: (read(path.join(out, "argv")) ?? "").split("\n").filter(Boolean),
    calls: read(path.join(out, "calls")) ?? "",
    log: r.stderr.trim(),
    stdout: r.stdout,
    status: r.status,
    syslog: (read(path.join(out, "syslog")) ?? "").split("\n").filter(Boolean),
    bound: read(path.join(dir, "bound-to")),
  };
}

/** The page Safari was opened on. */
function safari(b: Boot): string {
  assert.deepEqual(b.argv.slice(0, 2), ["-a", "Safari"], JSON.stringify(b.argv));
  assert.equal(b.argv.length, 3, JSON.stringify(b.argv));
  return b.argv[2];
}

/** The start page's own values: the server it waits for, the host it names while
 *  waiting, and where it sends the browser once the server answers. */
function start(page: string): { server: string; host: string; target: string } {
  const html = fs.readFileSync(fileURLToPath(page), "utf8");
  const m = /^var server = "([^"]*)", host = "([^"]*)", target = "([^"]*)";$/m.exec(html);
  assert.ok(m, "the start page names no server, host and target");
  return { server: m[1], host: m[2], target: m[3] };
}

/** Where the page Safari was opened on sends it. */
const target = (b: Boot): string => start(safari(b)).target;

describe("the install-macos.sh --browser launcher, against replies from anything on the LAN", () => {
  it("opens the server a well-formed reply names, and remembers it", () => {
    const b = boot(stateDir(), [[A_CLAIMED]]);
    assert.equal(target(b), ENROLL);
    assert.equal(b.bound, "srv-a");
    assert.equal(b.log, "");
  });

  const crafted: [string, string][] = [
    ["a serverId with a quote", reply({ serverId: 'x\\"' })],
    ["a serverId over 128 characters", reply({ serverId: "s".repeat(129) })],
    ["a javascript: url", reply({ url: "javascript:alert(1)" })],
    ["a url on a port browsers block", reply({ url: "http://192.0.2.10:6000" })],
    ["a url with a path", reply({ url: `${A}/x` })],
    ["a url whose host is no IPv4 address", reply({ url: "http://192.168.1.500" })],
    ["a url on port 0", reply({ url: "http://192.0.2.10:0" })],
  ];
  for (const [label, evil] of crafted) {
    it(`ignores a reply with ${label}, says so, remembers nothing from it, and opens the real server`, () => {
      const b = boot(stateDir(), [[evil], [A_CLAIMED]]);
      assert.equal(target(b), ENROLL);
      assert.equal(b.log, IGNORED);
      assert.deepEqual(b.syslog, [`-t stage-utility-kiosk ${IGNORED}`]);
      assert.equal(b.probes.length, 2);
      assert.equal(b.bound, "srv-a");
      for (const p of b.probes) assert.doesNotThrow(() => JSON.parse(p), p);
    });
  }

  it("picks the well-formed reply when a crafted one arrives first in the same answer", () => {
    const b = boot(stateDir(), [[reply({ serverId: "srv-evil", url: "javascript:alert(1)" }), A_CLAIMED]]);
    assert.equal(target(b), ENROLL);
    assert.equal(b.bound, "srv-a");
    assert.equal(b.probes.length, 1);
  });

  it("still hears a server on the next network when a crafted reply answers on the first", () => {
    const b = boot(stateDir(), [[reply({ url: "javascript:alert(1)" })], [A_CLAIMED]], { broadcasts: ["10.0.0.255"] });
    assert.equal(target(b), ENROLL);
    assert.equal(b.probes.length, 2, "one probe, sent to each of two addresses");
    assert.equal(b.log, IGNORED);
  });

  it("does not send a bound-to that is not a server id, so a Mac poisoned before this fix recovers", () => {
    const s = stateDir();
    fs.writeFileSync(path.join(s.dir, "bound-to"), 'x\\"');
    const b = boot(s, [[A_CLAIMED]]);
    const probe = JSON.parse(b.probes[0]) as { boundTo?: string };
    assert.equal(probe.boundTo, undefined);
    assert.equal(b.bound, "srv-a");
  });

  // A server file skips discovery, and is held to the rules a reply is, as the Linux
  // launcher holds its own: one that is not an address is ignored and said, and the
  // server is found by discovery.
  describe("a server file", () => {
    const FILE_IGNORED = (dir: string) => `[kiosk] ${dir}/server is not an http:// or https:// address with only a host and port; finding the server by discovery instead`;
    const bad: [string, string][] = [
      ["a scheme that is not http", "ftp://192.0.2.10:8788"],
      ["a javascript: url", "javascript:alert(1)"],
      ["a blocked port", "http://192.0.2.10:6000"],
      ["port 0", "http://192.0.2.10:0"],
      ["a port over 65535", "http://192.0.2.10:99999"],
      ["a host that is no IPv4 address", "http://192.168.1.500"],
      ["a junk host", "http://a b"],
      ["a path", `${A}/x`],
      ["a quote", `${A}"`],
      ["a newline inside it", `${A}\nhttp://192.0.2.99:8788`],
      ["a browser flag", "--gpu-launcher=sh"],
    ];
    for (const [label, content] of bad) {
      it(`ignores one with ${label}, says so, and finds the server by discovery`, () => {
        const s = stateDir();
        fs.writeFileSync(path.join(s.dir, "server"), `${content}\n`);
        const b = boot(s, [[A_CLAIMED]]);
        assert.equal(target(b), ENROLL);
        assert.equal(b.log, FILE_IGNORED(s.dir));
        assert.deepEqual(b.syslog, [`-t stage-utility-kiosk ${FILE_IGNORED(s.dir)}`]);
        assert.equal(b.probes.length, 1, "discovery ran");
      });
    }

    it("is used when it is an address, with no probe sent", () => {
      const s = stateDir();
      fs.writeFileSync(path.join(s.dir, "server"), "http://192.0.2.10:8788\n");
      const b = boot(s, [[A_CLAIMED]]);
      assert.equal(target(b), `http://192.0.2.10:8788/enroll?device=dev-1&token=${TOKEN}`);
      assert.equal(b.probes.length, 0);
      assert.equal(b.log, "");
    });

    it("is used with its scheme added and a trailing slash dropped", () => {
      const s = stateDir();
      fs.writeFileSync(path.join(s.dir, "server"), "192.0.2.10:8788/\n");
      const b = boot(s, [[A_CLAIMED]]);
      assert.equal(target(b), `http://192.0.2.10:8788/enroll?device=dev-1&token=${TOKEN}`);
      assert.equal(b.probes.length, 0);
    });
  });

  it("opens Chrome in kiosk mode when it is installed", () => {
    const b = boot(stateDir(), [[reply({ url: `${A}/` })]], { chrome: true });
    assert.equal(b.argv[0], "--kiosk");
    assert.equal(b.argv.at(-2), "--", "-- ends Chrome's switches before its page");
    assert.equal(start(b.argv.at(-1) ?? "").target, ENROLL);
  });

  // The address the screen enrols at carries its token, and any account on the Mac
  // can read any process's arguments (ps). So the browser is given a start page that
  // holds it, and every program the launcher starts is noted to show none was given it.
  describe("the device token", () => {
    const ME = os.userInfo().username;
    const START_MISSING = (dir: string) =>
      `[kiosk] could not write ${dir}/stage-utility-start.html as ${ME}, so there is nothing to open; run the installer again while this account is logged in`;
    const NO_USER_DIR = (got: string, dir: string) =>
      `[kiosk] getconf DARWIN_USER_TEMP_DIR gave no folder of ${ME}'s own ("${got}"); writing the start page in ${dir} instead`;
    /** Boot with the state folder as an install with nobody logged in leaves it to this account: not writable. */
    const unwritable = (s: State, opts: Parameters<typeof boot>[2] = {}): Boot => {
      fs.writeFileSync(path.join(s.dir, "server"), "http://192.0.2.10:8788\n");
      fs.chmodSync(s.dir, 0o555);
      try {
        return boot(s, [], opts);
      } finally {
        fs.chmodSync(s.dir, 0o755);
      }
    };
    const asRoot = process.getuid?.() === 0 && "root writes anywhere";

    for (const chrome of [false, true]) {
      it(`is on no program's command line and in no output, and reaches ${chrome ? "Chrome" : "Safari"} through a start page only this account can read`, () => {
        const s = stateDir();
        const b = boot(s, [[A_CLAIMED]], { chrome });
        const started = b.calls.split("\n").filter((c) => c.includes(TOKEN));
        assert.deepEqual(started, [], "a program was started with the token");
        assert.ok(!b.argv.some((a) => a.includes(TOKEN)), JSON.stringify(b.argv));
        assert.ok(![b.log, b.stdout, ...b.syslog, ...b.probes].some((t) => t.includes(TOKEN)), "the token was printed");
        // The notes are real: the token file was read, and cleaned, by programs noted here.
        assert.ok(b.calls.includes(`cat\x1f${s.dir}/token\n`), b.calls);
        assert.ok(b.calls.includes("tr\x1f-cd\x1fA-Za-z0-9._:-\n"), b.calls);
        const page = b.argv.at(-1) ?? "";
        assert.equal(fileURLToPath(page), startPage(s));
        assert.equal(start(page).target, ENROLL, "the page holds the address with the token");
        assert.equal(fs.statSync(startPage(s)).mode & 0o777, 0o600);
        assert.equal(b.log, "");
      });
    }

    it("makes the start page anew, so one left readable by others is not reused", () => {
      const s = stateDir();
      fs.writeFileSync(startPage(s), "old", { mode: 0o644 });
      const b = boot(s, [[A_CLAIMED]]);
      assert.equal(fs.statSync(startPage(s)).mode & 0o777, 0o600);
      assert.equal(target(b), ENROLL);
    });

    // An install with nobody logged in leaves the state folder root's, 0755.
    it("opens the browser on a 0600 page in the account's own folder when it cannot write the state folder", { skip: asRoot }, () => {
      const s = stateDir();
      const b = unwritable(s);
      assert.equal(b.log, "");
      assert.equal(fileURLToPath(safari(b)), startPage(s));
      assert.equal(target(b), `http://192.0.2.10:8788/enroll?device=dev-1&token=${TOKEN}`);
      assert.equal(fs.statSync(startPage(s)).mode & 0o777, 0o600);
      assert.ok(!fs.existsSync(path.join(s.dir, "stage-utility-start.html")));
    });

    const noFolder: [string, (s: State) => string, (s: State) => string][] = [
      ["getconf fails", () => "exit 1", () => ""],
      ["getconf names a folder that is not there", (s) => `printf '%s/\\n' '${s.user}/gone'`, (s) => `${s.user}/gone`],
      ["getconf names a folder that is a link", (s) => {
        fs.symlinkSync(s.user, `${s.user}-link`);
        return `printf '%s\\n' '${s.user}-link'`;
      }, (s) => `${s.user}-link`],
      // /usr: there on every Mac (and Linux), a real folder, root's, and a test
      // cannot chown one of its own to another account. Run as root it would be ours.
      ["getconf names a folder that is another account's", () => "printf '%s\\n' /usr/", () => "/usr"],
    ];
    for (const [label, getconf, got] of noFolder) {
      it(`writes the page in the state folder, and says why, when ${label}`, { skip: label.includes("another account") && asRoot }, () => {
        const s = stateDir();
        const b = boot(s, [[A_CLAIMED]], { getconf: getconf(s) });
        assert.equal(b.log, NO_USER_DIR(got(s), s.dir));
        assert.deepEqual(b.syslog, [`-t stage-utility-kiosk ${NO_USER_DIR(got(s), s.dir)}`]);
        const file = path.join(s.dir, "stage-utility-start.html");
        assert.equal(fileURLToPath(safari(b)), file);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.equal(target(b), ENROLL);
      });
    }

    it("says so, and opens nothing, when it has no folder of its own and cannot write the state folder", { skip: asRoot }, () => {
      const s = stateDir();
      const b = unwritable(s, { getconf: "exit 1" });
      assert.equal(b.status, 1);
      assert.deepEqual(b.argv, [], "a browser was opened");
      assert.equal(b.log, `${NO_USER_DIR("", s.dir)}\n${START_MISSING(s.dir)}`);
      assert.deepEqual(b.syslog, [NO_USER_DIR("", s.dir), START_MISSING(s.dir)].map((l) => `-t stage-utility-kiosk ${l}`));
      assert.ok(!b.calls.includes(TOKEN), b.calls);
    });

    it("says so when it cannot read its token, and opens the page without one", () => {
      const s = stateDir();
      fs.rmSync(path.join(s.dir, "token"));
      const b = boot(s, [[A_CLAIMED]]);
      const said = `[kiosk] ${s.dir}/token is missing, empty or not readable by ${os.userInfo().username}, so this screen opens without its token and the server cannot show anything on it; run the installer again while this account is logged in`;
      assert.equal(b.log, said);
      assert.deepEqual(b.syslog, [`-t stage-utility-kiosk ${said}`]);
      assert.equal(target(b), `${A}/enroll?device=dev-1`);
    });

    it("puts only cleaned device id and token text in the start page, so a quote in either cannot end its string", () => {
      const s = stateDir();
      fs.writeFileSync(path.join(s.dir, "device-id"), 'dev"-1\n');
      fs.writeFileSync(path.join(s.dir, "token"), 'ffff"ffff');
      assert.equal(target(boot(s, [[A_CLAIMED]])), `${A}/enroll?device=dev-1&token=ffffffff`);
    });

    // install-linux.sh's test runs this page with the server down; the two are one page.
    it("is the same start page as install-linux.sh's", () => {
      const page = (script: string) => {
        const found = [...fs.readFileSync(script, "utf8").matchAll(/<<PAGE[^\n]*\n([\s\S]*?)\nPAGE\n/g)];
        assert.equal(found.length, 1, `${path.basename(script)} writes ${found.length} start pages`);
        return found[0][1];
      };
      assert.equal(page(MAC), page(LINUX));
    });

    // The run above sees programs started by name. This sees the rest, from the
    // launcher as the installer writes it: every line outside the start page that
    // expands TOKEN or TARGET is one of these, nothing exports them, and nothing
    // traces the shell (set -x prints every expansion). Comments are left out,
    // whole lines only: a comment after code on its line still counts, and fails.
    // What still beats it: a name reached indirectly, ${!v}, or assembled inside
    // eval. The launcher needs neither, so the next test refuses both outright.
    it("expands the token and the address holding it only where it is checked and in the start page", () => {
      const text = render(MAC, MAC_LAUNCHER, { STATE_DIR: "/x", PORT: "8789", BAD_PORTS: badPorts(MAC), APPS_DIR: "/Applications" });
      const page = /<<PAGE[^\n]*\n[\s\S]*?\nPAGE\n/.exec(text);
      assert.ok(page, "the launcher writes no start page");
      const code = text.replace(page[0], "\n").split("\n").filter((l) => !/^\s*#/.test(l));
      const uses = code.filter((l) => /\$\{?(TOKEN|TARGET)\b/.test(l)).map((l) => l.trim()).sort();
      assert.deepEqual(uses, [
        '[ -n "$TOKEN" ] && TARGET="$TARGET&token=$TOKEN"',
        '[ -n "$TOKEN" ] || say "[kiosk] $TOKEN_FILE is missing, empty or not readable by $(id -un), so this screen opens without its token and the server cannot show anything on it; run the installer again while this account is logged in"',
      ]);
      assert.deepEqual(code.filter((l) => /\b(export|declare\s+-\w*x|typeset\s+-\w*x)\b/.test(l)), [], "a variable is exported");
      assert.deepEqual(code.filter((l) => /\bset\s+(-\w*[xa]|-o\s+(xtrace|allexport))\b/.test(l)), [], "the shell traces or exports everything");
      assert.ok(!/^#!.*\s-\w*x/.test(text), "the shebang traces the shell");
    });

    it("has no eval and no indirect expansion anywhere in the launcher", () => {
      const text = render(MAC, MAC_LAUNCHER, { STATE_DIR: "/x", PORT: "8789", BAD_PORTS: badPorts(MAC), APPS_DIR: "/Applications" });
      const lines = text.split("\n").filter((l) => !/^\s*#/.test(l));
      assert.deepEqual(lines.filter((l) => /\beval\b/.test(l)), [], "eval");
      assert.deepEqual(lines.filter((l) => l.includes("${!")), [], "indirect expansion");
    });

    // The start page is written by an unquoted here-document, so the shell runs
    // anything in it that is a substitution. Both launchers' pages may only expand
    // these variables, and run nothing: the parity test above cannot see a change
    // made to both.
    for (const [name, script, open] of [["install-macos.sh", MAC, MAC_LAUNCHER], ["install-linux.sh", LINUX, LINUX_LAUNCHER]] as const) {
      it(`${name}'s start page expands only its variables and runs nothing`, () => {
        const text = render(script, open, { STATE_DIR: "/x", PORT: "8789", BAD_PORTS: badPorts(script), APPS_DIR: "/Applications" });
        const body = /<<PAGE[^\n]*\n([\s\S]*?)\nPAGE\n/.exec(text)?.[1];
        assert.ok(body, "no start page");
        assert.deepEqual(body.split("\n").filter((l) => /\$\(|`|<\(|>\(/.test(l)), [], "a substitution in the start page");
        const names = [...new Set([...body.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))].sort();
        assert.deepEqual(names, [
          "TARGET",
          "URL",
        ]);
        assert.ok(!/\$[^A-Za-z_{]/.test(body), `a $ that is not a plain parameter expansion: ${body}`);
      });
    }
  });

  // The probe is JSON built in the shell. What it carries from this machine, its
  // hostname and MAC addresses, is cleaned to clean()'s characters first, so a name
  // with a quote, a backslash or a newline in it cannot break the JSON or add a field.
  describe("the probe", () => {
    const cleaned = (s: string) => s.replace(/[^A-Za-z0-9._:-]/g, "");
    const probe = (b: Boot) => JSON.parse(b.probes[0]) as { hostname: string; macs: string[]; os: string; id: string };

    for (const [label, name] of [
      ["a quote, a backslash and a newline", 'a"b\\c\nd'],
      ["300 characters", "h".repeat(300)],
      ["a field of its own", 'mac-1","os":"evil'],
      ["only characters it cannot carry", '"\\\t'],
    ]) {
      it(`carries a hostname with ${label} as JSON, cleaned`, () => {
        const b = boot(stateDir(), [[A_CLAIMED]], { hostname: name });
        assert.doesNotThrow(() => JSON.parse(b.probes[0]), b.probes[0]);
        assert.equal(probe(b).hostname, cleaned(name));
        assert.equal(probe(b).os, "macOS");
      });
    }

    it("carries MAC addresses as JSON, cleaned, and leaves out one with nothing left", () => {
      const ifconfig = ["\tether aa:bb:cc:dd:ee:01", '\tether aa:bb"],"x":["', "\tether \"\"", "\tinet 10.0.0.2"]
        .map((l) => `printf '%s\\n' '${l.replace(/'/g, "'\\''")}'`).join("\n");
      const b = boot(stateDir(), [[A_CLAIMED]], { ifconfig });
      assert.doesNotThrow(() => JSON.parse(b.probes[0]), b.probes[0]);
      assert.deepEqual(probe(b).macs, ["aa:bb:cc:dd:ee:01", cleaned('aa:bb"],"x":["')]);
    });
  });

  it("is clean under ShellCheck as written", { skip: !has("shellcheck") && "shellcheck is not installed" }, () => {
    const file = path.join(TMP, "launcher-check");
    fs.writeFileSync(file, render(MAC, MAC_LAUNCHER, {
      STATE_DIR: "/Library/Application Support/StageUtility", PORT: "8789", BAD_PORTS: badPorts(MAC), APPS_DIR: "/Applications",
    }));
    const r = spawnSync("shellcheck", ["-s", "bash", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
  });
});

// The two launchers are two copies of one rule, as a shell script served on its
// own cannot import another. They are run over the same addresses and ids here,
// so a change to one that is not made to the other fails.
describe("the macOS and Linux launchers hold a discovery reply to the same rules", () => {
  it("block the same ports", () => {
    assert.equal(badPorts(MAC), badPorts(LINUX));
  });

  /** One launcher's verdict on each sample: what server_url prints (or "-"), and server_id's exit. */
  function verdicts(script: string, open: RegExp, samples: string[]): string[] {
    const text = render(script, open, { STATE_DIR: "/x", PORT: "8789", BAD_PORTS: badPorts(script), APPS_DIR: "/Applications" });
    const fns = /\nserver_url\(\) \{\n[\s\S]*?\nserver_id\(\) \{\n[\s\S]*?\n\}\n/.exec(text)?.[0];
    assert.ok(fns, `${path.basename(script)}'s launcher has no server_url and server_id`);
    const code = `BAD_PORTS="${badPorts(script)}"\n${fns}\nfor s in "$@"; do u="$(server_url "$s")"; server_id "$s"; printf '%s %s\\n' "\${u:--}" "$?"; done`;
    const r = spawnSync(BASH, ["-c", code, "bash", ...samples], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split("\n").filter(Boolean);
  }

  // The installer's STAGE_SERVER check is a third copy of the address rule (POSIX sh,
  // as it is piped to `sh`), so it is put the same addresses as the launcher's
  // server file and must agree about each.
  it("hold a server file and the installer's STAGE_SERVER to the same addresses", () => {
    const samples = [
      "192.0.2.10:8788", "http://192.0.2.10:8788/", "https://stage.example", "--gpu-launcher=sh", "http://h/x",
      "ftp://h", "http://h:1:2", "http://", "http://:80", "http://h:", "http://h:123456", "http://h:8a", "http://h\"",
      "http://192.168.1.500", "http://192.168.1.50:99999", "http://h:0", "http://999.1.1.1", "http://192.168.1.50:65535",
      "http://010.1.1.1", "http://1.2.3", "http://a.5", "http://stage-2.example:1", "http://a b",
      "http://192.168.1.500.", "http://999.1.1.1.", "http://1.2.3.4.5.", "http://a.0x10", "http://a.0xg",
      "http://h:22", "http://h:6000", "http://h:010080", "http://h:6001", "http://h:8788",
    ];
    for (const v of samples) {
      const s = stateDir();
      fs.writeFileSync(path.join(s.dir, "server"), `${v}\n`);
      const launcherTakes = boot(s, [[A_CLAIMED]]).probes.length === 0;
      const root = spaced();
      const r = spawnSync("sh", [MAC, "--dry-run"], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "", STAGE_INSTALL_TEST_ROOT: root, STAGE_INSTALL_TEST_UNAME_S: "Darwin", STAGE_INSTALL_TEST_OS_VERSION: "14.5",
          STAGE_INSTALL_TEST_UNAME_M: "arm64", STAGE_INSTALL_TEST_HW_ARM64: "", STAGE_INSTALL_TEST_CONSOLE_USER: os.userInfo().username, STAGE_SERVER: v,
        },
      });
      assert.equal(r.status === 0, launcherTakes, `${v}: installer exit ${r.status}, launcher ${launcherTakes ? "takes" : "refuses"} it`);
    }
  });

  // clean() is what keeps a hostname, a MAC, a device id and a token from ending a
  // string in a probe or a start page. One text in both, run over the same bytes.
  it("clean text with the same function, byte by byte, whatever the locale", () => {
    const fn = (text: string) => {
      const found = [...text.matchAll(/^clean\(\) \{.*\}$/gm)];
      assert.equal(found.length, 1, `clean() is defined ${found.length} times`);
      return found[0][0];
    };
    const vars = { STATE_DIR: "/x", PORT: "8789", BAD_PORTS: badPorts(MAC), APPS_DIR: "/Applications" };
    const mac = fn(render(MAC, MAC_LAUNCHER, vars));
    assert.equal(mac, fn(render(LINUX, LINUX_LAUNCHER, vars)));
    const samples = [
      'a"b\\c\nd', "h".repeat(300), "mac-1.example", "aa:bb:cc:dd:ee:01", "x\x01\x7fy", "é-ü x", "</script>",
    ].map((t) => Buffer.from(t));
    // A byte that is not UTF-8 in the middle: the Mac's tr, in a UTF-8 locale, stops there.
    samples.push(Buffer.from([0x61, 0xff, 0x62, 0x22, 0x63]));
    const files = samples.map((b, i) => {
      const f = path.join(TMP, `clean-${i}`);
      fs.writeFileSync(f, b);
      return f;
    });
    const expected = samples.map((b) => Buffer.from([...b].filter((c) => /[A-Za-z0-9._:-]/.test(String.fromCharCode(c)) && c < 0x80)).toString("latin1"));
    for (const locale of ["C", "en_US.UTF-8", "C.UTF-8"]) {
      const r = spawnSync(BASH, ["-c", `${mac}\nfor f; do clean "$(cat "$f")"; printf '\\n'; done`, "bash", ...files], {
        encoding: "latin1", env: { PATH: process.env.PATH ?? "", LC_ALL: locale },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.stdout.split("\n").slice(0, -1), expected, `LC_ALL=${locale}`);
    }
  });

  it("take and refuse the same urls and server ids", () => {
    const samples = [
      A, `${A}/`, "192.0.2.10:8788", "https://stage.example", "http://h/x", "http://h?a=b", `${A}"`,
      "file:///etc/passwd", "javascript:alert(1)", "--gpu-launcher=sh", "http://192.168.1.500", "http://192.168.1.50:99999",
      "http://h:0", "http://999.1.1.1", "http://192.168.1.50:65535", "http://010.1.1.1", "http://1.2.3", "http://a.5",
      "http://192.168.1.500.", "http://1.2.3.4.5.", "http://a.0x10", "http://a.0xg", "http://h:22", "http://h:6000",
      "http://h:010080", "http://h:6001", "http://h:8788",
      "srv-a", "6f1c3a52-0d1e-4f6b-9a77-1d2c3b4a5e6f", 'x\\"', "s".repeat(128), "s".repeat(129), "", "a b", "a/b",
    ];
    const mac = verdicts(MAC, MAC_LAUNCHER, samples);
    assert.equal(mac.length, samples.length);
    assert.deepEqual(mac, verdicts(LINUX, LINUX_LAUNCHER, samples));
  });
  // The discovery core is one text in both launchers, so a fix lands in both or fails here. A
  // function is its definition as the rendered launcher holds it, from the line that opens it at
  // column 0 to its closing brace at column 0 (or to the end of that line, for a one-liner); a
  // comment naming it is not one. The functions the two share are the core, minus the ones that
  // are each platform's own (how it hears a server, finds its MACs and reaches the system log), so
  // a function added to both has to be put on one list or the other.
  describe("the discovery core", () => {
    const CORE = [
      "bound",
      "clean",
      "field",
      "find_server",
      "pick",
      "remember",
      "server_id",
      "server_url",
      "valid",
    ];
    const PLATFORM = ["discover", "macs", "say"];
    const vars = { STATE_DIR: "/x", PORT: "8789", BAD_PORTS: badPorts(MAC), APPS_DIR: "/Applications" };
    const defs = (script: string, open: RegExp): Map<string, string> => {
      const lines = render(script, open, vars).split("\n");
      const out = new Map<string, string>();
      lines.forEach((line, i) => {
        const name = /^([a-z_]+)\(\) \{/.exec(line)?.[1];
        if (!name) return;
        assert.ok(!out.has(name), `${name}() is defined twice in ${path.basename(script)}`);
        const end = /\}$/.test(line) ? i : lines.indexOf("}", i);
        out.set(name, lines.slice(i, end + 1).join("\n"));
      });
      return out;
    };
    const mac = defs(MAC, MAC_LAUNCHER);
    const linux = defs(LINUX, LINUX_LAUNCHER);

    it("is exactly these functions, every other shared one being a platform's own", () => {
      const shared = [...mac.keys()].filter((n) => linux.has(n));
      assert.deepEqual(shared.filter((n) => !PLATFORM.includes(n)).sort(), CORE);
    });

    for (const name of CORE) {
      it(`has ${name}() word for word in both`, () => {
        assert.ok(mac.get(name), `install-macos.sh's launcher has no ${name}()`);
        assert.equal(linux.get(name), mac.get(name), `${name}() differs between the launchers`);
      });
    }
  });
});
