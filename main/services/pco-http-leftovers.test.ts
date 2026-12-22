// Three small edges in the Planning Center client, found in the 1.32 review.
//
//  - readPcoPages started its "highest offset seen" at -1, so a next-link back to
//    page one (offset 0, which the first request does not spell out) was read as
//    forward progress and fetched page one a second time.
//  - PcoReadCache.set evicted the oldest entry even when the key being written was
//    already held, so refreshing a key at capacity cost an unrelated entry its slot.
//  - Every PCO request is a JSON call to one fixed host; none may follow a redirect,
//    which would take the Authorization header with it.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { pcoHttp, pcoUrlFrom, readPcoPages } from "./pco-http.js";
import type { PcoUrl } from "./pco-path.js";
import { PcoReadCache } from "./pco-read-cache.js";

setPcoAccount(pcoHttp, "app", "secret");

const PCO = "https://api.planningcenteronline.com/services/v2/service_types?per_page=100";

describe("readPcoPages", () => {
  it("does not read page one twice when a next-link points back at it", async () => {
    const asked: string[] = [];
    const first = pcoUrlFrom(PCO) as PcoUrl;
    await readPcoPages(
      first,
      10,
      "pco-test",
      async (url) => {
        asked.push(url);
        return { data: [], links: { next: `${PCO}&offset=0` } };
      },
      () => {},
    );
    assert.equal(asked.length, 1, `page one was fetched ${asked.length} times: ${asked.join(" | ")}`);
  });
});

describe("PcoReadCache.set at capacity", () => {
  it("refreshing a held key evicts nobody", () => {
    const cache = new PcoReadCache(2);
    cache.set("a", 1, 60_000);
    cache.set("b", 2, 60_000);
    cache.set("b", 3, 60_000);
    assert.equal(cache.get("b"), 3);
    assert.equal(cache.get("a"), 1, "a was evicted to make room for a key that was already held");
  });
});

describe("pcoFetch", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("refuses redirects", async () => {
    const seen: (RequestRedirect | undefined)[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.redirect);
      return { ok: true, status: 200, statusText: "OK", headers: new Headers(), text: async () => '{"data":[]}' } as unknown as Response;
    }) as typeof fetch;
    const url = pcoUrlFrom(PCO) as PcoUrl;
    await pcoHttp.postJson(url, { appId: "app", secret: "secret" } as never);
    assert.deepEqual(seen, ["error"]);
  });
});
