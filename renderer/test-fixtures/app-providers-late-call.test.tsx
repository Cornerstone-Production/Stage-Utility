// The shared providers when the first call is made inside a test, not at the top of the
// file: each test's page and cache still end with it. The cases run in order.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { installRenderDom } from "../test-dom.js";
import { appProviders } from "./app-providers.js";

after(installRenderDom());

for (const name of ["the first", "the second", "the third"]) {
  test(`${name} test finds nothing the one before it left`, async () => {
    const { client, render } = await appProviders();
    assert.equal(document.body.textContent, "");
    assert.deepEqual(client().getQueryCache().getAll().map((q) => q.queryKey), []);
    render(<p>{name}</p>);
    client().setQueryData([name], "kept");
  });
}
