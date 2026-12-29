// Three failures in the layout image store that said nothing.
//
//  - readLayoutImage took an image it could not READ for one that was not there,
//    so a view export listed it as missing and reported success.
//  - The prune's empty catch swallowed a failed remove.
//  - A re-imported image that was already here kept its old timestamp, so a prune
//    running while the import was still landing could delete it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole } from "./fixtures/console-record.js";
import { contentName } from "./image-files.js";

const TMP = tempDataDir("stage-image-read-touch-", { home: true });

const { pruneLayoutImages, readLayoutImage, saveLayoutImageBytes } = await import("./layout-image-store.js");

const IMAGES = path.join(TMP, "layout-images");
const OLD = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

describe("readLayoutImage", () => {
  it("answers null for an image that is not there, and for a name that is not ours", async () => {
    assert.equal(await readLayoutImage("0123456789abcdef.png"), null);
    assert.equal(await readLayoutImage("../etc/passwd"), null);
  });

  it("throws for an image that is there and cannot be read", async () => {
    // A directory under the image's name: present, and readFile fails with EISDIR.
    await fs.mkdir(path.join(IMAGES, "fedcba9876543210.png"), { recursive: true });
    await assert.rejects(readLayoutImage("fedcba9876543210.png"));
  });
});

describe("pruneLayoutImages", () => {
  it("says so when it cannot remove an orphan", async (t) => {
    const said = recordConsole(t);
    // An old directory: stat passes the grace window, and rm without recursive refuses it.
    const stuck = path.join(IMAGES, "0000000000000000.png");
    await fs.mkdir(stuck, { recursive: true });
    await fs.utimes(stuck, OLD, OLD);
    await pruneLayoutImages();
    const lines = said.text("warn");
    const removeFailed = lines.filter((l) => l.startsWith("[layout-images] could not remove an orphaned image:"));
    assert.equal(removeFailed.length, 1, lines.join("\n"));
    assert.match(removeFailed[0]!, /0000000000000000\.png/);
  });
});

describe("saveLayoutImageBytes", () => {
  it("touches an image that is already here, so a prune does not take it", async () => {
    const bytes = Buffer.from("same bytes");
    const file = contentName(bytes, "png");
    const full = path.join(IMAGES, file);
    await fs.mkdir(IMAGES, { recursive: true });
    await fs.writeFile(full, bytes);
    await fs.utimes(full, OLD, OLD);

    assert.equal(await saveLayoutImageBytes(file, bytes), false);
    assert.ok(Date.now() - (await fs.stat(full)).mtimeMs < 60_000, "the existing file kept its old timestamp");

    // And the consequence: nothing references it yet, and the prune leaves it.
    await pruneLayoutImages();
    await fs.access(full);
  });
});
