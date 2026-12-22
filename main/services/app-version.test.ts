import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(HERE, "..", "..", "node_modules", "tsx", "dist", "loader.mjs");

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const { pkgVersion } = await import("./app-version.js");

test("a checkout reports package.json, and package.json wins over a VERSION file", () => {
  const root = tmp("app-version-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "2.0.0-beta.3" }));
  fs.writeFileSync(path.join(root, "VERSION"), "1.0.0\n");
  assert.equal(pkgVersion(root), "2.0.0-beta.3");
});

test("a packaged install has no package.json and reports its VERSION file", () => {
  const root = tmp("app-version-");
  fs.writeFileSync(path.join(root, "VERSION"), "1.2.3\n");
  assert.equal(pkgVersion(root), "1.2.3");
});

test("a manifest with no version falls through to VERSION, and nothing at all is 0.0.0", () => {
  const root = tmp("app-version-");
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  fs.writeFileSync(path.join(root, "VERSION"), "1.2.3\n");
  assert.equal(pkgVersion(root), "1.2.3");
  assert.equal(pkgVersion(tmp("app-version-empty-")), "0.0.0");
});

/**
 * Every place that stamps a bundle with the running version, run as a packaged
 * install: STAGE_UTILITY_ROOT names a directory holding only a VERSION file. Each
 * of these once read package.json alone and recorded "0.0.0". A child process,
 * because the root is resolved when app-root.ts loads.
 */
test("the archive, the config snapshot, a view export and a feed export all carry a packaged install's version", () => {
  const root = tmp("app-version-root-");
  fs.writeFileSync(path.join(root, "VERSION"), "7.8.9\n");
  const probe = path.join(tmp("app-version-probe-"), "probe.mjs");
  const svc = path.join(HERE);
  fs.writeFileSync(
    probe,
    `
import { unzipSync } from ${JSON.stringify(path.resolve(HERE, "..", "..", "node_modules", "fflate", "esm", "index.mjs"))};
const { buildArchive } = await import(${JSON.stringify(path.join(svc, "archive", "archive-bundle.ts"))});
const { configSnapshot } = await import(${JSON.stringify(path.join(svc, "config-snapshot.ts"))});
const { bundleEnvelope } = await import(${JSON.stringify(path.join(svc, "view-export.ts"))});
const { buildVideoBundle } = await import(${JSON.stringify(path.join(svc, "video", "feed-transfer.ts"))});
const manifest = JSON.parse(new TextDecoder().decode(unzipSync(await buildArchive())["manifest.json"]));
const feeds = await buildVideoBundle({ feeds: [], ports: {} }, {}, async () => undefined);
process.stdout.write(JSON.stringify({
  archive: manifest.appVersion,
  snapshot: (await configSnapshot.build()).appVersion,
  view: (await bundleEnvelope()).appVersion,
  feeds: feeds.appVersion,
}));
`,
  );
  const res = spawnSync(process.execPath, ["--import", TSX, probe], {
    encoding: "utf8",
    cwd: HERE,
    env: { ...process.env, STAGE_UTILITY_ROOT: root, STAGE_UTILITY_DATA: tmp("app-version-data-") },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { archive: "7.8.9", snapshot: "7.8.9", view: "7.8.9", feeds: "7.8.9" });
});

test("a version that is not text is no version", () => {
  const root = tmp("app-version-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: 1 }));
  fs.writeFileSync(path.join(root, "VERSION"), "1.2.3\n");
  assert.equal(pkgVersion(root), "1.2.3");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: { major: 1 } }));
  assert.equal(pkgVersion(root), "1.2.3");
  assert.equal(pkgVersion(tmp("app-version-empty-")), "0.0.0");
});
