import assert from "node:assert/strict";
import { test } from "node:test";
import { iconInput, pngBytes, pngDataUrl } from "../app-icon-fixture.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("branding-routes-");

const { brandingRoutes } = await import("./branding-routes.js");
const { callRoute } = await import("./route-harness.js");

function post(body: unknown) {
  return callRoute(brandingRoutes, "/api/branding", { method: "POST", body });
}

test("bad branding image uploads get a 400 with a sentence", async () => {
  const png = pngDataUrl(16);
  const truncated = png.slice(0, png.indexOf(",") + 1 + 40); // 30 of the 33 bytes through IHDR.
  const icon = iconInput();
  for (const [body, field, problem] of [
    [{ logo: "data:image/png;base64,bm90IGEgcG5n" }, "logo", "must be a supported image in a base64 data URL."],
    [{ emptyLogoOriginal: truncated }, "emptyLogoOriginal", "could not be decoded as an image."],
    [{ icon: { ...icon, apple: icon.apple.slice(0, truncated.length) } }, "icon.apple", "could not be decoded as an image."],
  ] as const) {
    const res = await post(body);
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `body.${field} ${problem}` });
  }
});

test("branding uploads over 8000 pixels on either edge are refused from the header", async () => {
  for (const [width, height] of [[8001, 1], [1, 8001], [8000, 1]]) {
    const bytes = pngBytes(width, height);
    const dataUrl = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
    const header = bytes.subarray(0, 33);
    if (Math.max(width, height) === 8000) {
      assert.equal((await post({ logo: dataUrl(bytes) })).status, 200);
      assert.equal((await post({ logo: dataUrl(header) })).status, 200);
      continue;
    }
    // Include a header that has dimensions but whose pixel data cannot decode.
    // It must get the same size refusal as the complete image.
    for (const source of [bytes, header]) {
      const res = await post({ logo: dataUrl(source) });
      assert.equal(res.status, 400, `${width} x ${height}`);
      assert.deepEqual(res.json, { error: "body.logo must be at most 8000 pixels wide and 8000 pixels tall." });
    }
  }
});

test("branding accepts SVG without fixed pixel dimensions", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10000 10000"><path d="M0 0h1v1z"/></svg>';
  const logo = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  assert.equal((await post({ logo })).status, 200);
});

test("malformed branding crops are refused and preserve the saved crop", async () => {
  const crop = { scale: 1.25, x: -8, y: -16 };
  const icon = iconInput({ crop });
  assert.equal((await post({ logoCrop: crop, emptyLogoCrop: crop, avatarCrop: crop, icon })).status, 200);

  for (const [target, field, request] of [
    ["app", "logoCrop", { logoCrop: { scale: "big", x: 0, y: 0 } }],
    ["empty", "emptyLogoCrop", { emptyLogoCrop: { scale: 0, x: 0, y: 0 } }],
    ["avatar", "avatarCrop", { avatarCrop: { scale: 1, y: 0 } }],
    ["icon", "icon.crop", { icon: { ...icon, crop: [] } }],
  ] as const) {
    const res = await post(request);
    const saved = await callRoute(brandingRoutes, `/api/branding/source?target=${target}`);
    assert.deepEqual((saved.json as { crop: unknown }).crop, crop, `${field} changed the saved crop`);
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.json, { error: `body.${field} must be null or have a positive scale and finite numeric x and y coordinates.` });
  }

  assert.equal((await post({ logoCrop: null, emptyLogoCrop: null, avatarCrop: null, icon: { ...icon, crop: null } })).status, 200);
  for (const target of ["app", "empty", "avatar", "icon"]) {
    const saved = await callRoute(brandingRoutes, `/api/branding/source?target=${target}`);
    assert.equal((saved.json as { crop: unknown }).crop, null, target);
  }
});
