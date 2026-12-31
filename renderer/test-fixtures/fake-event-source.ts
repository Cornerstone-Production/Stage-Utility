// fake-event-source.ts — the fake SSE EventSource a renderer test that stubs a
// live push starts from, whether it delivers one or only needs code that opens a
// stream not to throw. It has the real interface (addEventListener,
// removeEventListener, close, readyState and the CONNECTING / OPEN / CLOSED
// constants api.ts reads off the global), and it keeps a record of everything done
// to it, in order, so a test reads what it needs and the base never filters.
//
//   (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
//   …
//   FakeEventSource.last!.push("baptism:state", { … });
//
// What it keeps, across every stream a file's code opens:
//   FakeEventSource.instances   every stream constructed, oldest first
//   FakeEventSource.last        the newest of them
//   FakeEventSource.events      every construction, open, close, listener added or
//                               removed, and message pushed, in the order it happened
//                               (each says which stream, by its place in `instances`)
//
// A closed stream delivers nothing, as in the browser, and keeps its listeners: a
// test can read who was still wired up after the close, and `open()` brings it back
// to reconnect. A message pushed at a closed stream is still in `events`, marked as
// not delivered, so a test can tell "nothing was sent" from "it was sent and the
// stream was shut".
//
// TEST-ONLY: no `.test.` in the filename on purpose, so `npm test`'s glob does
// not pick this up as a (zero-test) suite of its own. Imports nothing from
// Testing Library or anything else that binds to `document` at import time —
// see alerts.ts's own header comment for why that matters here too.

type Handler = (e: MessageEvent) => void;

/** One thing done to a stream. `stream` is its index in `FakeEventSource.instances`. */
export type StreamEvent =
  | { type: "construct"; stream: number; url: string }
  | { type: "open"; stream: number }
  | { type: "close"; stream: number }
  | { type: "listen"; stream: number; channel: string }
  | { type: "unlisten"; stream: number; channel: string }
  | { type: "message"; stream: number; channel: string; payload: unknown; delivered: number };

/** A `StreamEvent` before the stream it happened to is added. */
type Done = StreamEvent extends infer E ? (E extends StreamEvent ? Omit<E, "stream"> : never) : never;

export class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static last: FakeEventSource | null = null;
  static instances: FakeEventSource[] = [];
  static events: StreamEvent[] = [];

  /** Forget every stream and everything recorded, for a file that starts each test clean. */
  static reset(): void {
    FakeEventSource.last = null;
    FakeEventSource.instances = [];
    FakeEventSource.events = [];
  }

  readyState: number = FakeEventSource.OPEN;
  readonly url: string;
  /** This stream's place in `FakeEventSource.instances`. */
  readonly index: number;
  private readonly listeners = new Map<string, Set<Handler>>();
  onopen: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;

  constructor(url: string | URL = "") {
    this.url = String(url);
    this.index = FakeEventSource.instances.length;
    FakeEventSource.instances.push(this);
    FakeEventSource.last = this;
    this.record({ type: "construct", url: this.url });
  }

  private record(event: Done): void {
    FakeEventSource.events.push({ ...event, stream: this.index } as StreamEvent);
  }

  addEventListener(name: string, fn: Handler): void {
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, (set = new Set()));
    set.add(fn);
    this.record({ type: "listen", channel: name });
  }

  removeEventListener(name: string, fn: Handler): void {
    this.listeners.get(name)?.delete(fn);
    this.record({ type: "unlisten", channel: name });
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.record({ type: "close" });
  }

  /** How many handlers are wired to a channel right now, open or closed. */
  listenerCount(channel: string): number {
    return this.listeners.get(channel)?.size ?? 0;
  }

  /** The channels with a handler wired right now, sorted. */
  channels(): string[] {
    return [...this.listeners].filter(([, set]) => set.size > 0).map(([name]) => name).sort();
  }

  /** The stream connects, as the browser reports it to `onopen`. On a closed one it reconnects. */
  open(): void {
    this.readyState = FakeEventSource.OPEN;
    this.record({ type: "open" });
    this.onopen?.();
  }

  /** The stream drops and the browser retries by itself, as it reports to `onerror`. */
  drop(): void {
    if (this.readyState !== FakeEventSource.CLOSED) this.readyState = FakeEventSource.CONNECTING;
    this.onerror?.({});
  }

  /** The server sends a frame on a channel. A closed stream is not delivered to. */
  push(channel: string, payload: unknown): void {
    let delivered = 0;
    if (this.readyState !== FakeEventSource.CLOSED) {
      for (const fn of [...(this.listeners.get(channel) ?? [])]) {
        fn({ data: JSON.stringify(payload) } as MessageEvent);
        delivered++;
      }
    }
    this.record({ type: "message", channel, payload, delivered });
  }
}
