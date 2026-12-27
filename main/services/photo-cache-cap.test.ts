// /photos?u= is unauthenticated, and every distinct allowed URL used to be a new
// file in the cache, held to its 250 MB cap only by the once-a-day prune. A LAN
// client looping over made-up query strings or paths could fill the disk between
// prunes. These flood the cache and hold it to its caps at the moment of writing,
// and pin the canonical URL that stops junk query parameters minting files.
//
// Its own file: the cache directory is resolved once per process, and a count of
// files must not see another suite's photos.

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

import { downscaleAvatarUrl, PHOTO_SIZES } from "./avatar-geometry.js";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork } from "./fixtures/fake-network.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import {
  __setPhotoCacheLimitsForTests,
  __settlePhotoFetchesForTests,
  canonicalPhotoUrl,
  getPhotoPath,
  getSizedPhotoPath,
} from "./photo-cache.js";
import { fitAvatarToColumn } from "./slot-resolver.js";

const AVATAR = "https://avatars.planningcenteronline.com/uploads/person/100000001-1600000000/avatar.3.png";
const PERSON = "GET https://avatars.planningcenteronline.com/uploads/person";

let dir: string;
before(() => {
  dir = path.join(tempDataDir("photo-cache-cap-"), "cache", "photos");
});
after(() => __setPhotoCacheLimitsForTests());

async function onDisk(): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    files++;
    bytes += (await fsp.stat(path.join(dir, name))).size;
  }
  return { files, bytes };
}

async function empty(): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
}

describe("canonicalPhotoUrl", () => {
  it("leaves every shape PCO hands the app as it is, so the files on disk keep their names", () => {
    for (const u of [
      `${AVATAR}?g=220x1000%23`,
      `${AVATAR}?g=1000x1000`,
      `${AVATAR}?g=62x62%23`,
      AVATAR,
      "https://avatars.planningcenteronline.com/uploads/person/1/x.jpg?g=224x224%23",
    ]) {
      assert.equal(canonicalPhotoUrl(u), u);
    }
  });

  it("drops what does not choose the image: other parameters, a fragment, user info, a port, host case", () => {
    const want = `${AVATAR}?g=256x256%23`;
    for (const u of [
      `${AVATAR}?g=256x256%23&x=1`,
      `${AVATAR}?x=1&g=256x256%23`,
      `${AVATAR}?g=0256x256%23`,
      `${AVATAR}?g=256x256%23&g=1x1`,
      "https://AVATARS.planningcenteronline.com./uploads/person/100000001-1600000000/avatar.3.png?g=256x256%23",
      "https://user:pw@avatars.planningcenteronline.com:8443/uploads/person/100000001-1600000000/avatar.3.png?g=256x256%23",
      `${AVATAR}?g=256x256#`,
    ]) {
      assert.equal(canonicalPhotoUrl(u), want, u);
    }
    assert.equal(canonicalPhotoUrl(`${AVATAR}?cachebust=123`), AVATAR);
    assert.equal(canonicalPhotoUrl(`${AVATAR}#frag`), AVATAR);
  });

  it("drops a geometry the app never asks for: a side of 0, or past 1000", () => {
    for (const g of ["0x0", "0x256", "1001x1000", "1000x99999999"]) {
      assert.equal(canonicalPhotoUrl(`${AVATAR}?g=${g}`), AVATAR, g);
    }
  });

  it("leaves every URL the app itself builds as it is: a display's crops and every size of them", () => {
    // A geometry it dropped would serve the uncropped original instead.
    let checked = 0;
    for (const base of [AVATAR, `${AVATAR}?g=1000x1000%23`, `${AVATAR}?g=224x224%23`]) {
      for (let columns = 1; columns <= 16; columns++) {
        for (let depth = 1; depth <= 4; depth++) {
          for (const fit of ["column", "whole"] as const) {
            const shaped = fitAvatarToColumn(base, columns, depth, fit)!;
            for (const u of [shaped, ...PHOTO_SIZES.map((size) => downscaleAvatarUrl(shaped, size))]) {
              assert.equal(canonicalPhotoUrl(u), u, `${columns} columns, depth ${depth}, ${fit}`);
              checked++;
            }
          }
        }
      }
    }
    assert.equal(checked, 3 * 16 * 4 * 2 * (1 + PHOTO_SIZES.length));
  });

  it("is idempotent", () => {
    const once = canonicalPhotoUrl(`${AVATAR}?g=300x300%23&z=1`)!;
    assert.equal(canonicalPhotoUrl(once), once);
  });

  it("refuses what the allowlist refuses", () => {
    for (const u of ["http://avatars.planningcenteronline.com/a.png", "https://evil.test/a.png", "not a url"]) {
      assert.equal(canonicalPhotoUrl(u), null, u);
    }
  });
});

