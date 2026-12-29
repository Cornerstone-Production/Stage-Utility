// Support for the tests that run release.yml's own step shells:
// release-signing-workflow.test.ts, release-workflow-helper.test.ts,
// release-tag-commit-workflow.test.ts and release-stable-tag.test.ts.
//
// - The origin the create step reads its tag from, and the signature set it publishes
//   only with. The create step checks the tag on GitHub (`git ls-remote origin`), not
//   the checkout's own, so the origin is a separate bare repository: a test can move
//   the tag there and leave the tree's where it was.
// - StepJail: a step's shell run with a PATH of recording stand-ins, so a test asserts
//   what the step INVOKED, in what order and with what arguments, rather than what its
//   text says. A comment, a dead branch or a reordered line in the step changes what runs,
//   which text matching cannot see. It RECORDS; it is not a sandbox. What it does:
//   records every command a step calls by name; a command called by name that the test
//   did not provide is not found (exit 127); git refuses every transport but local files
//   (GIT_ALLOW_PROTOCOL=file); git reads no global or system config. What it cannot do:
//   stop a step that resets PATH, uses `command -p`, `env -i` or `env PATH=`, names a tool
//   by its absolute path, sets GIT_ALLOW_PROTOCOL itself, or opens /dev/tcp. Nothing here
//   can see which processes a step started outside the stand-ins, so those escapes are
//   refused by reading the step before it runs: escapesIn(), which every run() calls.
//   What NEITHER sees: a path built in a variable (`p=/usr/bin; $p/curl`), a relative
//   path after a `cd` (`cd /usr/bin && ./curl`), a sourced file that names absolute
//   paths, `awk`'s system(), and a child process started from a real `node -e`.
// - evaluate(): the subset of the Actions expression language the release jobs' `if`s
//   use, so a test asserts what an `if` decides rather than what it contains.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../main/services/fixtures/scratch-dir.ts";
import type { TestSigningKey } from "../main/services/fixtures/test-signing-key.ts";
import { writeShim } from "../main/services/fixtures/write-shim.ts";
import { lineFor } from "./web-build-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The absolute path of `name` in `dirs`, then on this process's PATH, or undefined. The
 * plumbing is looked for in the system's own directories first: a wrapper earlier on the
 * PATH (a sandbox's guard around rm, say) would look its tool up again on the jail's PATH,
 * find the jail's wrapper, and never get out.
 */
function which(name: string, dirs: string[] = []): string | undefined {
  for (const dir of [...dirs, ...(process.env.PATH ?? "").split(path.delimiter)]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return undefined;
}

const BASH = which("bash") ?? "/bin/bash";

/**
 * The plumbing a step's shell may call for real. Nothing that installs, builds, signs or
 * reaches the network is here (bash is, for a script whose shebang is `/usr/bin/env bash`;
 * it finds nothing more on PATH): gh, npm, npx, node, curl, openssl and git only enter a
 * jail by name. Plumbing is linked, not wrapped, unless a test asks for it in the record:
 * a recording wrapper is a bash start per call, and a step makes dozens.
 */
const PLUMBING = [
  "awk",
  "basename",
  "bash",
  "cat",
  "chmod",
  "cp",
  "cut",
  "dirname",
  "env",
  "grep",
  "head",
  "ls",
  "mkdir",
  "mktemp",
  "mv",
  "paste",
  "rm",
  "sed",
  "sort",
  "tail",
  "touch",
  "tr",
  "wc",
];

/** One recorded call: the command as the step named it, then its arguments. */
export type Call = string[];

/**
 * A PATH of recording stand-ins for running a workflow step's shell. Every command a
 * step can reach through PATH is a wrapper in `bin` that appends the call to one log,
 * then either runs the given stub body or execs the real tool. Anything else is not
 * found. Calls are logged in order across every `run` on the same jail.
 */
export class StepJail {
  readonly dir: string;
  readonly bin: string;
  private readonly log: string;

  /**
   * @param real tools the step may run for real, recorded, beyond the plumbing
   * @param linked tools the step may run for real, not recorded (a recording wrapper is a
   *   bash start per call): for a test that does not read their calls
   * @param stubs tools stood in for: name -> shell body, run with the call's arguments
   * @param recordPlumbing record the plumbing's calls too
   */
  constructor({ real = [], linked = [], stubs = {}, recordPlumbing = false }: { real?: string[]; linked?: string[]; stubs?: Record<string, string>; recordPlumbing?: boolean } = {}) {
    this.dir = scratchDir();
    this.bin = path.join(this.dir, "bin");
    this.log = path.join(this.dir, "calls");
    fs.mkdirSync(this.bin);
    fs.mkdirSync(path.join(this.dir, "home"));
    fs.mkdirSync(path.join(this.dir, "runner-temp"));
    fs.writeFileSync(this.log, "");
    // The status loops wait between attempts; a test does not.
    const all: Record<string, string> = { sleep: "exit 0", ...stubs };
    for (const name of [...PLUMBING, ...real, ...linked]) {
      if (name in all || fs.existsSync(path.join(this.bin, name))) continue;
      const plumbing = PLUMBING.includes(name) && !real.includes(name) && !linked.includes(name);
      const tool = which(name, plumbing ? ["/usr/bin", "/bin"] : []);
      assert.ok(tool, `${name} is not installed, so a step cannot be run with it`);
      if ((plumbing && !recordPlumbing) || linked.includes(name)) fs.symlinkSync(tool, path.join(this.bin, name));
      else this.write(path.join(this.bin, name), name, `exec ${JSON.stringify(tool)} "$@"`);
    }
    for (const [name, body] of Object.entries(all)) this.write(path.join(this.bin, name), name, body);
  }

  /** A recording stand-in at `cwd`/`rel`, for a script a step calls by its path rather than through PATH. */
  file(cwd: string, rel: string, body = "exit 0"): void {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    this.write(path.join(cwd, rel), rel, body);
  }

  private write(file: string, name: string, body: string): void {
    // \037 between fields, one call per line, written in one append: the commands of a
    // pipeline run at once, and a line written in pieces would interleave with theirs. No
    // argument these tests pass holds a newline.
    const record = `call=${JSON.stringify(name)}; for a in "$@"; do call+=$'\\037'"$a"; done; printf '%s\\n' "$call" >> ${JSON.stringify(this.log)}`;
    writeShim(path.dirname(file), path.basename(file), `#!${BASH}\n${record}\n${body}\n`);
  }

  /** Where a step's RUNNER_TEMP is, by default. */
  get runnerTemp(): string {
    return path.join(this.dir, "runner-temp");
  }

  /**
   * `script` as a runner runs a step's `run` with no `shell:` (`bash -e`), in `cwd`, with
   * only `env` and the jail's PATH. GITHUB_OUTPUT and GITHUB_STEP_SUMMARY are fresh files
   * unless `env` names its own. Git uses local-file transports only and no global or system
   * config. First the script is read for the escapes the jail cannot stop (escapesIn): any
   * found, and not on ESCAPES_ALLOWED for `name`, fails the test before anything runs.
   * `noBuild` also refuses npm, npx, yarn and pnpm, for a step that must build nothing.
   */
  run(
    script: string,
    { cwd, env = {}, name = "(a test's own script)", noBuild = false }: { cwd: string; env?: Record<string, string>; name?: string; noBuild?: boolean },
  ): { status: number | null; out: string; outputs: string[]; summary: string } {
    assertNoEscapes(script, { name, noBuild });
    const output = env["GITHUB_OUTPUT"] ?? path.join(this.dir, "output");
    const summary = env["GITHUB_STEP_SUMMARY"] ?? path.join(this.dir, "summary");
    fs.writeFileSync(output, "");
    fs.writeFileSync(summary, "");
    const r = spawnSync(BASH, ["--noprofile", "--norc", "-e", "-c", script], {
      cwd,
      encoding: "utf8",
      env: {
        HOME: path.join(this.dir, "home"),
        RUNNER_TEMP: this.runnerTemp,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...GIT_ISOLATION,
        GIT_ALLOW_PROTOCOL: "file",
        ...env,
        PATH: this.bin,
      },
    });
    return { status: r.status, out: r.stdout + r.stderr, outputs: fs.readFileSync(output, "utf8").split("\n").filter(Boolean), summary: fs.readFileSync(summary, "utf8") };
  }

  /** Every call so far, in order. */
  calls(): Call[] {
    return fs.readFileSync(this.log, "utf8").split("\n").filter(Boolean).map((l) => l.split("\x1f"));
  }

  /** Remove the jail now, rather than when the process exits. */
  dispose(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/**
 * A shell script's simple commands, each as its words, read the way the shell splits them:
 * quotes joined into their word and dropped, comments out, and a new command at a newline,
 * `;`, `&`, `|`, `(`, `)`, a backtick or `$(` (inside double quotes too). Approximate (no
 * here-documents, no parameter expansion), and enough to find a command word, which
 * prose in a comment or a string cannot fake.
 */
export function shellCommands(run: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  const endWord = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < run.length; i++) {
    const c = run[i]!;
    const subst = c === "$" && run[i + 1] === "(";
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
    } else if (quote === '"' && c !== '"' && !subst && c !== ")" && c !== "`") {
      word += c;
    } else if (c === "'" || c === '"') {
      quote = quote === c ? "" : c;
      started = true;
    } else if (c === "#" && !started && quote === "") {
      while (i < run.length && run[i] !== "\n") i++;
      endCommand();
    } else if (c === "\\" && run[i + 1] === "\n") {
      i++;
      endWord();
    } else if (/[\n;&|()`]/.test(c) || subst) {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word += c;
      started = true;
    }
  }
  endCommand();
  return commands;
}

/** Words that open a compound command or negate one; the command word follows them. */
const RESERVED = new Set(["!", "{", "}", "if", "then", "elif", "else", "fi", "do", "done", "while", "until", "for", "in", "case", "esac", "time"]);
/** Commands that run the command in their arguments. */
const RUNS_NEXT = new Set(["builtin", "command", "env", "exec", "nice", "nohup", "sudo", "timeout", "xargs"]);
/** Declarations whose arguments are assignments. */
const DECLARES = new Set(["declare", "export", "local", "readonly", "typeset", "unset"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Variables a step may not set: they are what keep the jail's PATH and git's transports. */
const GUARDED = /^(PATH|GIT_ALLOW_PROTOCOL)(\+?=|$)/;
const BUILDERS = new Set(["npm", "npx", "pnpm", "yarn"]);

/**
 * What a step does that the jail cannot stop, one entry per offence, with the source line it
 * is on: setting PATH or GIT_ALLOW_PROTOCOL (an assignment, `export`, `env X=`, `unset`),
 * `command -p`, `env -i`, a command named by its absolute path (`exec` and `env` included),
 * a /dev/tcp or /dev/udp redirect, and with `noBuild`, npm, npx, yarn or pnpm. A word in a
 * comment, or inside a string handed to another command, is not a command word.
 */
export function escapesIn(run: string, { noBuild = false }: { noBuild?: boolean } = {}): { why: string; line: string }[] {
  const lineOf = (needle: string) => run.split("\n").find((l) => l.includes(needle))?.trim() ?? needle;
  const found: { why: string; line: string }[] = [];
  const add = (why: string, needle: string) => found.push({ why, line: lineOf(needle) });
  for (const words of shellCommands(run)) {
    // Bash opens a socket for a redirect to /dev/tcp/host/port; as an argument it is only a word.
    words.forEach((w, k) => {
      const redirect = /^\d*(<>|>>|<|>)&?\/dev\/(tcp|udp)\//.test(w) || (/^\d*(<>|>>|<|>)$/.test(words[k - 1] ?? "") && /^\/dev\/(tcp|udp)\//.test(w));
      if (redirect) add("a /dev/tcp or /dev/udp redirect", "/dev/");
    });
    let i = 0;
    for (;;) {
      while (i < words.length && (RESERVED.has(words[i]!) || ASSIGNMENT.test(words[i]!))) {
        if (GUARDED.test(words[i]!)) add(`sets ${words[i]!.split(/\+?=/)[0]}`, words[i]!);
        i++;
      }
      const cmd = words[i];
      if (cmd === undefined) break;
      if (cmd.startsWith("/")) add("a command named by its absolute path", cmd);
      if (noBuild && BUILDERS.has(cmd)) add(`runs ${cmd} in a step that builds nothing`, cmd);
      if (DECLARES.has(cmd)) for (const a of words.slice(i + 1)) if (GUARDED.test(a)) add(`${cmd} ${a.split(/\+?=/)[0]}`, a);
      if ((cmd === "bash" || cmd === "sh") && words[i + 1] === "-c" && words[i + 2] !== undefined) {
        found.push(...escapesIn(words[i + 2]!, { noBuild }));
      }
      if (!RUNS_NEXT.has(cmd)) break;
      i++;
      // The options and assignments of a command that runs another, then that one.
      while (i < words.length && (words[i]!.startsWith("-") || ASSIGNMENT.test(words[i]!))) {
        const w = words[i]!;
        if (cmd === "command" && /^-[a-zA-Z]*p/.test(w)) add("command -p", "command");
        if (cmd === "env" && (w === "-i" || w === "-" || w === "--ignore-environment" || w === "-u" || w === "-S")) add(`env ${w}`, "env");
        if (GUARDED.test(w)) add(`${cmd} sets ${w.split(/\+?=/)[0]}`, w);
        i++;
      }
      // timeout's duration
      if (cmd === "timeout" && i < words.length && /^\d/.test(words[i]!)) i++;
    }
  }
  return found;
}

/**
 * Escapes a real step makes today, each allowed by name, one per line, sorted:
 * `<step name> | <the line, trimmed>`, with the reason beside it. Nothing else is.
 */
export const ESCAPES_ALLOWED: ReadonlyMap<string, string> = new Map([
  // macOS's PlistBuddy is not on any PATH, only at this path; the test that runs this step stands it in by rewriting the path.
  ["Build and package the architecture | got=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \"$app/Contents/Info.plist\")", "PlistBuddy is only at /usr/libexec"],
]);

/** Fails the test on any escape in `script` (escapesIn) that ESCAPES_ALLOWED does not name for `name`. */
export function assertNoEscapes(script: string, { name, noBuild = false }: { name: string; noBuild?: boolean }): void {
  const refused = escapesIn(script, { noBuild }).filter((e) => !ESCAPES_ALLOWED.has(`${name} | ${e.line}`));
  assert.deepEqual(refused, [], `${name}: does what a jailed step may not (the jail records calls by name and cannot stop these)`);
}

/** One step's shell in a jail of its own (StepJail.run), which is gone afterwards; with every call it made. */
export function runJailed(
  script: string,
  { real, linked, stubs, recordPlumbing, ...opts }: { cwd: string; env?: Record<string, string>; name?: string; noBuild?: boolean; real?: string[]; linked?: string[]; stubs?: Record<string, string>; recordPlumbing?: boolean },
): ReturnType<StepJail["run"]> & { calls: Call[] } {
  const jail = new StepJail({ real, linked, stubs, recordPlumbing });
  try {
    return { ...jail.run(script, opts), calls: jail.calls() };
  } finally {
    jail.dispose();
  }
}

/** `GIT_CONFIG_*` entries that send `url` to the local repository `to` instead, for a step that names a GitHub URL. */
export function gitRewrite(pairs: [to: string, url: string][]): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([to, url], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = `url.${to}.insteadOf`;
    env[`GIT_CONFIG_VALUE_${i}`] = url;
  });
  return env;
}

/**
 * A step's `env` as a runner hands it over: each `${{ expr }}` from `values`. An
 * expression `values` does not name throws, so a new input is noticed, not left empty.
 */
export function stepEnv(env: Record<string, string> | undefined, values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env ?? {}).map(([k, v]) => [
      k,
      String(v).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expr: string) => {
        if (!(expr in values)) throw new Error(`no value for \${{ ${expr} }} (${k})`);
        return values[expr]!;
      }),
    ]),
  );
}

export type IfContext = { published: string; present: string; helperResult?: string };

/** Evaluate the subset of the expression language these `if`s use: always(),
 *  needs.<job>.outputs.<name> == '<literal>', needs.helper.result == or != '<literal>',
 *  &&, and ||. Anything else throws, so a new shape is noticed rather than read as true. */
export function evaluate(expr: string, ctx: IfContext): boolean {
  const body = expr.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
  const clauseHolds = (clause: string): boolean => {
    if (clause === "always()") return true;
    const result = /^needs\.helper\.result (==|!=) '([^']*)'$/.exec(clause);
    if (result) {
      if (ctx.helperResult === undefined) throw new Error("this evaluation has no helper result");
      return (ctx.helperResult === result[2]) === (result[1] === "==");
    }
    const m = /^needs\.([\w-]+)\.outputs\.(\w+) == '([^']*)'$/.exec(clause);
    if (!m) throw new Error(`cannot evaluate: ${clause}`);
    const [, job, name, literal] = m;
    const value = job === "release" && name === "published" ? ctx.published : job === "helper-gate" && name === "present" ? ctx.present : undefined;
    if (value === undefined) throw new Error(`unknown output needs.${job}.outputs.${name}`);
    return value === literal;
  };
  // || binds looser than && in Actions' expression language too, so split on it first.
  return body.split("||").some((alt) => alt.split("&&").every((raw) => clauseHolds(raw.trim())));
}

/**
 * Git with no global or system config: a developer's hooks, signing, templates or default
 * branch must not reach a test's repositories. For every git a test starts, directly or in
 * a step.
 */
export const GIT_ISOLATION = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as const;

/** This process's environment with GIT_ISOLATION, for a git a test runs outside a jail. */
export const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...GIT_ISOLATION });

/** `git` in `cwd` with no global config, a throwaway identity, `main` as the first branch and no signing; fails the test on a non-zero exit. */
export function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", env: gitEnv() });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Give `tree` an origin with `tag` where `tree` has it, as the release job's push
 * leaves it, and return the tagged commit. A tree that is not a repository yet is
 * committed and tagged first. The origin is `<tree>/.origin.git`.
 */
export function pushedTag(tree: string, tag = "v1.2.3"): { commit: string; origin: string } {
  if (!fs.existsSync(path.join(tree, ".git"))) {
    git(tree, ["init", "-q"]);
    git(tree, ["add", "."]);
    git(tree, ["commit", "-q", "--allow-empty", "-m", "v"]);
    git(tree, ["tag", tag]);
  }
  const origin = path.join(tree, ".origin.git");
  git(tree, ["clone", "-q", "--bare", ".", origin]);
  git(tree, ["remote", "add", "origin", origin]);
  return { commit: git(tree, ["rev-parse", `${tag}^{commit}`]), origin };
}

/** Move `tag` in `origin` only, to a new commit on top of it; returns that commit. */
export function moveTag(origin: string, tag = "v1.2.3"): string {
  const moved = git(origin, ["commit-tree", `${tag}^{tree}`, "-p", `${tag}^{commit}`, "-m", "moved"]);
  git(origin, ["tag", "-f", tag, moved]);
  return moved;
}

/**
 * Before `pushedTag`: what the create step checks a signature set with, in `tree`: the
 * launcher (tagged with the tree), the public half of `key` where the checkout has the
 * release signing key, and scripts/release-manifest.sh.
 */
export function signableTree(tree: string, key: TestSigningKey): void {
  const kiosk = path.join(tree, "scripts", "kiosk");
  fs.mkdirSync(kiosk, { recursive: true });
  if (!fs.existsSync(path.join(kiosk, "kiosk-windows.ps1"))) fs.writeFileSync(path.join(kiosk, "kiosk-windows.ps1"), "Write-Output 'launcher'\n");
  fs.writeFileSync(path.join(kiosk, "release-signing.pub.pem"), key.publicPem);
  const manifest = path.join(tree, "scripts", "release-manifest.sh");
  fs.copyFileSync(path.join(HERE, "release-manifest.sh"), manifest);
  fs.chmodSync(manifest, 0o755);
}

/**
 * After `pushedTag`: the sign job's whole set in `tree`/sig-dist, by `key`, for `tag` at
 * `commit`: the tagged launcher, the manifest and every helper zip in helper-dist.
 */
export function signedSet(tree: string, key: TestSigningKey, commit: string, tag = "v1.2.3"): void {
  const sigs = path.join(tree, "sig-dist");
  fs.mkdirSync(sigs, { recursive: true });
  const launcher = spawnSync("git", ["show", `${tag}:scripts/kiosk/kiosk-windows.ps1`], { cwd: tree, env: gitEnv() });
  assert.equal(launcher.status, 0, String(launcher.stderr));
  fs.writeFileSync(path.join(sigs, "kiosk-windows.ps1.sig"), key.sign(launcher.stdout));
  fs.writeFileSync(path.join(sigs, "release-commit.txt.sig"), key.sign(`${tag} ${commit}\n`));
  const helper = path.join(tree, "helper-dist");
  for (const zip of fs.existsSync(helper) ? fs.readdirSync(helper).filter((n) => /^StageUtilityOutput-.*\.zip$/.test(n)) : []) {
    fs.writeFileSync(path.join(sigs, `${zip}.sig`), key.sign(fs.readFileSync(path.join(helper, zip))));
  }
  const pages = path.join(tree, "web-dist", "web-build.tar.gz");
  if (fs.existsSync(pages)) fs.writeFileSync(path.join(sigs, "web-build.txt.sig"), key.sign(lineFor(tag, commit, fs.readFileSync(pages))));
}
