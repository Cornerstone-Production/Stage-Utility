// broadcaster.ts — Transport-agnostic broadcast hub.
//
// Services call broadcast(channel, payload) to push state to all connected
// clients.  remote-server.ts registers an SSE push as a listener at startup.
// Multiple listeners are supported should other transports be added later.

// `serialized` (optional) is a caller-provided JSON string of `payload`. When the
// caller already stringified the payload (e.g. for a dedupe check), it passes it
// through so the SSE fan-out can reuse it instead of re-serializing — avoids a
// second stringify of large payloads like the full StageState (base64 branding).
import { scrubError } from "./scrub.js";

type BroadcastListener = (channel: string, payload: unknown, serialized?: string) => void;

const listeners: BroadcastListener[] = [];

/** Register a listener that will be called for every broadcast. */
export function addBroadcastListener(cb: BroadcastListener): void {
  listeners.push(cb);
}

/** Broadcast a message to all registered listeners. */
export function broadcast(channel: string, payload: unknown, serialized?: string): void {
  for (const cb of listeners) {
    try {
      cb(channel, payload, serialized);
    } catch (err) {
      console.error(`[broadcaster] listener error on channel "${channel}":`, scrubError(err));
    }
  }
}

// Lets a producer skip work when nothing is listening to its channel. The transport
// (remote-server) registers the real check over its connected clients; until then we
// assume "watched" so producers never wrongly idle (tests / before server start).
let subscriberCheck: ((channel: string) => boolean) | null = null;
export function setSubscriberCheck(fn: (channel: string) => boolean): void {
  subscriberCheck = fn;
}
/** True if any connected client is subscribed to (or unfiltered on) this channel. */
export function channelHasSubscribers(channel: string): boolean {
  return subscriberCheck ? subscriberCheck(channel) : true;
}

/**
 * Clients that NAMED a channel in their reported filter — not merely clients
 * that have not reported one yet, which `channelHasSubscribers` counts as
 * wanting everything.
 *
 * For a producer whose work lands on somebody else's equipment: probing a
 * camera because a display happened to connect, or because curl or a
 * Home Assistant client has no filter at all, is traffic nobody asked for.
 * Registered by remote-server.ts at load. With no transport registered nobody
 * has named anything, so this is false — the opposite default to the boolean
 * above, deliberately.
 */
let namedSubscriberCheck: ((channel: string) => boolean) | null = null;
export function setNamedSubscriberCheck(fn: (channel: string) => boolean): void {
  namedSubscriberCheck = fn;
}
export function channelNamedByClient(channel: string): boolean {
  return namedSubscriberCheck ? namedSubscriberCheck(channel) : false;
}

/**
 * HOW MANY clients want a channel, for a producer that says so in the log.
 *
 * Beside the boolean rather than replacing it. Every producer in this app asks
 * "is anybody watching" on a hot path and none of them care how many; the count
 * exists so one log line can read "for 2 subscriber(s)" instead of "for
 * somebody". Defaults to 1 when the transport has not registered — the same
 * "assume watched" fallback the boolean has, said as a number.
 */
let subscriberCounter: ((channel: string) => number) | null = null;
export function setSubscriberCount(fn: (channel: string) => number): void {
  subscriberCounter = fn;
}
export function channelSubscriberCount(channel: string): number {
  if (subscriberCounter) return subscriberCounter(channel);
  return channelHasSubscribers(channel) ? 1 : 0;
}

/**
 * Somebody subscribed, unsubscribed or disconnected.
 *
 * A producer that must run NO TIMER with nobody listening cannot poll the
 * subscriber check to find out — polling to discover that nothing should be
 * polled is the timer it was trying not to have. The transport calls
 * `subscriptionsChanged` whenever its set of clients or their filters moves,
 * and a producer starts or stops itself from there. See cue-live.ts.
 */
/**
 * A client's connection closed (an event stream ended, or a poll client
 * expired): its cid, and which connection it was (the identity connectionOf
 * handed out). For state a page holds only while connected: a Q-SYS momentary
 * pressed on that connection is released (qsys-leases.ts). A cid outlives its
 * connections, so a listener matches the connection, not the cid alone.
 */
const streamClosedListeners: ((cid: string, connection: object) => void)[] = [];
export function addStreamClosedListener(cb: (cid: string, connection: object) => void): void {
  streamClosedListeners.push(cb);
}
export function streamClosed(cid: string, connection: object): void {
  for (const cb of streamClosedListeners) {
    try {
      cb(cid, connection);
    } catch (err) {
      console.error("[broadcaster] stream-closed listener error:", scrubError(err));
    }
  }
}

/** The transport's answer to "which connection carries this cid now". */
let connectionLookup: (cid: string) => object | null = () => null;
export function setConnectionLookup(fn: (cid: string) => object | null): void {
  connectionLookup = fn;
}
/** The newest open connection carrying `cid` (a stream, or a poll client), or null. Its identity is what streamClosed later names. */
export function connectionOf(cid: string): object | null {
  return connectionLookup(cid);
}

const subscriptionListeners: (() => void)[] = [];
export function addSubscriptionListener(cb: () => void): void {
  subscriptionListeners.push(cb);
}
export function subscriptionsChanged(): void {
  for (const cb of subscriptionListeners) {
    try {
      cb();
    } catch (err) {
      console.error("[broadcaster] subscription listener error:", scrubError(err));
    }
  }
}

/**
 * In-process consumers, keyed by channel.
 *
 * `channelHasSubscribers` can only see BROWSERS. The automation engine is not
 * one — it listens on this bus inside the process — so gating a broadcast, or a
 * poll cadence, on the subscriber check alone silently disabled every rule that
 * read the channel. An SPL threshold rule fired only while somebody happened to
 * have a meter open, which on an unattended appliance is never, and the operator
 * saw an enabled rule that had simply never run with no error anywhere.
 *
 * Keyed by channel rather than held per service because the producers are not
 * one kind of object: StatusIntegration, stage-controller and prodcom-service
 * all gate on the same question, and three copies of the list is three chances
 * to fix two of them.
 */
const demandSources = new Map<string, (() => boolean)[]>();

/**
 * Register a consumer that needs `channel` produced even with no browser
 * attached. A callback rather than an import because the consumer is the side
 * that imports the producer.
 */
export function addChannelDemandSource(channel: string, wantsBroadcast: () => boolean): void {
  const existing = demandSources.get(channel);
  if (existing) existing.push(wantsBroadcast);
  else demandSources.set(channel, [wantsBroadcast]);
}

/** How many in-process consumers have registered for a channel. For tests: an
 *  unregistered consumer is invisible in behaviour until the day it matters. */
export function channelDemandSourceCount(channel: string): number {
  return demandSources.get(channel)?.length ?? 0;
}

/** Is anything — a browser or an in-process consumer — actually using this? */
export function channelInDemand(channel: string): boolean {
  if (channelHasSubscribers(channel)) return true;
  return (demandSources.get(channel) ?? []).some((wants) => wants());
}
