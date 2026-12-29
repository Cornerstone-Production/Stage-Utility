// What one poll reads from Resi beyond the encoder status, for everything that shows
// devices: the Resi page and the video feeds want some of the same answers, and Resi is
// asked for each of them once.

import type { ResiStreamFormat } from "../types/resi.js";
import { errorMessage } from "./errors.js";
import type { ResiClient } from "./resi-client.js";
import { parseManifest } from "./resi-manifest.js";
import { readTelemetry } from "./resi-readings.js";
import { OutageLog } from "./repeat-log.js";
import { scrub } from "./scrub.js";

export class ResiReads {
  private readonly asked = new Map<string, Promise<unknown>>();

  constructor(private readonly client: ResiClient) {}

  decoders(): Promise<unknown[]> {
    return this.once("decoders", () => this.client.decoders());
  }

  telemetry(encoderId: string): Promise<unknown> {
    return this.once(`telemetry ${encoderId}`, async () => {
      const answer = await this.client.telemetry(encoderId);
      this.client.namedEvents.set(encoderId, readTelemetry(answer).eventId);
      return answer;
    });
  }

  inputs(encoderId: string): Promise<unknown> {
    return this.client.inputs(encoderId);
  }

  /** What a stream carries, from the manifest at an address manifestUrl() passed. */
  format(url: string): Promise<ResiStreamFormat> {
    return this.once(`format ${url}`, async () => parseManifest(await this.client.manifest(url)) ?? Promise.reject(new Error("Resi's stream manifest could not be read")));
  }

  private once<T>(what: string, read: () => Promise<T>): Promise<T> {
    if (!this.asked.has(what)) this.asked.set(what, read());
    return this.asked.get(what) as Promise<T>;
  }
}

const outages = new OutageLog();

/** Another account, or none: its failures are not this one's. */
export const forgetFailedReads = (): void => outages.forget();

/** Each answer, or undefined for one that failed. The kind of read is said to be failing once per outage, whichever devices it failed for. */
export async function settledReads<T>(what: "encoder readings" | "encoder inputs" | "decoder list" | "stream details", reads: Promise<T>[]): Promise<(T | undefined)[]> {
  const got = await Promise.allSettled(reads);
  const failed = got.find((r) => r.status === "rejected");
  if (failed) {
    const why = scrub(errorMessage(failed.reason));
    outages.fail(what, why, Date.now(), (note) => console.warn(`[resi] ${what} unavailable (${why})${note}`));
  } else if (reads.length) {
    outages.ok(what, Date.now(), (note) => console.log(`[resi] ${what} readable again${note}`));
  }
  return got.map((r) => (r.status === "fulfilled" ? r.value : undefined));
}
