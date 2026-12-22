// Patch resolution: layer variant overlays + per-week tweaks over the default
// endpoint patch, and flag which endpoints differ from the default.
//
// In main/ so the export and the editor resolve with one copy. Pure: no I/O, no React.
// Consumed by the variant editor, the /patch volunteer view, and patch-export.ts.

import type { PatchEndpoint, PatchSheet } from "../types/stage.js";
import { readOverrides } from "./patch-shape.js";

export function endpointKey(e: { rackId: string; dir: "in" | "out"; index: number }): string {
  return `${e.rackId}:${e.dir}:${e.index}`;
}

// Every operator-editable field (identity rackId/dir/index excluded). diffEndpoints
// and endpointsEqual read only these, and patch-resolve.test.ts checks the list
// covers the type: a field missing here is dropped on save.
export const CONTENT_FIELDS = ["label", "mic", "phantom", "feedType", "consoleChannel", "path", "unused", "notes", "micSlotRef", "pcoPosition", "owner"] as const;

/** Empty-ish (null/undefined/"") values compare equal so "" vs undefined isn't a diff. */
function eq(a: unknown, b: unknown): boolean {
  const empty = (v: unknown) => v === undefined || v === null || v === "" || v === false;
  if (empty(a) && empty(b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  return a === b;
}

/** True when two endpoints have identical content (ignoring identity fields). */
export function endpointsEqual(a: PatchEndpoint, b: PatchEndpoint): boolean {
  return CONTENT_FIELDS.every((f) => eq((a as unknown as Record<string, unknown>)[f], (b as unknown as Record<string, unknown>)[f]));
}

/**
 * Apply a set of overrides (keyed by endpointKey) onto a base endpoint list. Read through
 * patch-shape.ts's readOverrides, the rule a saved and a loaded sheet are held to: one that is
 * not an object (null, text, a list) is left out rather than spread.
 */
export function mergeOverrides(base: PatchEndpoint[], overrides: Record<string, Partial<PatchEndpoint>>): PatchEndpoint[] {
  const map = new Map<string, PatchEndpoint>(base.map((e) => [endpointKey(e), { ...e }]));
  for (const [k, ov] of Object.entries(readOverrides(overrides))) {
    const cur = map.get(k);
    if (cur) map.set(k, { ...cur, ...ov });
    else if (ov.rackId && ov.dir && typeof ov.index === "number") map.set(k, { rackId: ov.rackId, dir: ov.dir, index: ov.index, ...ov });
  }
  return Array.from(map.values());
}

/** Diff an edited endpoint list against the default → minimal overrides (only the
 *  changed content fields, plus identity so each override is self-contained). */
export function diffEndpoints(next: PatchEndpoint[], base: PatchEndpoint[]): Record<string, Partial<PatchEndpoint>> {
  const baseByKey = new Map(base.map((e) => [endpointKey(e), e] as const));
  const out: Record<string, Partial<PatchEndpoint>> = {};
  for (const e of next) {
    const k = endpointKey(e);
    const b = baseByKey.get(k);
    const changed: Record<string, unknown> = {};
    for (const f of CONTENT_FIELDS) {
      if (!eq((b as unknown as Record<string, unknown> | undefined)?.[f], (e as unknown as Record<string, unknown>)[f])) changed[f] = (e as unknown as Record<string, unknown>)[f];
    }
    if (Object.keys(changed).length) out[k] = { rackId: e.rackId, dir: e.dir, index: e.index, ...changed } as Partial<PatchEndpoint>;
  }
  return out;
}

/**
 * A sheet with a device's endpoints and every hop through it taken out, wherever they are: the default
 * patch, each variant's overrides and each plan's one-off tweaks. Removing only the device would leave
 * endpoints on a rack that is gone and hops naming an id that matches nothing. `endpoints` counts the
 * default patch's endpoints removed, `hops` the hops removed from the endpoints that stay. The device
 * itself is left to the caller, which has already decided to remove it. `variants` and `plans` count
 * the variants and the plans (by their tweaks) that had something taken out, not those that merely exist.
 */
export function withoutDevice(sheet: PatchSheet, deviceId: string): { sheet: PatchSheet; endpoints: number; hops: number; variants: number; plans: number } {
  let hops = 0;
  const stripHops = <T extends Partial<PatchEndpoint>>(e: T): T => {
    if (!Array.isArray(e.path)) return e;
    const path = e.path.filter((h) => h.deviceId !== deviceId);
    hops += e.path.length - path.length;
    return path.length === e.path.length ? e : { ...e, path };
  };
  /** The overrides without the device, and whether anything came out of them. */
  const overrides = (ov: Record<string, Partial<PatchEndpoint>>) => {
    const before = hops;
    const all = Object.entries(readOverrides(ov));
    const kept = all.filter(([, o]) => o.rackId !== deviceId).map(([k, o]) => [k, stripHops(o)] as const);
    return { kept: Object.fromEntries(kept), changed: kept.length < all.length || hops > before };
  };
  let variantsChanged = 0;
  let plansChanged = 0;
  const stay = sheet.endpoints.filter((e) => e.rackId !== deviceId);
  const byPlan: PatchSheet["assignments"]["byPlan"] = {};
  for (const [planId, entry] of Object.entries(sheet.assignments.byPlan)) {
    const { tweaks, ...rest } = entry;
    const { kept, changed } = tweaks ? overrides(tweaks) : { kept: {}, changed: false };
    if (changed) plansChanged++;
    const next: PatchSheet["assignments"]["byPlan"][string] = Object.keys(kept).length ? { ...rest, tweaks: kept } : rest;
    if (Object.keys(next).length) byPlan[planId] = next;
  }
  const out: PatchSheet = {
    ...sheet,
    endpoints: stay.map(stripHops),
    variants: sheet.variants.map((v) => {
      const { kept, changed } = overrides(v.overrides);
      if (changed) variantsChanged++;
      return { ...v, overrides: kept };
    }),
    assignments: { ...sheet.assignments, byPlan },
  };
  return { sheet: out, endpoints: sheet.endpoints.length - stay.length, hops, variants: variantsChanged, plans: plansChanged };
}

export interface ResolvedPatch {
  endpoints: PatchEndpoint[];
  /** endpointKeys that differ from the default (drives the "what changed" highlight). */
  changed: Set<string>;
  variantId: string | null;
  variantName: string | null;
}

/** Resolve the effective patch for a service type / plan, for ONE sheet:
 *  default → service-type standing variant → per-plan variant → per-plan week tweaks. */
export function resolvePatch(sheet: PatchSheet, ctx: { serviceTypeId?: string | null; planId?: string | null }): ResolvedPatch {
  const base = sheet.endpoints;
  const planEntry = ctx.planId ? sheet.assignments.byPlan[ctx.planId] : undefined;
  const variantId = planEntry?.variantId ?? (ctx.serviceTypeId ? sheet.assignments.byServiceType[ctx.serviceTypeId] : undefined) ?? null;
  const variant = variantId ? sheet.variants.find((v) => v.id === variantId) ?? null : null;
  const tweaks = planEntry?.tweaks ?? {};

  let endpoints = base;
  if (variant) endpoints = mergeOverrides(endpoints, variant.overrides);
  if (Object.keys(tweaks).length) endpoints = mergeOverrides(endpoints, tweaks);

  const baseByKey = new Map(base.map((e) => [endpointKey(e), e] as const));
  const changed = new Set<string>();
  for (const e of endpoints) {
    const b = baseByKey.get(endpointKey(e));
    if (!b || !endpointsEqual(b, e)) changed.add(endpointKey(e));
  }
  return { endpoints, changed, variantId: variant?.id ?? null, variantName: variant?.name ?? null };
}
