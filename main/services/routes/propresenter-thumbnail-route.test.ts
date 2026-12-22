// GET /api/propresenter/thumbnail driven through the real handler, against a
// stub ProPresenter on an ephemeral port. Only the target is faked: the
// presentation identifier comes off ProPresenter's wire, so this stands in for
// one carrying path or query syntax and reads back the path the stub was asked.

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import * as http from "node:http";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

// proxy-routes pulls in the stage controller, which resolves the data directory
// at import. Point it somewhere disposable BEFORE that happens.
tempDataDir("propresenter-thumbnail-route-");

const { proxyRoutes } = await import("./proxy-routes.js");
const { callRoute } = await import("./route-harness.js");
const { propresenterManager, propresenterService } = await import("../propresenter-service.js");

let server: http.Server;
let port = 0;
let seen: string[] = [];
/** How the stub answers; each test that needs another answer sets its own. */
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;
const jpeg: typeof answer = (_req, res) => {
  res.writeHead(200, { "Content-Type": "image/jpeg" });
  res.end("jpeg");
};

before(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    answer(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

after(async () => {
  mock.restoreAll();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  seen = [];
  answer = jpeg;
});

/** Point the proxy at the stub, showing slide `index` of presentation `uuid` in
 *  arrangement `arr`; `key` is the server's preview key, spelt as the status spells it. */
function showing(uuid: string, index = 0, arr = ""): void {
  const key = `${uuid}:${arr}:${index}`;
  mock.method(propresenterManager, "getThumbnailTarget", () => ({ host: "127.0.0.1", port, uuid, index, key }));
}

describe("the ProPresenter thumbnail proxy", () => {
  it("puts the presentation identifier into the upstream path encoded", async () => {
    // GUARD. Interpolated raw, a `/` or `?` in the identifier asks ProPresenter
    // for a different resource than the presentation on screen.
    showing("a/b?c", 2);
    const out = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=encode-case");
    assert.equal(out.status, 200);
    assert.equal(seen.length, 1);
    assert.match(
      seen[0],
      /^\/v1\/presentation\/a%2Fb%3Fc\/thumbnail\/2\?quality=/,
      "the presentation identifier went into the upstream path unencoded",
    );
  });

  // The proxy took any status under 400, any size and any type, with only an idle
  // timeout: a device that answered a redirect, 64 MiB, or a page of script had it
  // served as a slide, and cached.
  describe("what ProPresenter answers", () => {
    it("takes only a 200", async () => {
      const statuses: number[] = [];
      for (const [i, code] of [206, 203, 302].entries()) {
        showing(`status-${i}`);
        answer = (_req, res) => {
          res.writeHead(code, { "Content-Type": "image/jpeg", Location: "/elsewhere" });
          res.end("not-a-slide");
        };
        statuses.push((await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=s")).status ?? 0);
      }
      assert.deepEqual(statuses, [502, 502, 502], "a thumbnail answered with a status other than 200 was served");
    });

    it("refuses a body over the cap, and caches nothing", async () => {
      showing("huge");
      answer = (_req, res) => {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(Buffer.alloc(5 * 1024 * 1024));
      };
      const first = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=huge");
      assert.equal(first.status, 502, `a 5 MiB thumbnail was served (${first.status})`);
      answer = jpeg;
      const second = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=huge");
      assert.equal(second.body, "jpeg", "the refused thumbnail was cached");
    });

    it("refuses anything but a raster image", async () => {
      const statuses: number[] = [];
      for (const [i, type] of ["text/html", "image/svg+xml", "application/javascript"].entries()) {
        showing(`type-${i}`);
        answer = (_req, res) => {
          res.writeHead(200, { "Content-Type": type });
          res.end("<script>alert(1)</script>");
        };
        statuses.push((await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=t")).status ?? 0);
      }
      assert.deepEqual(statuses, [502, 502, 502], "a thumbnail that is not a raster image was served as this app");
    });

    it("gives up on one that trickles, at a deadline for the whole request", { timeout: 15_000 }, async () => {
      showing("trickle");
      let drip: NodeJS.Timeout | undefined;
      answer = (_req, res) => {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        // A byte every second: never idle long enough for an idle timeout.
        drip = setInterval(() => res.write("x"), 1000);
        res.on("close", () => clearInterval(drip));
      };
      const started = Date.now();
      const out = await Promise.race([
        callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=trickle"),
        new Promise<"still open">((r) => setTimeout(() => r("still open"), 9000).unref()),
      ]);
      clearInterval(drip);
      assert.notEqual(out, "still open", "a thumbnail that never finished held the request open past 9 s");
      assert.equal((out as { status: number }).status, 502);
      assert.ok(Date.now() - started < 8000);
    });
  });

  describe("the cache", () => {
    it("is keyed by the slide fetched, not by the client's ?k=", async () => {
      // Slide 1 asked for under slide 2's key, then slide 2 shown: the key the
      // displays use for slide 2 must not answer slide 1.
      answer = (req, res) => {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(`slide-${/thumbnail\/(\d+)/.exec(req.url ?? "")?.[1]}`);
      };
      showing("deck", 1);
      await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=deck::2");
      showing("deck", 2);
      const out = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=deck::2");
      assert.equal(out.body, "slide-2", "a thumbnail cached under a client's key answered for another slide");
    });

    it("fetches again when the arrangement changes under the same slide index", async () => {
      // The path names only the presentation and the index, so a cache keyed by
      // it served the old arrangement's slide until sixteen others pushed it out.
      let image = "arrangement-A";
      answer = (_req, res) => {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(image);
      };
      showing("reordered", 3, "arr1");
      const first = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=reordered:arr1:3");
      image = "arrangement-B";
      showing("reordered", 3, "arr2");
      const second = await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=reordered:arr2:3");
      assert.deepEqual([first.body, second.body], ["arrangement-A", "arrangement-B"], "a reorder served the old arrangement's slide");
      assert.equal(seen.length, 2);
    });

    it("still shares one fetch between displays showing the same slide", async () => {
      showing("shared", 3);
      await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=a");
      await callRoute(proxyRoutes, "/api/propresenter/thumbnail?k=b");
      assert.equal(seen.length, 1, "each display fetched the slide again");
    });
  });
});

// The target is the real one here: built from a status, as a refresh builds it.
describe("the thumbnail target", () => {
  it("carries the status's preview key, which changes with the arrangement", () => {
    const svc = propresenterService as unknown as {
      host: string | null;
      port: number | null;
      buildStatus: (...a: unknown[]) => { slidePreviewKey: string | null };
    };
    svc.host = "127.0.0.1";
    svc.port = 1;
    const build = (arrangement: string) =>
      svc.buildStatus.call(
        propresenterService,
        {
          presentation: {
            id: { uuid: "p-1", name: "Song" },
            current_arrangement: arrangement,
            arrangements: [
              { id: { uuid: "a-1", name: "One" }, groups: ["g"] },
              { id: { uuid: "a-2", name: "Two" }, groups: ["g"] },
            ],
            groups: [{ uuid: "g", name: "Verse", slides: [{ text: "a" }, { text: "b" }] }],
          },
        },
        { current: { text: "" }, next: { text: "" } },
        { presentation_index: { index: 1 } },
        { current: null, next: null },
        null,
      ).slidePreviewKey;
    const keys: (string | null | undefined)[] = [];
    for (const arrangement of ["a-1", "a-2"]) {
      const shown = build(arrangement);
      const target = propresenterService.getThumbnailTarget();
      assert.equal(target?.key, shown, "the proxy's key is not the status's slidePreviewKey");
      keys.push(target?.key);
    }
    assert.notEqual(keys[0], keys[1], "a new arrangement left the preview key unchanged");
    svc.host = null;
    svc.port = null;
  });
});
