// Google's authorization_pending means the user has yet to finish the device flow.

import { scrub, scrubCause } from "./scrub.js";
import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";
import { integrationManager } from "./integration-manager.js";
import { armTimeout } from "./timers.js";

const DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true";
const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

const REQUEST_TIMEOUT_MS = 10_000;
const MIN_INTERVAL_S = 5;
const SLOW_DOWN_STEP_MS = 5_000;

export interface ConnectStatus {
  status: "idle" | "pending" | "connected" | "error";
  userCode?: string;
  verificationUrl?: string;
  expiresAt?: number;
  message?: string;
  channelTitle?: string | null;
}

/** I/O the state machine needs, injected so a test never touches the network or a real clock. Mutable: tests overwrite a function and restore it. */
export const youtubeConnectDeps: {
  now: () => number;
  fetch: typeof fetch;
  /** Runs `fn` after `ms`; returns a canceller. Never keeps the process alive. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** Stores the result of a successful attempt through setConfig's secret path, and answers the integration's test. */
  saveConnection: (refreshToken: string, channelTitle: string) => Promise<{ ok: boolean; message?: string }>;
  /** Clears the stored refresh token and channel title, and stops the poll. */
  clearConnection: () => Promise<void>;
  /** Whether a refresh token is on file now, read from storage rather than this module's memory (a pasted token can land without this module), and the integration's error while it has one. */
  connectionInfo: () => Promise<{ connected: boolean; channelTitle: string | null; problem: string | null }>;
} = {
  now: () => Date.now(),
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  schedule: (fn, ms) => {
    const t = armTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  },
  saveConnection: (refreshToken, channelTitle) => integrationManager.saveYouTubeConnection(refreshToken, channelTitle),
  clearConnection: () => integrationManager.setConfig("youtube", { refreshToken: "", channelTitle: "" }).then(() => undefined),
  connectionInfo: () => integrationManager.getYouTubeConnectionInfo(),
};

interface Attempt {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
  intervalMs: number;
  clientId: string;
  clientSecret: string;
}

let attempt: Attempt | null = null;
let lastError: string | null = null;
let pollCancel: (() => void) | null = null;

function stopPolling(): void {
  pollCancel?.();
  pollCancel = null;
}

/** Forget any attempt in flight and the last error. */
function reset(): void {
  stopPolling();
  attempt = null;
  lastError = null;
}

function schedulePoll(delayMs: number): void {
  stopPolling();
  pollCancel = youtubeConnectDeps.schedule(() => void doPoll(), delayMs);
}

/** Google's device/code error as an operator-actionable sentence; START step only (a wrong client TYPE shows up there). */
function describeStartError(body: { error?: string; error_description?: string }): string {
  if (body.error === "invalid_client" || body.error === "unauthorized_client") {
    return "This OAuth client cannot use the device flow. Create one of type TVs and Limited Input devices.";
  }
  return body.error_description || body.error || "Google did not explain the error";
}

export async function start(clientId: string, clientSecret: string): Promise<ConnectStatus> {
  reset();

  const res = await youtubeConnectDeps.fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, scope: SCOPE }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_url?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !body.device_code || !body.user_code) {
    const message = describeStartError(body);
    lastError = message;
    console.warn(`[youtube] connect: ${scrub(message)}`);
    return { status: "error", message };
  }

  const expiresInS = body.expires_in ?? 1800;
  const expiresAt = youtubeConnectDeps.now() + expiresInS * 1000;
  const intervalMs = Math.max(MIN_INTERVAL_S, body.interval ?? MIN_INTERVAL_S) * 1000;
  attempt = {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUrl: body.verification_url || "https://www.google.com/device",
    expiresAt,
    intervalMs,
    clientId,
    clientSecret,
  };
  console.log(
    `[youtube] connect: code issued, waiting at google.com/device (expires in ${scrub(String(Math.round(expiresInS / 60)))} min)`,
  );
  schedulePoll(attempt.intervalMs);
  return {
    status: "pending",
    userCode: attempt.userCode,
    verificationUrl: attempt.verificationUrl,
    expiresAt: attempt.expiresAt,
  };
}

function endWithError(message: string, logLine: string): void {
  attempt = null;
  lastError = message;
  console.warn(`[youtube] connect: ${scrub(logLine)}`);
}

