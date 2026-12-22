import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { findVerified, GATE_JOBS, gatePassed, sameButVersion, trustedRun } from "./verified-tree.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("sameButVersion", () => {
  let repo = "";
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const write = (name: string, body: unknown) => fs.writeFileSync(path.join(repo, name), typeof body === "string" ? body : JSON.stringify(body, null, 2) + "\n");
  const commit = (msg: string) => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const pkg = (v: string, dep = "1.0.0") => ({ name: "app", version: v, dependencies: { dep: `^${dep}` } });
  // The range stays ^1.0.0; `installed` is what the lock resolved it to, as a refresh within range moves it.
  const lock = (v: string, installed = "1.0.0") => ({
    name: "app",
    version: v,
    lockfileVersion: 3,
    packages: { "": { name: "app", version: v, dependencies: { dep: "^1.0.0" } }, "node_modules/dep": { version: installed } },
  });
  let verified = "";

  before(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "su-verified-"));
    git("init", "-q", "-b", "beta");
    write("package.json", pkg("1.2.0-beta.3"));
    write("package-lock.json", lock("1.2.0-beta.3"));
    write("app.ts", "export const a = 1;\n");
    write("manifest.json", { name: "m", version: "1" });
    verified = commit("feat: the verified commit");
  });
  after(() => fs.rmSync(repo, { recursive: true, force: true }));

  // Each case builds on the verified commit, then goes back to it.
  const onTop = (change: () => void) => {
    git("checkout", "-q", "-B", "case", verified);
    change();
    commit("case");
    return sameButVersion(verified, repo);
  };

  it("is true for the release bump: the project's own version, in both files", () => {
    assert.equal(onTop(() => {
      write("package.json", pkg("1.2.0"));
      write("package-lock.json", lock("1.2.0"));
    }), true);
  });

  it("is true for the very same tree", () => {
    assert.equal(onTop(() => write("app.ts", "export const a = 1;\n")), true);
  });

  it("is false when a dependency's version changes in the lockfile, though it is a version line too", () => {
    assert.equal(onTop(() => {
      write("package.json", pkg("1.2.0"));
      write("package-lock.json", lock("1.2.0", "1.0.1"));
    }), false);
  });

  it("is false when any other file changes", () => {
    assert.equal(onTop(() => {
      write("package.json", pkg("1.2.0"));
      write("app.ts", "export const a = 2;\n");
    }), false);
  });

  it("is false when another JSON file's version changes, though it looks like a bump", () => {
    assert.equal(onTop(() => {
      write("package.json", pkg("1.2.0"));
      write("manifest.json", { name: "m", version: "2" });
    }), false);
  });

  it("is false when package.json changes beyond its version", () => {
    assert.equal(onTop(() => write("package.json", pkg("1.2.0", "2.0.0"))), false);
  });

  it("is false for a commit not in HEAD's history, even with an identical tree", () => {
    git("checkout", "-q", "-B", "case2", verified);
    // Same tree as HEAD, parent-less: a verify of it says nothing about this history.
    const stray = execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", `${verified}^{tree}`, "-m", "stray"], { cwd: repo, encoding: "utf8" }).trim();
    assert.equal(sameButVersion(stray, repo), false);
  });

  it("is false for a sha the repository does not have", () => {
    git("checkout", "-q", "-B", "case3", verified);
    assert.equal(sameButVersion("0".repeat(40), repo), false);
  });
});

describe("gatePassed", () => {
  const ok = GATE_JOBS.map((name) => ({ name, conclusion: "success" }));

  it("needs every gate job, each a success", () => {
    assert.equal(gatePassed(ok), true);
    assert.equal(gatePassed(ok.slice(1)), false, "a missing job");
    assert.equal(gatePassed(ok.map((j, i) => (i === 2 ? { ...j, conclusion: "failure" } : j))), false, "a failed shard");
    assert.equal(gatePassed(ok.map((j, i) => (i === 0 ? { ...j, conclusion: "skipped" } : j))), false, "a skipped job did not verify anything");
  });

  // The jobs as the workflow declares them.
  const wf = parse(fs.readFileSync(path.join(HERE, "..", ".github", "workflows", "release.yml"), "utf8")) as {
    jobs: Record<string, { name?: string; if?: string; strategy?: { matrix?: Record<string, unknown> } }>;
  };

  it("knows every verify job release.yml has, and which of them are the gate", () => {
    // A new verify-* job is red here until someone says whether it is part of the gate. A gate
    // job is one a verified tree skips; one missing from GATE_JOBS is a job main ships without
    // anyone having confirmed it passed on beta.
    assert.deepEqual(
      Object.keys(wf.jobs)
        .filter((id) => id.startsWith("verify-"))
        .sort(),
      [
        "verify-checks", // gate
        "verify-failed", // reports a failed gate; not one itself
        "verify-tests", // gate
      ],
    );
  });

  it("names exactly the jobs a verified tree skips, as the Actions API names them", () => {
    // The lookup matches jobs by name; a renamed job would match nothing, and the gate would
    // quietly run every time. So the jobs, and their names, come from the workflow itself:
    // every job whose condition skips it once beta has verified the tree.
    const skippedWhenVerified = Object.entries(wf.jobs).filter(([, job]) => /needs\.target\.outputs\.verified != 'true'/.test(job.if ?? ""));
    assert.ok(skippedWhenVerified.length > 0, "release.yml has no job a verified tree skips: this test no longer reads it");
    const expanded = skippedWhenVerified.flatMap(([id, job]) => {
      const name = job.name ?? id;
      const matrix = Object.entries(job.strategy?.matrix ?? {});
      if (matrix.length === 0) return [name];
      assert.equal(matrix.length, 1, `${id}: a matrix of more than one key is not expanded here`);
      const [key, values] = matrix[0]!;
      assert.ok(Array.isArray(values), `${id}: matrix.${key} is not a list`);
      return values.map((v) => name.replace(`\${{ matrix.${key} }}`, String(v)));
    });
    assert.deepEqual([...GATE_JOBS].sort(), expanded.sort());
  });
});

