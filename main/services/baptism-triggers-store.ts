// Which plan items start the baptism timer's two phases.
//
// The two triggers need different mechanisms, because they differ in how stable
// they are week to week:
//
//   testimonies  a plan item named the same every time ("BAPTISM STORIES"), so a
//                keyword finds it with no weekly setup
//   baptisms     whichever song the baptisms happen during, which changes every
//                week — no keyword can ever find it, so it is picked per plan
//
// Bindings are stored against the plan id, so setting them on Saturday holds
// through Sunday. Plans that were never bound simply have no entry, and the timer
// stays manual for them, which is every ordinary weekend.

import type { BaptismTriggers } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asObject, checked, safeKeys } from "./restore-check.js";
import { assertSafeKey } from "./safe-key.js";

/** planId → which items start each phase. */
type File = Record<string, BaptismTriggers>;

/** POST /api/baptism/triggers through baptismTriggersStore.set: a plan id that
 *  is a safe key, and each item id coerced to text or null. */
const restoreCheck = checked((raw) => {
  const file = asObject(raw, "the baptism triggers");
  safeKeys(file, "the baptism triggers");
  const out: [string, BaptismTriggers][] = [];
  for (const [planId, entry] of Object.entries(file)) {
    const t = asObject(entry, `the triggers for plan ${planId}`);
    // What the route stores: each id when it is text, otherwise null, and no
    // entry at all for a plan with neither.
    const triggers = {
      testimonyItemId: typeof t.testimonyItemId === "string" ? t.testimonyItemId : null,
      baptismItemId: typeof t.baptismItemId === "string" ? t.baptismItemId : null,
    };
    if (triggers.testimonyItemId || triggers.baptismItemId) out.push([planId, triggers]);
  }
  return Object.fromEntries(out);
});

const store = new DataStore<File>("baptism-triggers.json", {}, "config", { restoreCheck });

export const baptismTriggersStore = {
  async all(): Promise<File> {
    const raw = await store.load();
    return raw && typeof raw === "object" ? raw : {};
  },

  async get(planId: string | null | undefined): Promise<BaptismTriggers | null> {
    if (!planId) return null;
    // planId arrives from a request: "constructor" or "toString" must not find
    // the object's own inherited members, only an entry that was stored.
    const all = await this.all();
    return Object.hasOwn(all, planId) ? all[planId] : null;
  },

  async set(planId: string, triggers: BaptismTriggers): Promise<void> {
    // planId arrives from a request; "__proto__" would write through to the
    // prototype rather than into the map.
    assertSafeKey(planId, "planId");
    // A copy, not the store's own object: changed in place, the store kept the
    // change when its save failed (what it puts back is that same object).
    await store.update((current) => {
      const all = { ...(current && typeof current === "object" ? current : {}) };
      // An entry with neither trigger set is the same as none — drop it rather than
      // accumulating an entry for every plan the panel was merely opened on.
      if (!triggers.testimonyItemId && !triggers.baptismItemId) delete all[planId];
      else all[planId] = triggers;
      return all;
    });
  },
};