/** A poll's attempt is stale once attempt !== a. */
async function finishSuccess(a: Attempt, accessToken: string, refreshToken: string): Promise<void> {
  let channelTitle: string | null;
  try {
    const res = await youtubeConnectDeps.fetch(CHANNELS_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`YouTube returned HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as {
      items?: { snippet?: { title?: string } }[];
    };
    channelTitle = body.items?.[0]?.snippet?.title ?? null;
  } catch (err) {
    channelTitle = null;
    console.warn(`[youtube] connect: channel name unavailable: ${scrubCause(errorMessage(err))}`);
  }

  if (attempt !== a) return; // cancelled or disconnected while fetching the channel title

  let checked: { ok: boolean; message?: string };
  try {
    checked = await youtubeConnectDeps.saveConnection(refreshToken, channelTitle ?? "");
  } catch (err) {
    if (attempt !== a) return; // cancelled or disconnected while saving
    const message = `The token could not be saved: ${replyText(errorMessage(err))}`;
    attempt = null;
    lastError = message;
    console.warn(`[youtube] connect: ${scrubCause(message)}`);
    return;
  }

  attempt = null;
  lastError = null;
  const who = channelTitle ?? "an unnamed channel";
  if (checked.ok) {
    console.log(`[youtube] connect: approved, refresh token stored for ${scrub(who)}`);
  } else {
    console.warn(
      `[youtube] connect: ${scrub(`approved and stored for ${who}, but the first check failed: ${checked.message ?? "no reason given"}`)}`,
    );
  }
}

async function doPoll(): Promise<void> {
  const a = attempt;
  if (!a) return;

  if (youtubeConnectDeps.now() >= a.expiresAt) {
    endWithError("The code expired; press Connect again", "code expired");
    return;
  }

  let body: {
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  try {
    const res = await youtubeConnectDeps.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: a.clientId,
        client_secret: a.clientSecret,
        device_code: a.deviceCode,
        grant_type: GRANT_TYPE,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = (await res.json().catch(() => ({}))) as typeof body;
  } catch {
    if (attempt !== a) return; // cancelled or disconnected while the request was in flight
    schedulePoll(a.intervalMs);
    return;
  }

  if (attempt !== a) return;

  if (body.access_token && body.refresh_token) {
    await finishSuccess(a, body.access_token, body.refresh_token);
    return;
  }

  switch (body.error) {
    case "authorization_pending":
      schedulePoll(a.intervalMs);
      return;
    case "slow_down":
      a.intervalMs += SLOW_DOWN_STEP_MS;
      schedulePoll(a.intervalMs);
      return;
    case "access_denied":
      endWithError("You declined the request in Google", "declined in Google");
      return;
    case "expired_token":
      endWithError("The code expired; press Connect again", "code expired");
      return;
    default: {
      const message = body.error_description || body.error || "Google did not explain the error";
      endWithError(message, message);
      return;
    }
  }
}

export async function status(): Promise<ConnectStatus> {
  if (attempt) {
    return {
      status: "pending",
      userCode: attempt.userCode,
      verificationUrl: attempt.verificationUrl,
      expiresAt: attempt.expiresAt,
    };
  }
  // Check storage first because a token can be pasted without going through the device flow.
  const info = await youtubeConnectDeps.connectionInfo();
  if (info.connected) {
    return { status: "connected", channelTitle: info.channelTitle, ...(info.problem ? { message: info.problem } : {}) };
  }
  if (lastError) return { status: "error", message: lastError };
  return { status: "idle" };
}

/** DELETE without `disconnect`: give up on a pending attempt; a no-op when none. */
export function cancel(): void {
  if (!attempt) {
    lastError = null;
    return;
  }
  reset();
  console.log("[youtube] connect: cancelled");
}

/** DELETE with `{ disconnect: true }`: clear the stored refresh token and channel title and stop the service, through setConfig. */
export async function disconnect(): Promise<void> {
  reset();
  await youtubeConnectDeps.clearConnection();
  console.log("[youtube] disconnected, refresh token cleared");
}

/** Test-only: resets the singleton attempt between test files. */
export const __resetForTests = reset;
