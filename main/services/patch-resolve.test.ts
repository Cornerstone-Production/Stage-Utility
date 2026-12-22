// A field an operator can type into, that the override diff does not know about,
// is a field whose edits are silently discarded.
//
// diffEndpoints builds a variant's (or a week's) overrides from CONTENT_FIELDS
// alone. `owner` was absent: typing an ownership band into a variant produced a
// diff of {}, the overrides were written empty, and the text vanished on the
// next render with no error. endpointsEqual reads the same list, so the /patch
// "what changed" highlight missed it too.
//
// The real guard here is the TYPE, below: identity + content must together
// account for every key of PatchEndpoint, so adding a field to the interface
// without classifying it fails the type check rather than waiting to be noticed
// by an operator whose work disappeared.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PatchEndpoint, PatchSheet } from "../types/patch.js";
import { CONTENT_FIELDS, diffEndpoints, endpointKey, endpointsEqual, mergeOverrides, resolvePatch, withoutDevice } from "./patch-resolve.js";

/** What identifies an endpoint rather than describing it. Never diffed. */
type IdentityField = "rackId" | "dir" | "index";

// ── The compile-time half ─────────────────────────────────────────────────────
// If PatchEndpoint gains a key that is in neither list, `Unclassified` stops
// being `never` and this assignment fails to compile.
type Unclassified = Exclude<keyof PatchEndpoint, (typeof CONTENT_FIELDS)[number] | IdentityField>;
const _everyFieldIsClassified: Unclassified extends never ? true : never = true;
void _everyFieldIsClassified;

const base = (over: Partial<PatchEndpoint> = {}): PatchEndpoint => ({
  rackId: "rack-1",
  dir: "in",
  index: 1,
  label: "Kick",
  ...over,
});

describe("patch override diffing", () => {
  it("records an owner edit", () => {
    // The exact regression: base has no owner, the operator types one in.
    const diff = diffEndpoints([base({ owner: "338 @ FOH" })], [base()]);
    const only = Object.values(diff)[0];
    assert.ok(only, "an owner edit must produce an override");
    assert.equal(only.owner, "338 @ FOH");
  });

  it("treats an owner change as a content change", () => {
    assert.equal(endpointsEqual(base({ owner: "A" }), base({ owner: "B" })), false);
    assert.equal(endpointsEqual(base({ owner: "A" }), base({ owner: "A" })), true);
  });

  it("still records an edit to every other content field", () => {
    // Field-by-field rather than a spot check, so a future removal from
    // CONTENT_FIELDS fails here and not in production.
    const samples: Partial<Record<(typeof CONTENT_FIELDS)[number], unknown>> = {
      label: "Snare",
      mic: "SM57",
      phantom: true,
      feedType: "wedge",
      consoleChannel: "12",
      path: [{ deviceId: "d1", connector: "1" }],
      unused: true,
      notes: "taped down",
      micSlotRef: "slot-2",
      pcoPosition: "Drums",
      owner: "338 @ FOH",
    };
    for (const field of CONTENT_FIELDS) {
      const diff = diffEndpoints([base({ [field]: samples[field] } as Partial<PatchEndpoint>)], [base({ label: undefined })]);
      const only = Object.values(diff)[0] ?? {};
      assert.ok(field in only, `an edit to "${field}" must survive the diff`);
    }
  });

  it("an unchanged endpoint diffs to nothing", () => {
    assert.deepEqual(diffEndpoints([base()], [base()]), {});
  });
});

describe("a malformed override", () => {
  // POST /api/patch refuses these shapes, but a patch.json written by an older version, or a
  // direct patchStore.save, can still hold an override that is null or text. mergeOverrides reads
  // through readOverrides, so /patch and a stage plots publish that resolves the sheet survive it.
  const base: PatchEndpoint[] = [{ rackId: "r1", dir: "in", index: 1, label: "Kick" } as PatchEndpoint];

  it("is skipped, and the overrides beside it still apply", () => {
    const merged = mergeOverrides(base, { "r1:in:2": null, "r1:in:3": "text", "r1:in:1": { label: "Kick In" } } as never);
    assert.deepEqual(merged.map((e) => [endpointKey(e), e.label]), [["r1:in:1", "Kick In"]]);
  });

  it("an overrides set that is not an object leaves the endpoints as they are, through resolvePatch too", () => {
    assert.deepEqual(mergeOverrides(base, null as never), base);
    const sheet = {
      id: "s", name: "S", kind: "dante", devices: [], endpoints: base,
      variants: [{ id: "v", name: "V", overrides: null }],
      assignments: { byServiceType: { st: "v" }, byPlan: { p: { variantId: "v", tweaks: { "r1:in:9": null } } } },
    } as unknown as PatchSheet;
    assert.deepEqual(resolvePatch(sheet, { serviceTypeId: "st", planId: "p" }).endpoints, base);
  });
});

