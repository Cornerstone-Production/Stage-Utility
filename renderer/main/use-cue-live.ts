// Live cue state for the cue-button object: the manifest (which cues exist,
// what they are called, whether each can be pressed) plus the per-pair state
// pushed on the "cues:all" channel. Hydrates from the manifest read, which
// carries each switch's current state, then applies pushes as they come.
//
// Not useStatusChannel: that hook expects every push to be a whole new value,
// and this channel pushes one pair at a time.

import { useEffect, useRef, useState } from "react";

import { invoke, onNotification } from "../lib/api";
import { logReadFailure } from "../lib/client-log";
import { readInTurn, useStreamReturn } from "../lib/use-stream-return";
import type { CueManifest, ManifestButton, ManifestSwitch } from "@main/services/cue-manifest";
import type { CuesEvent } from "@main/services/cue-live";
import type { CueStateName } from "@main/services/cue-states";

export interface LiveState {
  state: CueStateName;
  reason?: string;
  settling?: true;
  commanded?: "on" | "off";
}

export interface CuesLive {
  manifest: CueManifest;
  states: Map<string, LiveState>;
  /** A manifest event arrived with a newer version; the hook re-reads. */
  staleManifest?: true;
}

/** One event folded into the live picture. Pure; the hook and the tests share it. */
export function applyCueEvent(live: CuesLive, e: CuesEvent): CuesLive {
  if (e.type === "manifest") {
    return e.version === live.manifest.version ? live : { ...live, staleManifest: true };
  }
  const next: LiveState = { state: e.state };
  if (e.reason) next.reason = e.reason;
  if (e.settling) {
    next.settling = true;
    next.commanded = e.commanded;
  }
  const states = new Map(live.states);
  states.set(e.id, next);
  return { ...live, states };
}

/** The manifest entry a button is bound to, or null when unbound or gone. */
export function cueEntry(
  live: CuesLive | null,
  id: string,
): { kind: "switch"; row: ManifestSwitch } | { kind: "button"; row: ManifestButton } | null {
  if (!live || !id) return null;
  const sw = live.manifest.switches.find((s) => s.id === id);
  if (sw) return { kind: "switch", row: sw };
  const b = live.manifest.buttons.find((x) => x.id === id);
  return b ? { kind: "button", row: b } : null;
}

function fromManifest(manifest: CueManifest): CuesLive {
  const states = new Map<string, LiveState>();
  for (const s of manifest.switches) {
    const row: LiveState = { state: s.state };
    if (s.reason) row.reason = s.reason;
    if (s.settling) {
      row.settling = true;
      row.commanded = s.commanded;
    }
    states.set(s.id, row);
  }
  return { manifest, states };
}

/**
 * The live cues, plus whether the manifest read has answered — success, an
 * empty answer or a failure. A push alone does not count: it carries one pair
 * and no manifest, so before the read lands every button is still unresolved,
 * and "Unbound" then is a claim about a manifest nobody has seen.
 */
export function useCueLiveStatus(enabled: boolean): { value: CuesLive | null; known: boolean } {
  const [live, setLive] = useState<CuesLive | null>(null);
  const [known, setKnown] = useState(false);
  // Whether the last read failed, and how to read again: for the stream's return.
  const failed = useRef(false);
  const readAgain = useRef<() => void>(() => {});
  useStreamReturn(enabled, failed, () => readAgain.current());

  useEffect(() => {
    if (!enabled) return;
    failed.current = false;
    let alive = true;
    // The latest read sent; an earlier one answering after it carries the
    // manifest that one replaced, and is dropped.
    let latest = 0;
    // Pair events heard while a read is out (null when none is). Each is newer
    // than whatever that read answers with, so they are folded onto its
    // snapshot when it lands.
    let heard: CuesEvent[] | null = null;
    const read = (send: () => Promise<CueManifest> = () => invoke<CueManifest>("cues:manifest")) => {
      const mine = ++latest;
      heard ??= [];
      return send()
        .then((m) => {
          if (!alive || mine !== latest) return;
          const during = heard ?? [];
          heard = null;
          failed.current = false;
          setKnown(true);
          if (!m) return;
          setLive(() => during.reduce((live, e) => applyCueEvent(live, e), fromManifest(m)));
        })
        .catch((err: unknown) => {
          /* Not swallowed: `known` goes true with no manifest, so every cue
             button on the page renders "Unbound" and fires nothing, which is
             the failure, said on the screen the operator is looking at. The
             next manifest event, the stream's return or a remount re-reads.
             Over a manifest already drawn the buttons keep what they had, so
             that failure is said on /log. */
          if (!alive || mine !== latest) return;
          heard = null;
          failed.current = true;
          logReadFailure("cues", "the Buttons and their states", err);
          setKnown(true);
        });
    };
    void read();
    // Whatever was heard before the drop is older than this answer, and laying it
    // over the answer would undo a change made while the stream was down.
    readAgain.current = () => {
      heard = [];
      void read(() => readInTurn("cues:manifest", () => invoke<CueManifest>("cues:manifest")));
    };
    const off = onNotification("cues:all", (payload) => {
      const e = payload as CuesEvent;
      if (e.type !== "manifest") heard?.push(e);
      setLive((prev) => (prev ? applyCueEvent(prev, e) : prev));
      if (e.type === "manifest") void read();
    });
    return () => {
      alive = false;
      off();
    };
  }, [enabled]);

  return { value: live, known };
}

/** The cues alone, for the inspector's picker, which says "Loading cues…"
 *  rather than drawing a claim off a `null`. */
export function useCueLive(enabled: boolean): CuesLive | null {
  return useCueLiveStatus(enabled).value;
}