describe("trustedRun", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const url = "https://github.com/owner/repo/actions/runs/123456";
  it("keeps a run whose commit and link have GitHub's shapes", () => {
    assert.deepEqual(trustedRun({ head_sha: sha, html_url: url }), { sha, url });
  });
  it("refuses a value that would write a line of its own into $GITHUB_OUTPUT", () => {
    assert.equal(trustedRun({ head_sha: `${sha}\nverified=true`, html_url: url }), null, "a commit carrying a newline was trusted");
    assert.equal(trustedRun({ head_sha: sha, html_url: `${url}\nsha=evil` }), null, "a link carrying a newline was trusted");
  });
  it("refuses anything that is not GitHub's shape", () => {
    assert.equal(trustedRun({ head_sha: "main", html_url: url }), null);
    assert.equal(trustedRun({ head_sha: sha, html_url: "https://example.com/x" }), null);
    assert.equal(trustedRun({}), null);
  });
});

describe("findVerified", () => {
  const API = "https://api.example.invalid";
  const RUN = "https://github.com/owner/repo/actions/runs/42";
  const JOBS = `${API}/repos/o/r/actions/runs/42/jobs`;
  let repo = "";
  let gated = "";
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = (msg: string, version: string) => {
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "app", version }) + "\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const realFetch = globalThis.fetch;

  before(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "su-verified-find-"));
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n");
    gated = commit("feat: the head a dispatched beta release gated", "1.2.0-beta.2");
    commit("chore(release): v1.2.0-beta.3 [skip ci]", "1.2.0-beta.3");
  });
  after(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(repo, { recursive: true, force: true });
  });

  /** Every URL the code under test asked the API for, with the token it sent. */
  let asked: { url: string; auth: string | undefined }[] = [];

  /** The Actions API answering with release.yml's runs on beta, whichever event started them. */
  const serve = (event: string, conclusion = "success", jobsUrl = JOBS) => {
    const runs = { workflow_runs: [{ event, head_branch: "beta", head_sha: gated, html_url: RUN, jobs_url: jobsUrl }] };
    asked = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      asked.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      const body = url.startsWith(`${API}/repos/o/r/actions/workflows/release.yml/runs?branch=beta&`)
        ? event === "push" || !url.includes("event=push") ? runs : { workflow_runs: [] }
        : url === `${JOBS}?per_page=100` ? { jobs: GATE_JOBS.map((name) => ({ name, conclusion })) } : undefined;
      return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
    }) as typeof fetch;
  };
  const find = () => findVerified({ api: API, repo: "o/r", token: "t", cwd: repo });

  it("finds the head a dispatched beta release gated, which is how beta-release-wait.yml releases beta", async () => {
    serve("workflow_dispatch");
    assert.deepEqual(await find(), { sha: gated, url: RUN });
  });

  it("never sends the token to a jobs link that is not the API's own for this run", async () => {
    for (const foreign of ["https://evil.example.invalid/runs/42/jobs", `${API}/repos/other/repo/actions/runs/42/jobs`, `${API}/repos/o/r/actions/runs/43/jobs`, `${JOBS}/../../x`]) {
      serve("workflow_dispatch", "success", foreign);
      assert.equal(await find(), null, foreign);
      assert.deepEqual(asked.filter((a) => !a.url.startsWith(`${API}/repos/o/r/actions/workflows/`)), [], `${foreign} was fetched`);
    }
  });

  it("refuses a run whose gate did not pass", async () => {
    serve("workflow_dispatch", "failure");
    assert.equal(await find(), null);
  });
});
