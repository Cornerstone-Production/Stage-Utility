// Every route that reads or removes a file by a name taken from the URL refuses a
// name that would leave its folder, driven through RemoteServer's whole handler on
// a real socket with the request path sent byte for byte as written below.
//
// The routes, and what stops each:
//   GET /layout-images/<name>, /branding-images/<name>, /stageplot-images/<name>
//     remote-server.ts decodes the name (so %2F becomes "/"); readImage refuses any
//     name outside [A-Za-z0-9._-] or holding "..", and a layout image's name must
//     also be a content hash (mimeOfStoredName).
//   GET <anything the static build serves>
//     The path is never decoded: WHATWG URL parsing folds "..", "%2e%2e" and "\"
//     into the path before a route sees it, and an encoded "/" stays "%2F", a
//     character in a file name.
//   POST /api/config/snapshots/<id>/recall, DELETE /api/config/snapshots/<id>
//     The id is not decoded, and get() and delete() take only [A-Za-z0-9-].
//   GET /kiosk/<installer>
//     The name is not decoded, and must be one on an exact list. A helper asset
//     (/kiosk/StageUtilityOutput-*) is matched whole against its own list.
// Where a route does not decode, its own check is a second wall: deleting it alone
// leaves these green, and each was shown red here with a decode put back as well.
// The raw layer's service folders (GET /api/spl/history/<key>/series) are named by
// archive-paths.ts serviceDirName, whose own test holds it inside the archive.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-path-traversal-", { home: true });

const { RemoteServer } = await import("./remote-server.js");
const { getUserDataPath } = await import("./app-paths.js");

// Planted one level above each folder a route reads, where "../<name>" lands.
const MARKER = "TRAVERSAL-MARKER-7d1f";
let server: SocketServer;
let secretPng: string;
let victim: string;

before(async () => {
  const data = getUserDataPath();
  await fs.mkdir(data, { recursive: true });
  secretPng = path.join(data, "secret.png");
  await fs.writeFile(secretPng, MARKER);
  // A file a snapshot route would read or delete as "../victim".
  victim = path.join(data, "victim.json");
  await fs.writeFile(victim, JSON.stringify({ marker: MARKER }));
  for (const dir of ["layout-images", "branding-images", "stageplot-images", "snapshots"]) await fs.mkdir(path.join(data, dir), { recursive: true });
  server = await serveOnSocket(new RemoteServer().handle);
});

after(async () => {
  await server.close();
});

/** Each way of writing "the file one folder up" in a URL path segment. */
function escapes(file: string): string[] {
  const abs = encodeURIComponent(path.join(getUserDataPath(), file));
  return [
    `..%2F${file}`,
    `..%2f${file}`,
    `%2e%2e%2F${file}`,
    `%2E%2E%2f${file}`,
    `..%5C${file}`,
    `%2e%2e%5c${file}`,
    abs,
    `..%2F..%2F${path.basename(getUserDataPath())}%2F${file}`,
  ];
}

/** Paths that reach the same file without an encoded separator: the parser folds these. */
function rawEscapes(prefix: string, file: string): string[] {
  return [`${prefix}../${file}`, `${prefix}%2e%2e/${file}`, `${prefix}.%2e/${file}`, `${prefix}..\\${file}`];
}

// What the app's own package.json says, which no route serves (the tests run from the checkout).
const PACKAGE_JSON = '"name": "stage-utility"';

const APP_PACKAGE = encodeURIComponent(path.resolve("package.json"));

/** The paths whose GET served `marker`: every one is tried, so a failure lists each form that got through. */
async function leaking(paths: readonly string[], marker = MARKER): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    const r = await server.send("GET", p, { headers: { host: server.host } });
    if (r.body.includes(marker)) out.push(`${p} (${r.status})`);
  }
  return out;
}

/** Every path to the app's package.json from a folder two below the checkout, under
 *  `prefix`; deeper too, for a prefix that is itself a segment ("install-.." cancels
 *  one ".."). */
const twoUp = (prefix: string) => [
  ...["", "..%2F", "..%2F..%2F", "..%2F..%2F..%2F", "%2e%2e%2F", "..%5C"].flatMap((depth) => escapes("package.json").map((name) => `${prefix}${depth}${name}`)),
  `${prefix}${APP_PACKAGE}`,
  ...rawEscapes(prefix, "package.json"),
  ...rawEscapes(prefix, "../package.json"),
];

describe("a stored image is read only from its own folder", () => {
  for (const folder of ["layout-images", "branding-images", "stageplot-images"]) {
    test(folder, async () => {
      const paths = [...escapes("secret.png").map((name) => `/${folder}/${name}`), ...rawEscapes(`/${folder}/`, "secret.png")];
      assert.deepEqual(await leaking(paths), [], "these served a file outside the folder");
    });
  }
});

describe("the static build is read only from its own folder", () => {
  test("the app's package.json, two folders up, is never served", async () => {
    assert.deepEqual(await leaking(twoUp("/"), PACKAGE_JSON), [], "these served the app's package.json");
  });
});

describe("a saved snapshot is read and removed only from its own folder", () => {
  test("DELETE removes nothing outside it", async () => {
    const removed: string[] = [];
    for (const id of escapes("victim")) {
      const r = await server.send("DELETE", `/api/config/snapshots/${id}`, { headers: { host: server.host } });
      if (r.status !== 404 || !(await fs.access(victim).then(() => true, () => false))) {
        removed.push(`${id} (${r.status})`);
        await fs.writeFile(victim, JSON.stringify({ marker: MARKER }));
      }
    }
    assert.deepEqual(removed, [], "these removed a file outside the snapshots folder, or did not answer 404");
  });

  test("recall reads nothing outside it", async () => {
    const read: string[] = [];
    for (const id of escapes("victim")) {
      const r = await server.send("POST", `/api/config/snapshots/${id}/recall`, {
        headers: { host: server.host, "content-type": "application/json" },
        // Past the update lock, which holds while the service state is unknown.
        body: JSON.stringify({ override: true }),
      });
      // Refused on the id, before any read: a read of victim.json would fail later, on its contents.
      if (r.status !== 400 || !r.body.includes("Invalid snapshot id")) read.push(`${id} (${r.status} ${r.body})`);
    }
    assert.deepEqual(read, [], "these were not refused on the id");
  });
});

describe("a kiosk download is only a name on its list", () => {
  test("the app's package.json, two folders up, is never served", async () => {
    // Only a path starting /kiosk/install- reaches the installer route, and an asset path must match exactly.
    const paths = [...twoUp("/kiosk/"), ...twoUp("/kiosk/install-"), ...twoUp("/kiosk/StageUtilityOutput-")];
    assert.deepEqual(await leaking(paths, PACKAGE_JSON), [], "these served the app's package.json");
  });
});
