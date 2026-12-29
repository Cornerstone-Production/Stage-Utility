// The subscriptions and side effects that must outlive any single route.
//
// These were `useEffect`s in settings-view.tsx, which was mounted for as long as
// the settings window was open. Under routing there is no such component: if
// this wiring lived on a route, navigating away would unsubscribe it and the app
// would stop seeing live changes until you happened to return. So the Shell
// mounts it once, above the Outlet.
//
// Everything here writes into the React Query cache under the keys in
// queries.ts. Those keys are the originals for exactly this reason. The stage
// state is not here: its store (main/use-stage-state.ts) keeps it in this same
// cache and is the one reader of its pushes.

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isRecord } from "@main/types/is-record";
import { onNotification } from "../lib/api";
import { toast } from "../components/ui/toast";
import { reloadStageState } from "../main/use-stage-state";
import { QUERY_KEYS } from "./queries";
import {
  clearUpdatePending,
  finishUpdateAndReload,
  noteServerVersion,
  pendingUpdate,
} from "./update-lifecycle";

const STALE_PAGE = "This page is from an earlier version of the server. Reload to use the version now running.";

/**
 * The server runs another version than the one this page was served by
 * (window.__APP_VERSION__, stamped into the page by the server), and no update
 * this page started is about to reload it: a run marked stalled that finished
 * after all, an update started elsewhere. Displays reload themselves
 * (use-stage-state.ts); Settings never does under an operator, so it says so and
 * waits for Reload. Once per page.
 */
let staleOffered = false;
function offerReloadIfStale(version: string): void {
  const own = (window as unknown as { __APP_VERSION__?: string }).__APP_VERSION__;
  if (staleOffered || !own || version === own) return;
  staleOffered = true;
  toast.info(STALE_PAGE, { sticky: true, action: { label: "Reload", onSelect: () => window.location.reload() } });
}

/** Tests only. */
export function __resetStaleOfferForTests(): void {
  staleOffered = false;
}

/** Mount once, in the Shell. */
export function useStageLiveWiring(): void {
  const queryClient = useQueryClient();

  // Update completion, the durable path. This channel re-hydrates on every SSE
  // (re)connect, so the post-restart reconnect delivers the finished state even
  // if the server:hello below was missed.
  useEffect(() => {
    return onNotification("update:status", (payload: unknown) => {
      if (!isRecord(payload)) return;
      const status = payload as unknown as UpdateStatus;
      queryClient.setQueryData(QUERY_KEYS.updateStatus, status);
      if (!pendingUpdate() || status.phase === "updating") return;
      if (status.error || status.lastResult?.ok === false || status.restartPending) {
        // Failed apply, or one whose restart still waits — the server stayed on the
        // old build, and the panel says why or offers the restart. Clear the flag and
        // let the panel show it rather than reloading onto nothing new under "Update
        // installed successfully".
        clearUpdatePending();
      } else {
        finishUpdateAndReload(status.version ?? null);
      }
    });
  }, [queryClient]);

  // Update completion, the fast path: a server:hello whose version differs from
  // the one captured when Update was pressed means the new build is live.
  useEffect(() => {
    return onNotification("server:hello", (payload: unknown) => {
      const version = (payload as { version?: string } | null)?.version ?? null;
      if (!version || version === "unknown") return;
      noteServerVersion(version);
      const pending = pendingUpdate();
      if (pending && version !== pending.fromVersion) finishUpdateAndReload(version);
      else if (!pending) offerReloadIfStale(version);
    });
  }, []);

  // When Planning Center connects, refetch what depends on it. Without this,
  // connecting PCO leaves the service-type and plan lists stale — the operator
  // has just configured it and the dropdowns still say nothing is there.
  //
  // WHEN IT CONNECTS, not whenever it is connected. The channel carries every
  // integration's state and fires on a change to any of them, which on a busy
  // Sunday is every twenty seconds or so; refetching on each re-downloaded the
  // stage state (60 KB), the service types and the plans, in every open tab, for
  // as long as it stayed open.
  useEffect(() => {
    // Unknown until the first message this page hears.
    let wasConnected: boolean | undefined;
    return onNotification("integrations:state-changed", (payload: unknown) => {
      if (!Array.isArray(payload)) return;
      const pco = (payload as unknown[]).find((s): s is IntegrationState => isRecord(s) && s.id === "planning-center");
      const connected = pco?.connection === "connected";
      const before = wasConnected;
      wasConnected = connected;
      if (!connected || before === true) return;
      // The first message a page hears cannot say whether PCO JUST connected.
      // What the page holds can: service types loaded means it opened with PCO
      // up, and its reads are current.
      if (before === undefined && (queryClient.getQueryData<unknown[]>(QUERY_KEYS.serviceTypes)?.length ?? 0) > 0) return;
      queryClient.invalidateQueries({ queryKey: QUERY_KEYS.serviceTypes });
      void reloadStageState();
      // No service type in the key: prefix matching clears every variant.
      queryClient.invalidateQueries({ queryKey: ["stage:listPlans"] });
    });
  }, [queryClient]);
}
