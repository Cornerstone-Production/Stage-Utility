// Pure: where the plan switcher's arrows go. They do not wrap.

/** Which board the editor is pointed at. `planId: null` = the type's default. */
export interface EditingTarget {
  serviceTypeId: string | null;
  planId: string | null;
}

/** One stop on the switcher. */
export interface SwitcherEntry {
  serviceTypeId: string;
  serviceTypeName: string;
  /** null = this service type's DEFAULT board. */
  planId: string | null;
  sortDate: string | null;
  dates: string | null;
  title: string;
}

export function sameTarget(a: EditingTarget, b: EditingTarget): boolean {
  return a.serviceTypeId === b.serviceTypeId && a.planId === b.planId;
}

/** The stop for a service type's default board. */
function defaultEntry(serviceTypeId: string, serviceTypeName: string): SwitcherEntry {
  return { serviceTypeId, serviceTypeName, planId: null, sortDate: null, dates: null, title: "Default" };
}

function planEntry(p: UpcomingPlan): SwitcherEntry {
  return {
    serviceTypeId: p.serviceTypeId,
    serviceTypeName: p.serviceTypeName,
    planId: p.planId,
    sortDate: p.sortDate,
    dates: p.dates,
    title: p.title,
  };
}

/** The name this list carries for a service type, or null. */
export function typeName(plans: UpcomingPlan[], serviceTypeId: string | null): string | null {
  if (!serviceTypeId) return null;
  return plans.find((p) => p.serviceTypeId === serviceTypeId)?.serviceTypeName ?? null;
}

/**
 * The stops the arrows walk, in order. `within-type`: the type's default, then its
 * plans by date. `upcoming`: every allowed type's plans by date, no defaults (they
 * are in the dropdown). Server order, not re-sorted.
 */
export function switcherSequence(
  plans: UpcomingPlan[],
  mode: PlanSwitcherMode,
  serviceTypeId: string | null,
): SwitcherEntry[] {
  if (mode === "upcoming") return plans.map(planEntry);
  if (!serviceTypeId) return [];
  const name = typeName(plans, serviceTypeId) ?? "";
  return [
    defaultEntry(serviceTypeId, name),
    ...plans.filter((p) => p.serviceTypeId === serviceTypeId).map(planEntry),
  ];
}

/** How many plans the "upcoming" dropdown offers before the defaults group. */
export const UPCOMING_DROPDOWN_LIMIT = 10;

/**
 * What the middle control's dropdown lists. In `upcoming`, a window of the
 * sequence centred on the current target (so it is always among the options and
 * earlier dates stay reachable), plus every type's default.
 */
export function switcherOptions(
  plans: UpcomingPlan[],
  mode: PlanSwitcherMode,
  current: EditingTarget,
): { plans: SwitcherEntry[]; defaults: SwitcherEntry[] } {
  const seq = switcherSequence(plans, mode, current.serviceTypeId);
  if (mode === "within-type") return { plans: seq, defaults: [] };

  const at = seq.findIndex((e) => sameTarget(e, current));
  const from = at === -1 ? 0 : Math.max(0, Math.min(at - Math.floor(UPCOMING_DROPDOWN_LIMIT / 2), seq.length - UPCOMING_DROPDOWN_LIMIT));
  const window = seq.slice(from, from + UPCOMING_DROPDOWN_LIMIT);

  // One default per service type the list carries, in the order the types first
  // appear — which is date order, so the type you are about to run is near the top.
  const seen = new Set<string>();
  const defaults: SwitcherEntry[] = [];
  for (const p of plans) {
    if (seen.has(p.serviceTypeId)) continue;
    seen.add(p.serviceTypeId);
    defaults.push(defaultEntry(p.serviceTypeId, p.serviceTypeName));
  }
  // The current target when it is a default: it must be selectable in its own
  // dropdown even if the plan list has no row for its type.
  if (current.planId === null && current.serviceTypeId && !seen.has(current.serviceTypeId)) {
    defaults.push(defaultEntry(current.serviceTypeId, ""));
  }
  return { plans: window, defaults };
}

/**
 * One step along the sequence. Null disables the arrow. A target off the sequence
 * sits just before its type's first plan.
 */
export function stepTarget(
  plans: UpcomingPlan[],
  mode: PlanSwitcherMode,
  current: EditingTarget,
  direction: -1 | 1,
): EditingTarget | null {
  const seq = switcherSequence(plans, mode, current.serviceTypeId);
  const at = seq.findIndex((e) => sameTarget(e, current));

  let next: number;
  if (at !== -1) {
    next = at + direction;
  } else {
    const firstOfType = seq.findIndex((e) => e.serviceTypeId === current.serviceTypeId);
    const base = firstOfType === -1 ? 0 : firstOfType;
    next = direction > 0 ? base : base - 1;
  }

  const entry = seq[next];
  if (next < 0 || !entry) return null;
  return { serviceTypeId: entry.serviceTypeId, planId: entry.planId };
}

/**
 * A target as one string, for a native `<select>` value.
 *
 * Both halves are percent-encoded before being joined, so a service type or plan
 * id containing the separator cannot be decoded back into a different target —
 * which would point a save at a board nobody chose.
 */
export function encodeTarget(t: EditingTarget): string {
  return `${encodeURIComponent(t.serviceTypeId ?? "")}|${encodeURIComponent(t.planId ?? "")}`;
}

export function decodeTarget(v: string): EditingTarget {
  const [type = "", plan = ""] = v.split("|");
  return {
    serviceTypeId: decodeURIComponent(type) || null,
    planId: decodeURIComponent(plan) || null,
  };
}
