import { strict as assert } from "node:assert";
import { describe, test, type TestContext } from "node:test";

import { fakeNetwork } from "./fixtures/fake-network.js";
import { googleReason, youtubeService, type YouTubeConfig } from "./youtube-service.js";

// liveBroadcasts.list accepts EXACTLY ONE filter parameter — broadcastStatus,
// id or mine — and answers two of them with HTTP 400 incompatibleParameters.
// The OAuth path sent broadcastStatus=active&mine=true from the day it shipped
// (1.11.0), so "My broadcasts" never worked for anyone, and the error it
// surfaced told the operator to check an API key that mode does not have.
//
// The fake Google below answers liveBroadcasts only for a request carrying exactly one
// filter, because its route names the parameters a request carries: one with
// mine=true added has no route and fails the test. A stand-in that answered any
// query would stay green with mine=true put back, which is the vacuous guard this
// repo keeps warning about.

const OAUTH: YouTubeConfig = {
  mode: "oauth",
  apiKey: "",
  channel: "",
  clientId: "client-id",
  clientSecret: "client-secret",
  refreshToken: "refresh-token",
};

const BROADCASTS = "GET https://www.googleapis.com/youtube/v3/liveBroadcasts?broadcastStatus&maxResults&part";

/** A fake Google: a token for any exchange, and `onBroadcasts` for the one-filter list. */
const fakeGoogle = (onBroadcasts: () => Response, t: TestContext) =>
  fakeNetwork({ "POST https://oauth2.googleapis.com/token": () => ({ access_token: "access", expires_in: 3600 }), [BROADCASTS]: onBroadcasts }, t);

describe("YouTube OAuth request", () => {
  test("asks liveBroadcasts.list with one filter and reads the live broadcast back", async (t) => {
    fakeGoogle(() =>
      Response.json({
        items: [{ id: "b1", snippet: { title: "Sunday 9am", actualStartTime: "2026-09-06T14:00:00Z" }, status: { lifeCycleStatus: "live" } }],
      }),
      t,
    );
    const result = await youtubeService.test(OAUTH);
    assert.deepEqual(result, { ok: true, message: "Connected — live now: Sunday 9am" });
  });

  test("a rejected OAuth request names Google's reason, not an API key this mode does not have", async (t) => {
    fakeGoogle(() =>
      Response.json(
        { error: { code: 403, message: "The user is not enabled for live streaming.", errors: [{ reason: "liveStreamingNotEnabled" }] } },
        { status: 403 },
      ),
      t,
    );
    const result = await youtubeService.test(OAUTH);
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /HTTP 403: liveStreamingNotEnabled — The user is not enabled for live streaming/);
    assert.match(result.message ?? "", /OAuth client/);
    assert.doesNotMatch(result.message ?? "", /API key/);
  });

  test("googleReason is empty for a body that is not a Google error envelope", () => {
    assert.equal(googleReason(""), "");
    assert.equal(googleReason("<html>bad gateway</html>"), "");
    assert.equal(googleReason(JSON.stringify({ error: { message: "Bad Request" } })), ": Bad Request");
  });
});