describe("the photo cache under a flood of distinct URLs", () => {
  const BODY = Buffer.alloc(1000, 1);
  const LIMITS = { maxBytes: 20_000, maxFiles: 10 };

  it("one URL with junk parameters is one file and one fetch", async (t) => {
    await empty();
    const net = fakeNetwork({ [`${PERSON}/100000001-1600000000/avatar.3.png?g`]: () => new Response(BODY, { status: 200, headers: { "content-type": "image/png" } }) }, t);
    for (let i = 0; i < 25; i++) {
      assert.ok(await getSizedPhotoPath(`${AVATAR}?g=1000x1000%23&n=${i}`, 256));
    }
    await __settlePhotoFetchesForTests();
    assert.equal(net.requests.length, 1, "each junk parameter fetched PCO again");
    assert.equal((await onDisk()).files, 1, "each junk parameter minted a cache file");
  });

  it("stays under the file cap, one request after another", async (t) => {
    await empty();
    __setPhotoCacheLimitsForTests(LIMITS);
    fakeNetwork({ [`${PERSON}/:id/a.png`]: () => new Response(BODY, { status: 200, headers: { "content-type": "image/png" } }) }, t);
    const said = recordConsole(t);
    for (let i = 0; i < 60; i++) {
      assert.ok(await getPhotoPath(`https://avatars.planningcenteronline.com/uploads/person/${i}/a.png`), `photo ${i} was not served`);
      const now = await onDisk();
      assert.ok(now.files <= LIMITS.maxFiles, `${now.files} files after ${i + 1} photos, over the cap of ${LIMITS.maxFiles}`);
    }
    const lines = said.text("log", "warn");
    const capLines = lines.filter((l) => l.includes("reached its cap"));
    assert.equal(capLines.length, 1, `one line per overflow, not per photo: ${JSON.stringify(lines)}`);
  });

  it("stays under the byte cap, sixty at once", async (t) => {
    await empty();
    __setPhotoCacheLimitsForTests({ maxBytes: 5_500, maxFiles: 1000 });
    fakeNetwork(
      {
        [`${PERSON}/:id/b.png?g`]: async () => {
          await new Promise((r) => setTimeout(r, 5));
          return new Response(BODY, { status: 200, headers: { "content-type": "image/png" } });
        },
      },
      t,
    );
    recordConsole(t);
    const got = await Promise.all(
      Array.from({ length: 60 }, (_, i) => getPhotoPath(`https://avatars.planningcenteronline.com/uploads/person/${i}/b.png?g=${i + 1}x${i + 1}`)),
    );
    assert.ok(got.every(Boolean), "a photo was not served");
    const now = await onDisk();
    assert.ok(now.bytes <= 5_500, `${now.bytes} bytes on disk, over the cap of 5500`);
  });

  it("makes room by removing the oldest photos, keeping the newest", async (t) => {
    await empty();
    __setPhotoCacheLimitsForTests(LIMITS);
    fakeNetwork({ [`${PERSON}/:id/c.png`]: () => new Response(BODY, { status: 200, headers: { "content-type": "image/png" } }) }, t);
    recordConsole(t);
    const paths: string[] = [];
    for (let i = 0; i < 30; i++) {
      paths.push((await getPhotoPath(`https://avatars.planningcenteronline.com/uploads/person/${i}/c.png`))!);
      await new Promise((r) => setTimeout(r, 3)); // distinct mtimes, so "oldest" has one answer
    }
    const kept = async (p: string) => fsp.access(p).then(() => true, () => false);
    assert.equal(await kept(paths[0]), false, "the oldest photo survived the overflow");
    for (const p of paths.slice(-5)) assert.ok(await kept(p), "a newest photo was removed to make room");
  });
});
