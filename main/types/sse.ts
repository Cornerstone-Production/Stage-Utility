// The /api/events heartbeat is a named event because EventSource hides comments.
// That lets a page distinguish a quiet stream from a stalled one. Writing the
// heartbeat also reaps half-open clients.

/** How often the server writes a heartbeat to each open stream. */
export const SSE_HEARTBEAT_MS = 20_000;

/** The heartbeat's event name. Not a channel: no client subscribes to it, and every client is sent it. */
export const SSE_HEARTBEAT_EVENT = "sse:heartbeat";

/** The heartbeat as written to the stream. A named event with no data is never dispatched, so it carries `{}`. */
export const SSE_HEARTBEAT_FRAME = `event: ${SSE_HEARTBEAT_EVENT}\ndata: {}\n\n`;

/** How long a page may hear nothing on its stream before it takes it as down: two and a half heartbeats. */
export const SSE_SILENCE_MS = Math.round(SSE_HEARTBEAT_MS * 2.5);
