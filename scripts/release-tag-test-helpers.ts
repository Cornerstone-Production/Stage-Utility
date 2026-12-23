// Support for the tests that run release.yml's own step shells:
// release-signing-workflow.test.ts, release-workflow-helper.test.ts,
// release-tag-commit-workflow.test.ts and release-stable-tag.test.ts.
//
// - The origin the create step reads its tag from, and the signature set it publishes
//   only with. The create step checks the tag on GitHub (`git ls-remote origin`), not
//   the checkout's own, so the origin is a separate bare repository: a test can move
//   the tag there and leave the tree's where it was.
// - StepJail: a step's shell run with nothing on PATH but recording stand-ins, so a
//   test asserts what the step INVOKED, in what order and with what arguments, rather
//   than what its text says. A comment, a dead branch or a reordered line in the step
//   changes what runs, which text matching cannot see. A command the test did not
//   provide is not found (exit 127), so a step does not fall through to the real gh,
//   npm or curl by name (a command named by its absolute path still would); git is let
//   through only for local repositories.
// - evaluate(): the subset of the Actions expression language the release jobs' `if`s
//   use, so a test asserts what an `if` decides rather than what it contains.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { TestSigningKey } from "../main/services/fixtures/test-signing-key.ts";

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
const PLUMBING = ["awk", "basename", "bash", "cat", "chmod", "cp", "cut", "dirname", "env", "grep", "head", "ls", "mkdir", "mktemp", "mv", "paste", "rm", "sed", "sort", "tail", "touch", "tr", "wc"];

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
   * @param real tools the step may run for real (recorded), beyond the plumbing
   * @param stubs tools stood in for: name -> shell body, run with the call's arguments
   * @param recordPlumbing record the plumbing's calls too
   */
  constructor({ real = [], stubs = {}, recordPlumbing = false }: { real?: string[]; stubs?: Record<string, string>; recordPlumbing?: boolean } = {}) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-step-jail-"));
    this.bin = path.join(this.dir, "bin");
    this.log = path.join(this.dir, "calls");
    fs.mkdirSync(this.bin);
    fs.mkdirSync(path.join(this.dir, "home"));
    fs.mkdirSync(path.join(this.dir, "runner-temp"));
    fs.writeFileSync(this.log, "");
    // The status loops wait between attempts; a test does not.
    const all: Record<string, string> = { sleep: "exit 0", ...stubs };
    for (const name of [...PLUMBING, ...real]) {
      if (name in all) continue;
      const plumbing = PLUMBING.includes(name) && !real.includes(name);
      const tool = which(name, plumbing ? ["/usr/bin", "/bin"] : []);
      assert.ok(tool, `${name} is not installed, so a step cannot be run with it`);
      if (plumbing && !recordPlumbing) fs.symlinkSync(tool, path.join(this.bin, name));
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
    fs.writeFileSync(file, `#!${BASH}\n${record}\n${body}\n`, { mode: 0o755 });
  }

  /** Where a step's RUNNER_TEMP is, by default. */
  get runnerTemp(): string {
    return path.join(this.dir, "runner-temp");
  }

  /**
   * `script` as a runner runs a step's `run` with no `shell:` (`bash -e`), in `cwd`, with
   * only `env` and the jail's PATH. GITHUB_OUTPUT and GITHUB_STEP_SUMMARY are fresh files
   * unless `env` names its own. Git reaches local repositories only.
   */
  run(script: string, { cwd, env = {} }: { cwd: string; env?: Record<string, string> }): { status: number | null; out: string; outputs: string[]; summary: string } {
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
        GIT_CONFIG_NOSYSTEM: "1",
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

  dispose(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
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

/** `git` in `cwd` with a throwaway identity and no signing; fails the test on a non-zero exit. */
export function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8" });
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
  const launcher = spawnSync("git", ["show", `${tag}:scripts/kiosk/kiosk-windows.ps1`], { cwd: tree });
  assert.equal(launcher.status, 0, String(launcher.stderr));
  fs.writeFileSync(path.join(sigs, "kiosk-windows.ps1.sig"), key.sign(launcher.stdout));
  fs.writeFileSync(path.join(sigs, "release-commit.txt.sig"), key.sign(`${tag} ${commit}\n`));
  const helper = path.join(tree, "helper-dist");
  for (const zip of fs.existsSync(helper) ? fs.readdirSync(helper).filter((n) => /^StageUtilityOutput-.*\.zip$/.test(n)) : []) {
    fs.writeFileSync(path.join(sigs, `${zip}.sig`), key.sign(fs.readFileSync(path.join(helper, zip))));
  }
}
