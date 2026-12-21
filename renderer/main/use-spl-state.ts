import { useCallback } from "react";

import { invoke } from "../lib/api";
import { logReadFailure } from "../lib/client-log";
import { useStatusChannel, type StatusChannelResult } from "./use-status-channel";

/**
 * Live SPL state from Smaart, pushed on the "spl:metrics" channel, plus whether
 * it has answered yet. Hydrates once on mount (the channel only broadcasts on
 * change) then stays live. Shared by the dashboard SPL card and the
 * custom-layout SPL object — the former reads "not connected" ("Smaart
 * offline") off `null` and must not say so before `known` is true.
 *
 * Ordering between the hydrate and the first push is useStatusChannel's job —
 * see the note there for the staleness this used to have. Smaart in particular
 * keeps its snapshot current between throttled broadcasts, so at an equal rev
 * the read can be the fresher of the two and must still apply.
 */
export function useSplStatus(enabled = true): StatusChannelResult<SplMetricsDTO> {
  const read = useCallback(() => invoke<SplMetricsDTO>("spl:getMetrics"), []);
  return useStatusChannel<SplMetricsDTO>(read, "spl:metrics", enabled);
}

/** The value alone, for the custom-layout SPL object, where a `null` first
 *  paint is already the intended placeholder. */
export function useSplState(enabled = true): SplMetricsDTO | null {
  return useSplStatus(enabled).value;
}

const readSplHistory = () => invoke<ServiceSplHistory | null>("spl:getHistoryCurrent");
const onSplHistoryReadFailure = (err: unknown) => logReadFailure("spl", "the in-progress SPL recording", err);

/**
 * The in-progress per-item SPL recording for the live service, pushed on the
 * "spl:history" channel. Hydrates once on mount then stays live. null when
 * nothing is recording.
 */
export function useSplHistory(): ServiceSplHistory | null {
  return useStatusChannel<ServiceSplHistory>(readSplHistory, "spl:history", true, { onReadFailure: onSplHistoryReadFailure }).value;
}

/**
 * Resolve a single SPL reading from a meters map. With no `meterId`, picks the
 * first meter; with no `metricKey`, prefers a sensible default metric, else the
 * first available. Returns the numeric value + the resolved labels, or null.
 */
export function resolveSplValue(
  spl: SplMetricsDTO | null,
  meterId?: string | null,
  metricKey?: string | null,
): { value: number; metricKey: string; meterLabel: string } | null {
  if (!spl || !spl.connected) return null;
  const ids = Object.keys(spl.meters);
  if (ids.length === 0) return null;
  // hasOwn: `meterId` comes off a saved layout object, and `spl.meters["constructor"]`
  // is truthy on any parsed object, which sent Object.keys(undefined-metrics) into a throw.
  const id = meterId && Object.hasOwn(spl.meters, meterId) ? meterId : ids[0];
  const meter = spl.meters[id];
  if (!meter) return null;

  const keys = Object.keys(meter.metrics);
  if (keys.length === 0) return null;
  // hasOwn for the configured key: it comes off a saved layout object, and
  // `"constructor" in metrics` is true of any parsed object — which took the
  // first arm and then found no number, so the readout went blank instead of
  // falling back to a preferred metric. See extern-keyed.ts. PREFERRED_METRICS
  // is ours, so plain `in` is fine there.
  const key =
    metricKey && Object.hasOwn(meter.metrics, metricKey)
      ? metricKey
      : (PREFERRED_METRICS.find((k) => k in meter.metrics) ?? keys[0]);
  const value = meter.metrics[key];
  if (typeof value !== "number") return null;

  return { value, metricKey: key, meterLabel: meter.channelName || meter.deviceName || id };
}

/** Default metric preference when none is configured (A-weighted, slow → broadband). */
const PREFERRED_METRICS = ["SPL A Slow", "SPL A Fast", "LAeq 10", "SPL Slow", "SPL Fast"];
