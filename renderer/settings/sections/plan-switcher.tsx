// ‹ name ▾ › — which board the editor is editing.
//
// It moves the EDITOR. It never changes which plan the screens follow; that is
// the Plan page's job and nothing here writes it. The badge says which of the two
// you are looking at: `live` while the editor is on the plan the machine is
// following, `editing` while it is anywhere else.
//
// One component, in the Mic slots page's top bar. The target it reads and writes
// lives in editing-target.ts, so anything else that needs the plan being edited
// agrees with it without owning it.

import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useQuery } from "@tanstack/react-query";

import { PUBLISH_UPCOMING_DAYS } from "@main/types/servicecue-publish";
import { Button, Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "../../components/ui";
import { invoke as ipc } from "../../lib/api";
import { useStageState } from "../../main/use-stage-state";
import { appZoneOf } from "../../lib/app-zone";
import { useEditingTarget } from "./editing-target";
import { planLabel } from "./plan-date-label";
import {
  decodeTarget,
  encodeTarget,
  stepTarget,
  switcherOptions,
  typeName,
  type EditingTarget,
  type SwitcherEntry,
} from "./plan-switcher-step";

/**
 * How far ahead the switcher looks. Two months covers anything planned. It is the
 * number the public ServiceCue page's plan list is published for, so the two cannot
 * differ: a switcher that asked for another would find nothing there.
 */
const UPCOMING_DAYS = PUBLISH_UPCOMING_DAYS;

/** The query the list is read under, with the number of days after it. */
export const UPCOMING_PLANS_QUERY = "plans:upcoming";

/**
 * The list the arrows walk.
 *
 * `staleTime` matches the server's own cache, so a switcher mounted three times
 * while an operator moves between editors does not re-ask for a list the server
 * would answer from memory anyway.
 */
export function useUpcomingPlans({ enabled = true, refetchMs }: { enabled?: boolean; refetchMs?: number } = {}) {
  const { data, error, dataUpdatedAt, errorUpdatedAt } = useQuery({
    queryKey: [UPCOMING_PLANS_QUERY, UPCOMING_DAYS],
    queryFn: () => ipc<UpcomingPlansDTO>("plans:upcoming", { days: UPCOMING_DAYS }),
    staleTime: 5 * 60 * 1000,
    // Off while Planning Center is not connected: the list would only come back
    // empty or unavailable, which is a state, not something to ask for.
    enabled,
    // A page that shows whether Planning Center can be read asks again while
    // it is open (/stageplots). The server answers from its own five-minute
    // cache, so this costs Planning Center nothing until that runs out, or
    // one read per thirty seconds while Planning Center is down.
    ...(refetchMs ? { refetchInterval: refetchMs } : {}),
  });
  return {
    plans: data?.plans ?? [],
    unavailable: data?.unavailable ?? null,
    /** When the last answer landed, ms; moves on every answer, even one equal
     *  to the last. 0 before the first. */
    readAt: dataUpdatedAt,
    /** When the last read failed, ms; 0 before any did. */
    errorAt: errorUpdatedAt,
    /** Undefined until the first answer lands; the arrows stay inert until then. */
    loaded: data !== undefined,
    /** The read itself failed (as opposed to `unavailable`, which is a 200 saying
     *  Planning Center could not be reached). Null while it has not failed. */
    error: error ?? null,
  };
}

/** "Wed Sep 10 · Youth Night", or "Youth Night default". */
function entryLabel(entry: SwitcherEntry, timeZone: string, withType: boolean): string {
  if (entry.planId === null) {
    return entry.serviceTypeName ? `${entry.serviceTypeName} default` : "Default";
  }
  const date = planLabel(entry.sortDate, entry.dates, timeZone);
  return withType && entry.serviceTypeName ? `${date} · ${entry.serviceTypeName}` : date;
}

export function PlanSwitcher({ disabled }: { disabled?: boolean }) {
  const { state } = useStageState();
  const editing = useEditingTarget();
  const { plans, unavailable, loaded } = useUpcomingPlans();
  const mode: PlanSwitcherMode = state?.planSwitcherMode ?? "upcoming";
  const timeZone = appZoneOf(state);
  const target = editing.target;

  const back = stepTarget(plans, mode, target, -1);
  const forward = stepTarget(plans, mode, target, 1);
  const options = switcherOptions(plans, mode, target);

  // Every allowed service type the list carries, for within-type mode's middle.
  const types: { id: string; name: string }[] = [];
  for (const p of plans) {
    if (!types.some((t) => t.id === p.serviceTypeId)) {
      types.push({ id: p.serviceTypeId, name: p.serviceTypeName });
    }
  }
  // The live type's name is a fallback only for the LIVE type. Off it, it named
  // another service type with the name of the one the screens are following —
  // the same trap the pill's date label already carries a note about.
  const liveTypeName = (id: string | null) =>
    id && id === (state?.serviceTypeId ?? null) ? (state?.serviceTypeName ?? null) : null;
  if (target.serviceTypeId && !types.some((t) => t.id === target.serviceTypeId)) {
    types.push({
      id: target.serviceTypeId,
      name: liveTypeName(target.serviceTypeId) ?? "This service type",
    });
  }

  // A plan the list lacks (aged out, or Planning Center is down) is labelled from
  // stage state only when it IS the machine's own plan; stage state describes
  // that plan and no other. Any other held plan gets what the list can say of its
  // type, and no date.
  const onLivePlan = target.planId === (state?.planId ?? null);
  const currentLabel =
    target.planId === null
      ? `${typeName(plans, target.serviceTypeId) ?? liveTypeName(target.serviceTypeId) ?? "Service type"} default`
      : entryLabel(
          options.plans.find((e) => e.planId === target.planId) ?? {
            serviceTypeId: target.serviceTypeId ?? "",
            serviceTypeName: onLivePlan
              ? (state?.serviceTypeName ?? "")
              : (typeName(plans, target.serviceTypeId) ?? liveTypeName(target.serviceTypeId) ?? ""),
            planId: target.planId,
            sortDate: null,
            dates: onLivePlan ? (state?.planDates ?? null) : null,
            title: onLivePlan ? (state?.planTitle ?? "") : "",
          },
          timeZone,
          true,
        );

  const inert = !!disabled || !loaded;

  function go(next: EditingTarget | null): void {
    if (!next) return;
    void editing.setTarget(next);
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-plan-switcher={mode}>
      <div className="flex items-center gap-1">
        <Button
          variant="filled"
          size="small"
          aria-label="Previous plan"
          disabled={inert || !back}
          onClick={() => go(back)}
        >
          <ChevronLeftIcon className="size-3.5 text-gray-9" />
        </Button>

        {mode === "within-type" ? (
          // The middle names the TYPE; the arrows walk that type's plans, Default
          // first. Switching type lands on that type's default, which is the one
          // stop every type is guaranteed to have.
          <Select
            value={target.serviceTypeId ?? ""}
            disabled={inert || types.length === 0}
            onValueChange={(id: string) => go({ serviceTypeId: id, planId: null })}
          >
            <SelectTrigger className="w-48">
              <SelectValue placeholder="Service type…" />
            </SelectTrigger>
            <SelectContent>
              {types.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  {t.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Select
            value={encodeTarget(target)}
            disabled={inert}
            onValueChange={(v: string) => go(decodeTarget(v))}
          >
            <SelectTrigger className="w-56">
              <SelectValue placeholder="Plan…" />
            </SelectTrigger>
            <SelectContent>
              {/* The current target is always among the options — a native select
                  whose value is not in its list renders blank, which reads as "no
                  plan" rather than "a plan the list has not got". */}
              {!options.plans.some((e) => e.planId === target.planId) && target.planId && (
                <SelectItem value={encodeTarget(target)}>{currentLabel}</SelectItem>
              )}
              {options.plans.map((e) => (
                <SelectItem key={encodeTarget(e)} value={encodeTarget(e)}>
                  {entryLabel(e, timeZone, true)}
                </SelectItem>
              ))}
              {options.defaults.length > 0 && (
                <SelectGroup>
                  <SelectLabel>Defaults…</SelectLabel>
                  {options.defaults.map((e) => (
                    <SelectItem key={encodeTarget(e)} value={encodeTarget(e)}>
                      {entryLabel(e, timeZone, false)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        )}

        <Button
          variant="filled"
          size="small"
          aria-label="Next plan"
          disabled={inert || !forward}
          onClick={() => go(forward)}
        >
          <ChevronRightIcon className="size-3.5 text-gray-9" />
        </Button>
      </div>

      {/* Green while the editor is on the plan the screens follow; amber the rest
          of the time. The one thing an operator has to be able to read at a
          glance before pressing Save. */}
      <span
        className={
          editing.onLive
            ? "rounded px-1.5 py-0.5 text-caption2 bg-green-4 text-green-11"
            : "rounded px-1.5 py-0.5 text-caption2 bg-amber-4 text-amber-11"
        }
        data-plan-switcher-badge={editing.onLive ? "live" : "editing"}
      >
        {editing.onLive ? "live" : "editing"}
      </span>

      <Button
        variant="filled"
        size="small"
        disabled={inert || editing.onLive}
        title="Back to the plan the screens are following"
        onClick={() => void editing.goLive()}
      >
        Now
      </Button>

      {unavailable && (
        <span className="text-caption2 text-amber-10" title={unavailable}>
          Planning Center unreachable
        </span>
      )}
    </div>
  );
}
