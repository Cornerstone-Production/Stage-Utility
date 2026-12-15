import assert from "node:assert/strict";
import { test } from "node:test";
import { iconInput, pngDataUrl } from "../app-icon-fixture.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("branding-routes-");

const { brandingRoutes } = await import("./branding-routes.js");
const { callRoute } = await import("./route-harness.js");

function post(body: unknown) {
  return callRoute(brandingRoutes, "/api/branding", { method: "POST", body });
}

test("bad branding image uploads get a 400 with a sentence", async () => {
  const png = pngDataUrl(16);
  const truncated = png.slice(0, png.indexOf(",") + 1 + 56);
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
