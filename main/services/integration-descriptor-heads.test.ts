// integration-descriptor-heads.test.ts — what integration-descriptor-fixture.test.ts
// leaves unpinned: the order the Settings page lists the integrations in, and
// each one's kind, label, docs page and inbound flag. The fixture compares the
// fields each descriptor declares; this compares the descriptor around them.

import assert from "node:assert/strict";
import { test } from "node:test";

const { INTEGRATION_DESCRIPTORS } = await import("./integration-manager.js");

// id | kind | label | docs | inbound | enabledByList. One per line, in listed order.
const HEADS = [
  "planning-center | lineup | Planning Center | planning-center |",
  "wireless | wireless | Wireless Gear | wireless |  | list",
  "companion | control | Bitfocus Companion | companion | inbound",
  "propresenter | control | ProPresenter | propresenter |",
  "prodcom | lineup | ProdCom | prodcom |",
  "smaart | control | Smaart (SPL) | smaart |",
  "obs | control | OBS Studio | obs |",
  "reaper | control | REAPER | reaper |",
  "pvp | control | ProVideoPlayer | provideoplayer |",
  "resi | control | Resi | resi |",
  "youtube | control | YouTube | youtube |",
  "video | control | Video feeds | video-feeds |",
  "osc | control | OSC | osc |  | list",
  "rosstalk | control | RossTalk (Carbonite / Ultrix) | rosstalk |  | list",
  "sensource | control | SenSource Vea | sensource |",
  "ross-tsl | control | Ross MultiViewer (TSL UMD) | ross-tsl |",
  "scores | control | Live scores | scores |",
];

test("the integrations are listed in this order, each with this kind, label, docs page and switch rule", () => {
  const got = INTEGRATION_DESCRIPTORS.map((d) => (`${d.id} | ${d.kind} | ${d.label} | ${d.docs} | ${d.inbound ? "inbound" : ""}` + (d.enabledByList ? " | list" : "")).trimEnd());
  assert.deepEqual(got, HEADS.map((h) => h.trimEnd()));
});

test("a descriptor carries nothing but id, kind, label, docs, inbound, enabledByList, description and its fields", () => {
  for (const d of INTEGRATION_DESCRIPTORS) {
    const extra = Object.keys(d).filter((k) => !["id", "kind", "label", "docs", "inbound", "enabledByList", "description", "configSchema"].includes(k));
    assert.deepEqual(extra, [], `${d.id} carries ${extra.join(", ")}`);
  }
});
