// The YouTube poll, driven through connect() against a fake Google: which
// failures cost the cached access token, and that a Test click leaves the live
// poll's quota wait and channel cache alone. Each test configures its own
// credentials, so nothing one test caches is reused by the next.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { youtubeService, type YouTubeConfig } from "./youtube-service.js";

type Inner = {
  connect(): Promise<void>;
  clearReconnect(): void;
  scheduleIn(delayMs: number, run?: number): void;
};
const inner = youtubeService as unknown as Inner;

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let n = 0;
const oauth = (): YouTubeConfig => ({ mode: "oauth", apiKey: "", channel: "", clientId: `client-${++n}`, clientSecret: "s", refreshToken: "r" });

/** A fake Google. `api` answers every YouTube Data API call; returns every path asked for. */
function fakeGoogle(api: (path: string, apiKey: string | null) => Response): string[] {
  const paths: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.hostname === "oauth2.googleapis.com") return answer({ access_token: "a", expires_in: 3600 });
    const headers = (init?.headers ?? {}) as Record<string, string>;
    return api(url.pathname, headers["X-Goog-Api-Key"] ?? null);
  }) as typeof fetch;
  return paths;
}

const realFetch = globalThis.fetch;
const realScheduleIn = inner.scheduleIn;
const { warn } = console;

afterEach(() => {
  youtubeService.stop();
  globalThis.fetch = realFetch;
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

const exchanges = (paths: string[]) => paths.filter((p) => p === "/token").length;

test("a 5xx keeps the access token: a retry does not exchange the refresh token again", async () => {
  console.warn = () => {};
  const paths = fakeGoogle(() => answer({}, 503));
  youtubeService.configure(oauth());
  await settle();
  await pollAgain();
  assert.equal(exchanges(paths), 1, "a YouTube 503 dropped a good access token, so the retry exchanged again");
});

test("a 401 drops the access token: the next attempt exchanges again", async () => {
  console.warn = () => {};
  const paths = fakeGoogle(() => answer({ error: { code: 401, message: "Invalid Credentials" } }, 401));
  youtubeService.configure(oauth());
  await settle();
  await pollAgain();
  assert.equal(exchanges(paths), 2, "an access token YouTube refused was sent again on the retry");
});
