// log-checks.ts — the health strip at the top of /log.
//
// State from the integration manager, not from lines: a retrying integration logs
// only its first failure. Only what an operator would act on.

import type { IntegrationDescriptor, IntegrationState } from "../types/integrations.js";

/** How an integration reads at a glance. */
export type CheckState = "ok" | "warn" | "down" | "idle" | "off";

export interface IntegrationCheck {
  id: string;
  label: string;
  state: CheckState;
  /** The integration's own message, or null. Already free of secrets — the
   *  states this is built from mask secret config before it leaves the manager. */
  detail: string | null;
}

/** Planning Center's quota as PCO last reported it. Null until PCO answers: no made-up headroom. */
export interface RateCheck {
  /** Requests used in PCO's window, and how many it allows. */
  count: number;
  limit: number;
  /** The window in seconds, or 0 when PCO did not say. */
  periodSec: number;
  /** True while the app is deliberately holding back. */
  tight: boolean;
}

export interface LogChecks {
  version: string;
  uptimeSec: number;
  /** The app time zone every timestamp on the page is rendered in. */
  timeZone: string;
  /** True when no zone is configured and the app is following the host clock. */
  followingHost: boolean;
  /** Counts over the whole buffer, so "any errors today?" is answerable without
   *  scrolling 10,000 lines. */
  errors: number;
  warnings: number;
  integrations: IntegrationCheck[];
  /** PCO quota headroom, or null when PCO has not been heard from. */
  pcoRate: RateCheck | null;
}

export interface LogChecksInput {
  version: string;
  uptimeSec: number;
  timeZone: string;
  followingHost: boolean;
  errors: number;
  warnings: number;
  states: readonly IntegrationState[];
  descriptors: readonly Pick<IntegrationDescriptor, "id" | "label">[];
  pcoRate?: RateCheck | null;
}

/** How one integration reads. Unconfigured is dropped; inbound (Companion) with no client is idle, not down. */
export function checkStateFor(s: IntegrationState): CheckState {
  if (!s.enabled) return "off";
  if (s.connection === "connected") return "ok";
  if (s.inbound) return "idle";
  if (s.connection === "error") return "down";
  return "warn"; // disconnected / connecting, with config in place
}

/** Build the strip. Pure, so log-checks.test.ts drives every branch. */
export function buildLogChecks(input: LogChecksInput): LogChecks {
  const labels = new Map(input.descriptors.map((d) => [d.id, d.label]));
  const integrations = input.states
    .filter((s) => s.configured)
    .map((s) => ({
      id: s.id,
      label: labels.get(s.id) ?? s.id,
      state: checkStateFor(s),
      detail: s.message ?? null,
    }))
    // Worst first.
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.label.localeCompare(b.label));

  return {
    version: input.version,
    uptimeSec: Math.max(0, Math.round(input.uptimeSec)),
    timeZone: input.timeZone,
    followingHost: input.followingHost,
    errors: input.errors,
    warnings: input.warnings,
    integrations,
    // Projected: the caller's status has internals this JSON must not carry.
    pcoRate: input.pcoRate
      ? {
          count: input.pcoRate.count,
          limit: input.pcoRate.limit,
          periodSec: input.pcoRate.periodSec,
          tight: input.pcoRate.tight,
        }
      : null,
  };
}

const ORDER: readonly CheckState[] = ["down", "warn", "idle", "ok", "off"];
