import { strict as assert } from "node:assert";
import { test } from "node:test";

import { SourceProgram } from "../../main/services/fixtures/ast-scan.js";
import { HYDRATED_CHANNELS } from "./api.js";

// The server pushes a snapshot of these channels the moment a stream connects.
// A client that subscribes later missed it, so api.ts caches the last payload and
// replays it — which only works if the two lists agree. Rather than trusting that
// by hand, read the server and compare.

const EVENT_STREAM = new SourceProgram(["main/services/event-stream.ts"]);

function serverHydratedChannels(): string[] {
  // Parsed, not grepped: a comment or a string naming `sseWrite(res, "x"` is not a
  // hydrate, and a call the formatter wrapped across lines still is one. A hydrate
  // the scan cannot see is the WORSE direction: the "everything hydrated is
  // replayed" check below then passes for that channel by never considering it.
  // Resolved by the type checker, so a call through another name for sseWrite is
  // one, and anything but a call (`const w = sseWrite`) is listed. A constant is
  // read through to its string; a channel it cannot read fails here rather than
  // going unseen.
  const { values, unresolved } = EVENT_STREAM.callArgs(EVENT_STREAM.topLevel("main/services/event-stream.ts", "sseWrite"), 1);
  assert.deepEqual(unresolved, [], "a hydrate passes a channel the scan cannot read");
  return values;
}

test("the scan finds exactly the channels the client expects to be hydrated", () => {
  // EXACT, not a floor. A floor with slack (`length >= 10`) cannot tell an
  // added hydrate plus a removed one from no change, and it would not have
  // caught an empty scan either — this pins the same set the two tests below
  // check by direction, so a silently-empty scan (which would make both of
  // those vacuous) fails here first.
  assert.deepStrictEqual(
    [...serverHydratedChannels()].sort(),
    [...HYDRATED_CHANNELS].sort(),
    "the server's hydrated channels and the client's HYDRATED_CHANNELS have drifted; " +
      "update whichever one is stale, deliberately",
  );
});

test("every channel the server hydrates is replayed to late subscribers", () => {
  const missing = serverHydratedChannels().filter((c) => !(HYDRATED_CHANNELS as readonly string[]).includes(c));
  assert.deepEqual(
    missing,
    [],
    `hydrated by the server but not replayed — a tab mounting later will miss it: ${missing.join(", ")}`,
  );
});

test("nothing is replayed that the server does not hydrate", () => {
  // A command channel replayed on subscribe would re-fire the command.
  const server = new Set(serverHydratedChannels());
  const extra = HYDRATED_CHANNELS.filter((c) => !server.has(c));
  assert.deepEqual(extra, [], `replayed but never hydrated: ${extra.join(", ")}`);
});

test("display:refresh is not replayed", () => {
  // The specific footgun: replaying it would reload every screen on a tab switch.
  assert.ok(!(HYDRATED_CHANNELS as readonly string[]).includes("display:refresh"));
});
