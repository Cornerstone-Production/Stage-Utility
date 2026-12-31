import { useEffect } from "react";

import { useServiceTypes } from "../../app/queries";
import { useFailedReads } from "../../lib/use-failed-reads";
import { pcoConnected, useStageState } from "../../main/use-stage-state";
import { ErrorNote, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui";
import { plural } from "@main/services/plural";
import { EYEBROW } from "./patch-device-manager";
import { goneTypes, inactiveTypes } from "./pco-options";

const WA_ROW = "flex items-center justify-between gap-2 border-t border-line py-1.5 text-caption1";
const WA_SELECT = "h-6 max-w-[9.5rem] shrink-0 px-2";

/**
 * Weekly assignment — pick a standing variant per PCO service type. The resolved
 * week patch (default → service-type variant → per-plan override → week tweaks) is
 * what the /patch volunteer view shows.
 */
export function PatchWeekly({
  variants,
  assignments,
  plan,
  onChange,
}: {
  variants: PatchVariant[];
  assignments: PatchAssignments;
  plan: { serviceTypeId: string | null; planId: string | null; planTitle: string | null } | null;
  /** An updater, run on the assignments as they are when it applies: two changes before a re-render both land. */
  onChange: (change: (prev: PatchAssignments) => PatchAssignments) => void;
}) {
  const stage = useStageState();
  // Only offer the service types enabled on the Plan tab (allowedServiceTypeIds).
  // Empty list = "all active", matching the Plan section's own filter.
  const allowed = stage.state?.allowedServiceTypeIds ?? [];
  // The service types come from Planning Center, so they are asked for only
  // once it is connected, and until then the panel says to connect it (see
  // pcoConnected).
  const pcoConfigured = pcoConnected(stage.state, stage.error);
  // The shared query: the app refreshes it when Planning Center connects again, which is what an account change is.
  const typesRead = useServiceTypes(stage.state ?? undefined, pcoConfigured === true);
  const types = typesRead.data ?? null;
  // A failed filter read is not "the Plan tab enables every type": said here on this panel's tag,
  // and taken back when a state arrives.
  const { failed, fail, clear } = useFailedReads<"allowed">("patch");
  useEffect(() => {
    if (stage.state) clear("allowed");
    else if (stage.error) fail("allowed", "which service types the Plan tab enables", stage.error);
  }, [stage.state, stage.error, fail, clear]);
  // Only a list that has landed says a type is gone: not one being read again, or kept from a read that failed.
  const listed = typesRead.isFetching || typesRead.isError ? null : types;
  const visibleTypes = !types ? [] : allowed.length === 0 ? types : types.filter((t) => allowed.includes(t.id));
  // An assigned type that is switched off on the Plan tab, or that Planning Center no longer lists, keeps a row, so it can be cleared.
  const assigned = Object.keys(assignments.byServiceType);
  const rows = [...visibleTypes, ...inactiveTypes(assigned, types ?? [], allowed), ...goneTypes(assigned, listed)];

  function setStanding(stId: string, variantId: string) {
    onChange((a) => {
      const byServiceType = { ...a.byServiceType };
      if (variantId) byServiceType[stId] = variantId;
      else delete byServiceType[stId];
      return { ...a, byServiceType };
    });
  }

  // Per-plan override: set/clear the variant for this specific plan (keeps any
  // week tweaks already stored under it). Empty = fall back to the service-type.
  function setPlanVariant(planId: string, variantId: string) {
    onChange((a) => {
      const byPlan = { ...a.byPlan };
      const entry = { ...(byPlan[planId] ?? {}) };
      if (variantId) entry.variantId = variantId;
      else delete entry.variantId;
      if (Object.keys(entry).length) byPlan[planId] = entry;
      else delete byPlan[planId];
      return { ...a, byPlan };
    });
  }

  const standingForPlan = plan?.serviceTypeId ? assignments.byServiceType[plan.serviceTypeId] : undefined;
  const planEntry = plan?.planId ? assignments.byPlan[plan.planId] : undefined;
  return (
    <section aria-label="Weekly assignment" className="rounded-xl border border-line bg-surface px-3.5 py-3">
      <div className={`mb-1.5 ${EYEBROW}`}>Weekly assignment</div>
      {failed.has("allowed") && types && types.length > 0 && (
        // The unfiltered list is still the useful thing to show: every
        // assignment in it is real, there are just more rows than the Plan
        // tab would offer.
        <ErrorNote className="mb-1.5">Couldn't load which service types the Plan tab enables, so all of them are listed.</ErrorNote>
      )}
      {pcoConfigured === false ? (
        <p className="border-t border-line pt-2 text-footnote text-fg-subtle">Connect Planning Center to assign a standing patch per service type.</p>
      ) : typesRead.isError && !types ? (
        <ErrorNote>Couldn't load the service types.</ErrorNote>
      ) : !types ? (
        <p className="border-t border-line pt-2 text-footnote text-fg-subtle">Loading service types…</p>
      ) : rows.length === 0 ? (
        <p className="border-t border-line pt-2 text-footnote text-fg-subtle">No service types to assign.</p>
      ) : (
        rows.map((t) => (
          <div key={t.id} className={WA_ROW}>
            <span className="min-w-0 text-fg">{t.name}</span>
            <Select value={assignments.byServiceType[t.id] ?? ""} onValueChange={(v) => setStanding(t.id, v)}>
              <SelectTrigger className={WA_SELECT}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="">Default patch</SelectItem>
                {variants.map((v) => (
                  <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))
      )}
      {plan?.planId && (
        <div className="border-t border-line py-1.5">
          {/* Stacked: the plan's title is long and would otherwise wrap to four
              lines beside its select. */}
          <div className="flex flex-col gap-1 text-caption1">
            <span className="min-w-0 font-medium text-fg">This week{plan.planTitle ? ` · ${plan.planTitle}` : ""}</span>
            {/* A file saved before deleting a variant cleared its plans' overrides can still name
                one that is gone. The Select keeps that id visible rather than reading as "Use standing". */}
            <Select value={planEntry?.variantId ?? ""} onValueChange={(v) => setPlanVariant(plan.planId!, v)}>
              <SelectTrigger className="h-6 w-full px-2"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="">Use standing{standingForPlan ? ` — ${variants.find((v) => v.id === standingForPlan)?.name ?? "variant"}` : " — Default"}</SelectItem>
                {variants.map((v) => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {planEntry?.tweaks && Object.keys(planEntry.tweaks).length > 0 && (
            <p className="mt-1 text-caption2 text-fg-subtle">{plural(Object.keys(planEntry.tweaks).length, "one-off tweak")} this week — edit via the “This week” target above the table.</p>
          )}
        </div>
      )}
      <p className="mt-1.5 text-caption2 text-fg-subtle">Each service type falls back to the Default patch unless a variant is assigned; a specific week can override that.</p>
    </section>
  );
}