describe("withoutDevice", () => {
  const hop = (deviceId: string) => ({ deviceId, connector: "1" });
  const sheet = (): PatchSheet => ({
    id: "s", name: "S", kind: "analog",
    devices: [],
    endpoints: [
      { rackId: "r1", dir: "in", index: 1, path: [hop("sn"), hop("pk")] },
      { rackId: "r1", dir: "in", index: 2, path: [hop("pk")] },
      { rackId: "r2", dir: "in", index: 1, label: "Other rack" },
    ],
    variants: [{ id: "v", name: "V", overrides: { "r1:in:1": { rackId: "r1", dir: "in", index: 1, path: [hop("sn")] }, "r2:in:1": { rackId: "r2", dir: "in", index: 1, path: [hop("sn"), hop("pk")] } } }],
    assignments: {
      byServiceType: {},
      byPlan: {
        p1: { variantId: "v", tweaks: { "r1:in:2": { rackId: "r1", dir: "in", index: 2, label: "Tweak" }, "r2:in:1": { rackId: "r2", dir: "in", index: 1, path: [hop("sn")] } } },
        p2: { tweaks: { "r1:in:1": { rackId: "r1", dir: "in", index: 1, label: "Gone with the rack" } } },
      },
    },
  });
  const hopsOf = (s: PatchSheet): string[] => [
    ...s.endpoints.flatMap((e) => e.path ?? []),
    ...s.variants.flatMap((v) => Object.values(v.overrides).flatMap((o) => o.path ?? [])),
    ...Object.values(s.assignments.byPlan).flatMap((p) => Object.values(p.tweaks ?? {}).flatMap((o) => o.path ?? [])),
  ].map((h) => h.deviceId);

  it("a stage device: every hop through it goes, from the default patch, the variants and the weeks, and no endpoint does", () => {
    const out = withoutDevice(sheet(), "sn");
    assert.deepEqual(hopsOf(out.sheet).filter((d) => d === "sn"), []);
    assert.equal(out.endpoints, 0);
    assert.equal(out.hops, 4);
    assert.deepEqual([out.variants, out.plans], [1, 1], "the variant and the one plan whose tweaks held a hop through it");
    assert.equal(out.sheet.endpoints.length, 3);
    assert.deepEqual(hopsOf(out.sheet), ["pk", "pk", "pk"], "the hops through the other device stay");
  });

  it("a rack: its endpoints go from the default patch, every variant and every week, and the other rack is untouched", () => {
    const out = withoutDevice(sheet(), "r1");
    assert.deepEqual(out.sheet.endpoints.map(endpointKey), ["r2:in:1"]);
    assert.equal(out.endpoints, 2);
    assert.deepEqual([out.variants, out.plans], [1, 2], "each changed variant and plan counted once, not each override");
    assert.deepEqual(Object.keys(out.sheet.variants[0]!.overrides), ["r2:in:1"]);
    assert.deepEqual(Object.keys(out.sheet.assignments.byPlan.p1!.tweaks!), ["r2:in:1"]);
    assert.equal(out.sheet.assignments.byPlan.p1!.variantId, "v", "a plan's variant stays");
    assert.equal("p2" in out.sheet.assignments.byPlan, false, "a plan left with nothing is dropped");
  });

  it("a device nothing refers to changes nothing", () => {
    const out = withoutDevice(sheet(), "nobody");
    assert.deepEqual(out.sheet, sheet());
    assert.deepEqual([out.endpoints, out.hops, out.variants, out.plans], [0, 0, 0, 0]);
  });
});
