import assert from "node:assert/strict";
import { test } from "node:test";

import { pngBytes } from "./app-icon-fixture.js";
import { imageDimensions } from "./image-files.js";

test("reads PNG dimensions from IHDR", () => {
  const header = pngBytes(13, 29).subarray(0, 33);
  assert.deepEqual(imageDimensions(header, "image/png"), { width: 13, height: 29 });
  assert.equal(imageDimensions(header.subarray(0, -1), "image/png"), null);
  assert.equal(imageDimensions(header, "image/gif"), null);
  const zeroWidth = Buffer.from(header);
  zeroWidth.writeUInt32BE(0, 16);
  assert.equal(imageDimensions(zeroWidth, "image/png"), null);
});

test("reads JPEG dimensions from the first SOF and skips intervening markers", () => {
  const header = Buffer.from(
    "ffd8" + // SOI
    "fffe0005ffc000" + // Comment containing an apparent SOF.
    "ffcc00040010" + // DAC, which is inside the SOF marker range.
    "ffffc2000b080102030401011100" + // Fill byte, progressive SOF, one component.
    "ffc0000b080001000201011100", // A later SOF with different dimensions.
    "hex",
  );
  assert.deepEqual(imageDimensions(header, "image/jpeg"), { width: 772, height: 258 });
  assert.equal(imageDimensions(header.subarray(0, 17), "image/jpeg"), null);
});

test("reads GIF dimensions from the logical screen descriptor", () => {
  for (const version of ["GIF87a", "GIF89a"]) {
    const header = Buffer.concat([Buffer.from(version), Buffer.from("2c01f401000000", "hex")]);
    assert.deepEqual(imageDimensions(header, "image/gif"), { width: 300, height: 500 });
    assert.equal(imageDimensions(header.subarray(0, -1), "image/gif"), null);
  }
});

for (const [tag, hex, width, height] of [
  ["VP8 ", "1000009d012a2c01f401", 300, 500],
  ["VP8L", "2f2bc17c00", 300, 500],
  ["VP8X", "02000000020101f30100", 65795, 500],
] as const) {
  test(`reads WebP ${tag.trim()} dimensions from the chunk header`, () => {
    const data = Buffer.from(hex, "hex");
    const header = Buffer.concat([Buffer.from(`RIFF0000WEBP${tag}0000`), data]);
    header.writeUInt32LE(12 + data.length + (data.length % 2), 4);
    header.writeUInt32LE(data.length, 16);
    assert.deepEqual(imageDimensions(header, "image/webp"), { width, height });
    assert.equal(imageDimensions(header.subarray(0, -1), "image/webp"), null);
  });
}
