// kiosk-image.yml builds the Pi image as root from pi-gen, so pi-gen is pinned to a
// commit like every action in the workflow: a change upstream reaches the image
// only through a reviewed change to the pin. The fetch step runs for real against a
// local origin whose branch has moved past the pin.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { git } from "./release-tag-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = path.join(HERE, "..", ".github", "workflows", "kiosk-image.yml");
const steps = (parse(fs.readFileSync(WORKFLOW, "utf8")) as { jobs: { build: { steps: { name?: string; run?: string; env?: Record<string, string> }[] } } }).jobs.build.steps;
const fetchStep = steps.find((s) => s.name === "Fetch pi-gen");
const PI_GEN = "https://github.com/RPi-Distro/pi-gen.git";

describe("the Pi image's pi-gen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-image-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is pinned to a full commit SHA", () => {
    assert.match(fetchStep?.env?.["PI_GEN_SHA"] ?? "", /^[0-9a-f]{40}$/);
  });

  it("is fetched at the pinned commit, not the branch's tip", () => {
    assert.ok(fetchStep?.run, "no Fetch pi-gen step");
    const upstream = path.join(dir, "upstream");
    fs.mkdirSync(path.join(upstream, "stage4"), { recursive: true });
    fs.mkdirSync(path.join(upstream, "stage5"));
    for (const d of ["stage4", "stage5"]) fs.writeFileSync(path.join(upstream, d, "keep"), "");
    git(upstream, ["init", "-q", "-b", "arm64"]);
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-q", "-m", "pinned"]);
    const pinned = git(upstream, ["rev-parse", "HEAD"]);
    git(upstream, ["commit", "-q", "--allow-empty", "-m", "moved on upstream"]);
    const origin = path.join(dir, "origin.git");
    git(dir, ["clone", "-q", "--bare", upstream, origin]);
    git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);

    const work = path.join(dir, "work");
    fs.mkdirSync(work);
    const r = spawnSync("bash", ["-c", fetchStep.run], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        PI_GEN_SHA: pinned,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
        GIT_CONFIG_VALUE_0: PI_GEN,
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(path.join(work, "pi-gen"), ["rev-parse", "HEAD"]), pinned);
    assert.ok(fs.existsSync(path.join(work, "pi-gen", "stage4", "SKIP")), "the step still skips the desktop stages");
  });
});
