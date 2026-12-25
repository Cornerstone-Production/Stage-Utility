// The YouTube poll, driven through connect() against a fake Google: which
// failures cost the cached access token, and that a Test click leaves the live
// poll's quota wait and channel cache alone. Each test configures its own
// credentials, so nothing one test caches is reused by the next.

import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { fakeNetwork, type FakeNetwork, type FakeRequest } from "./fixtures/fake-network.js";
import { youtubeService, type YouTubeConfig } from "./youtube-service.js";

type Inner = {
  connect(): Promise<void>;
  clearReconnect(): void;
  scheduleIn(delayMs: number, run?: number): void;
};
const inner = youtubeService as unknown as Inner;

/** The quota wait in youtube-service.ts. */
const QUOTA_BACKOFF_MS = 1_800_000;

const QUOTA = { error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded", message: "You have exceeded your quota." }] } };

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let n = 0;
const oauth = (): YouTubeConfig => ({ mode: "oauth", apiKey: "", channel: "", clientId: `client-${++n}`, clientSecret: "s", refreshToken: "r" });
const key = (apiKey: string): YouTubeConfig => ({ mode: "key", apiKey, channel: `UC${"a".repeat(21)}${++n}`, clientId: "", clientSecret: "", refreshToken: "" });

/** The public path's three calls: the channel, its recent uploads, their live details (none live). */
function publicChannel(path: string): Response {
  if (path.endsWith("/channels")) return answer({ items: [{ contentDetails: { relatedPlaylists: { uploads: "UUuploads" } } }] });
  if (path.endsWith("/playlistItems")) return answer({ items: [{ contentDetails: { videoId: "v1" } }] });
  return answer({ items: [{ id: "v1", snippet: { liveBroadcastContent: "none" } }] });
}

const EXCHANGE = "POST https://oauth2.googleapis.com/token";
const DATA_API = "GET https://www.googleapis.com/youtube/v3";
const CHANNELS = `${DATA_API}/channels?id&part`;

/** A fake Google. `api` answers every YouTube Data API call. */
function fakeGoogle(t: TestContext, api: (path: string, apiKey: string | null) => Response): FakeNetwork {
  const data = (req: FakeRequest): Response => api(req.path, req.headers.get("X-Goog-Api-Key"));
  return fakeNetwork(
    {
      [EXCHANGE]: () => answer({ access_token: "a", expires_in: 3600 }),
      [CHANNELS]: data,
      [`${DATA_API}/liveBroadcasts?broadcastStatus&maxResults&part`]: data,
      [`${DATA_API}/playlistItems?maxResults&part&playlistId`]: data,
      [`${DATA_API}/videos?id&part`]: data,
    },
    t,
  );
}

const realScheduleIn = inner.scheduleIn;
const { warn } = console;

afterEach(() => {
  youtubeService.stop();
  inner.scheduleIn = realScheduleIn;
  console.warn = warn;
});

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

async function pollAgain(): Promise<void> {
  inner.clearReconnect();
  await inner.connect();
  await settle();
}

const exchanges = (net: FakeNetwork) => net.sent(EXCHANGE).length;

test("a 5xx keeps the access token: a retry does not exchange the refresh token again", async (t) => {
  console.warn = () => {};
  const net = fakeGoogle(t, () => answer({}, 503));
  youtubeService.configure(oauth());
  await settle();
  await pollAgain();
  assert.equal(exchanges(net), 1, "a YouTube 503 dropped a good access token, so the retry exchanged again");
});

test("a 401 drops the access token: the next attempt exchanges again", async (t) => {
  console.warn = () => {};
  const net = fakeGoogle(t, () => answer({ error: { code: 401, message: "Invalid Credentials" } }, 401));
  youtubeService.configure(oauth());
  await settle();
  await pollAgain();
  assert.equal(exchanges(net), 2, "an access token YouTube refused was sent again on the retry");
});

test("a Test click that hits the quota does not put the live poll on the quota wait", async (t) => {
  console.warn = () => {};
  let liveUp = true;
  fakeGoogle(t, (path, apiKey) => {
    if (apiKey === "spent") return answer(QUOTA, 403);
    return liveUp ? publicChannel(path) : answer({}, 500);
  });
  youtubeService.configure(key("live"));
  await settle();
  assert.equal(youtubeService.getLatest().connected, true);

  const tested = await youtubeService.test(key("spent"));
  assert.equal(tested.ok, false, "the Test click was meant to hit the quota");

  const waits: number[] = [];
  inner.scheduleIn = (ms: number) => void waits.push(ms);
  liveUp = false;
  await pollAgain();
  assert.ok(!waits.includes(QUOTA_BACKOFF_MS), "a live poll's 500 waited half an hour because a Test click had hit the quota");
});

test("a Test click does not clear the live poll's channel cache", async (t) => {
  const net = fakeGoogle(t, (path) => publicChannel(path));
  youtubeService.configure(key("live"));
  await settle();
  await youtubeService.test(key("other"));
  await pollAgain();
  const lookups = net.sent(CHANNELS).length;
  assert.equal(lookups, 2, `the live poll looked its channel up again after a Test click (${lookups} lookups, want the poll's one and the Test's one)`);
});
