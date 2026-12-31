// The queries every operator surface shares.
//
// Extracted from settings-view.tsx unchanged. No context provider: React Query
// is already the shared cache, so two routes calling the same key share one
// fetch and one cache entry. A provider would stack a second state layer on top
// and re-render every consumer whenever any part of it changed.
//
// THE KEYS ARE THE OLD KEYS, deliberately. 43 handlers and four SSE listeners
// write results back with setQueryData against these exact arrays. A tidier
// scheme would have detached every live update from the UI with nothing failing
// loudly — no error, no failed request, just a panel that stops reflecting
// reality. queries.test.ts asserts the exact strings for that reason.

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { invoke as ipc } from "../lib/api";
import { logReadFailure } from "../lib/client-log";
import { STAGE_STATE_KEY } from "../main/use-stage-state";
import type { WirelessChannel } from "../settings/types";

/** A list read that puts its own failure on /log, once per failure however many
 *  components draw the list, and still rejects so the query holds the error. */
async function loggedRead<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    logReadFailure("settings", what, err);
    throw err;
  }
}

export const QUERY_KEYS = {
  /** Kept by the stage-state store (main/use-stage-state.ts), which reads and
   *  pushes it: read it with useStageState, write it through lib/optimistic. */
  stageState: STAGE_STATE_KEY,
  serviceTypes: ["stage:listServiceTypes"] as const,
  /** The service type is a LATER element so invalidating ["stage:listPlans"]
   *  with no id clears every variant by prefix — which handlers rely on. */
  plans: (serviceTypeId?: string | null) => ["stage:listPlans", serviceTypeId] as const,
  teamPositions: (serviceTypeId?: string | null) => ["stage:listTeamPositions", serviceTypeId] as const,
  allTeamPositions: ["stage:listAllTeamPositions"] as const,
  wirelessChannels: ["wireless:listChannels"] as const,
  layoutTemplates: ["layoutTemplates:list"] as const,
  slotPresets: ["presets:list"] as const,
  updateStatus: ["update:status"] as const,
};

/**
 * All service types. `enabled` is whether Planning Center is configured, which the
 * caller says (usually `!!stageState?.pcoConfigured`): without credentials the
 * request can only fail, and ungated it retried on every load — filling the
 * server log with "PCO not configured" handler errors on a machine that simply
 * has not been set up yet.
 */
export function useServiceTypes(enabled: boolean) {
  return useQuery({
    queryKey: QUERY_KEYS.serviceTypes,
    queryFn: () => loggedRead("the service types", () => ipc<ServiceTypeDTO[]>("stage:listServiceTypes")),
    enabled,
  });
}

/**
 * The list a saved service type may be judged gone against, or null. Only one that has landed says
 * anything: not a list being read again (an account change), nor one kept from a read that failed.
 */
export function settledServiceTypes(q: Pick<UseQueryResult<ServiceTypeDTO[]>, "data" | "isFetching" | "isError">): ServiceTypeDTO[] | null {
  return q.isFetching || q.isError ? null : (q.data ?? null);
}

/** Plans for the selected service type. */
export function usePlans(stageState: StageState | undefined) {
  const serviceTypeId = stageState?.serviceTypeId;
  return useQuery({
    queryKey: QUERY_KEYS.plans(serviceTypeId),
    queryFn: () =>
      serviceTypeId
        ? loggedRead("the plans", () => ipc<PlanDTO[]>("stage:listPlans", { serviceTypeId }))
        : Promise.resolve([]),
    enabled: !!stageState?.pcoConfigured && !!serviceTypeId,
  });
}

/**
 * Team positions for one service type: the one the slot editor is EDITING, which
 * is not the live type once the plan switcher has moved it. The id is in the
 * request as well as the key, so the server answers for the type in the key.
 */
export function useTeamPositions(serviceTypeId: string | null | undefined, pcoConfigured: boolean) {
  return useQuery({
    queryKey: QUERY_KEYS.teamPositions(serviceTypeId),
    queryFn: () =>
      ipc<TeamPositionDTO[]>("stage:listTeamPositions", serviceTypeId ? { serviceTypeId } : undefined),
    enabled: !!serviceTypeId && pcoConfigured,
  });
}

/** Every service type's positions, tagged. Only runs while `enabled`: it is one
 *  Planning Center read per service type, so it waits until asked for. */
export function useAllTeamPositions(enabled: boolean) {
  return useQuery({
    queryKey: QUERY_KEYS.allTeamPositions,
    queryFn: () => ipc<AllTeamPositionsDTO>("stage:listAllTeamPositions"),
    enabled,
  });
}

export function useWirelessChannels(enabled = true) {
  return useQuery({
    queryKey: QUERY_KEYS.wirelessChannels,
    queryFn: () => loggedRead("the wireless channels", () => ipc<WirelessChannel[]>("wireless:listChannels")),
    enabled,
  });
}

/** Reusable custom-layout templates. */
export function useLayoutTemplates() {
  return useQuery({
    queryKey: QUERY_KEYS.layoutTemplates,
    queryFn: () => loggedRead("the saved layouts", () => ipc<LayoutTemplate[]>("layoutTemplates:list")),
  });
}

/** Saved slot arrangements — global, recall into any view. */
export function useSlotPresets() {
  return useQuery({
    queryKey: QUERY_KEYS.slotPresets,
    queryFn: () => loggedRead("the saved layouts", () => ipc<SlotPreset[]>("presets:list")),
  });
}

/** In-app update status (surfaced in Advanced). */
export function useUpdateStatus() {
  return useQuery({
    queryKey: QUERY_KEYS.updateStatus,
    queryFn: () => ipc<UpdateStatus>("update:status"),
  });
}
