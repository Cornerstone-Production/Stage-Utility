// A release's built pages, for the tests of taking them (scripts/fetch-web-build.ts):
// fetch-web-build.test.ts, which reads archives, and update-scripts.test.ts, which runs
// the update scripts on them.
//
// packedPages() goes through the release's own packing command. tar() writes entry by
// entry, for the archives that command would never make.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

const PACK = path.join(path.dirname(fileURLToPath(import.meta.url)), "pack-web-build.sh");

/** A build's files, by their path under build/, each saying `mark`. */
export const pages = (mark: string): Record<string, string> => ({
  "renderer/app.html": `<app ${mark}>`,
  "renderer/assets/index-Bx_9-z.js": `// ${mark}\n${"x".repeat(1500)}`,
  "renderer/index.html": `<display ${mark}>`,
  "servicecue/deploy.json": `{"build":"${mark}"}`,
  "servicecue/public/index.html": `<viewer ${mark}>`,
});

export function writeTree(root: string, files: Record<string, string | Buffer>): void {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}

/** web-build.tar.gz of `files`, made in `dir` by scripts/pack-web-build.sh. */
export function packedPages(dir: string, files: Record<string, string>): Buffer {
  writeTree(path.join(dir, "to-pack"), files);
  const r = spawnSync("bash", [PACK, path.join(dir, "to-pack"), path.join(dir, "packed")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return fs.readFileSync(path.join(dir, "packed", "web-build.tar.gz"));
}

export interface Entry {
  name: string;
  /** The tar entry type: "0" a file, "5" a folder, "2" a symbolic link. */
  type?: string;
  body?: string;
  link?: string;
  prefix?: string;
}

/** One ustar header and its body. */
export function tarEntry({ name, type = "0", body = "", link = "", prefix = "" }: Entry): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "latin1");
  header.write("0000644\x000000000\x000000000\x00", 100, "latin1");
  header.write(`${body.length.toString(8).padStart(11, "0")}\x0000000000000\x00`, 124, "latin1");
  header.write(`        ${type}`, 148, "latin1");
  header.write(link, 157, 100, "latin1");
  header.write("ustar\x0000", 257, "latin1");
  header.write(prefix, 345, 155, "latin1");
  header.write(`${header.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0")}\x00 `, 148, "latin1");
  return Buffer.concat([header, Buffer.from(body, "latin1"), Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** A gzipped tar of a whole build with `extra` after it. */
export const tar = (...extra: Entry[]): Buffer =>
  zlib.gzipSync(Buffer.concat([...Object.entries(pages("evil")).map(([name, body]) => tarEntry({ name, body })), ...extra.map(tarEntry), Buffer.alloc(1024)]));

/** The line the release signs for `archive`. */
export const lineFor = (tag: string, commit: string, archive: Buffer): string => `${tag} ${commit} ${crypto.createHash("sha256").update(archive).digest("hex")}\n`;
