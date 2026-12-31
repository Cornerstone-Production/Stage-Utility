// spl-history-store.ts — Persists per-item SPL recordings, one record per service
// occurrence, keyed by `${serviceTypeId}:${planId}:${serviceTimeId ?? YYYY-MM-DD}`
// (the service-time id separates back-to-back services that share one plan). One
// file per service under spl-history/, so persisting a live service rewrites that
// service rather than the entire archive.

import type { ServiceSplHistory, SplServiceSummary } from "../types/stage.js";
import { KeyedRecordStore } from "./keyed-record-store.js";
import { splSummaryOf } from "./spl-leq.js";

/**
 * The record store, plus the one thing that is genuinely SPL's own.
 *
 * Extends rather than wraps: the four forwarding methods that used to sit here
 * restated the store's entire API and added nothing, and every time the store
 * grew a method this file had to be edited to expose it.
 */
class SplHistoryStore extends KeyedRecordStore<ServiceSplHistory> {
  constructor() {
    super("spl-history", "spl-history.json", (r) => r.startedAt, "runtime", true);
  }

  /**
   * Every service reduced to one Leq per metric — what the trend line reads.
   *
   * Server-side because the reduction throws away almost everything: the records
   * hold every item of every service and this is one row each. Doing it in the
   * client would mean sending the archive to a Home tile that mounts on every
   * app load, which is the always-on traffic this app tries not to make.
   */
  async summary(): Promise<SplServiceSummary[]> {
    return (await this.list()).map(splSummaryOf);
  }
}

export const splHistoryStore = new SplHistoryStore();
