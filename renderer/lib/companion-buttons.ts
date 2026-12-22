// companion-buttons.ts — the one read of `GET /api/companion/buttons`.
//
// The rule editor's picker, the Button inspector's Companion pane and Browse buttons all
// read it, so they share a query key and a cache: opening one after another costs no second
// read of Companion's export.

import type { CompanionPageSummary } from "@main/services/companion-export";

import type { CompanionButton } from "../settings/sections/companion-cues";
import { invoke } from "./api";
import { logReadFailure } from "./client-log";

/** What the route answers: every pressable button and the page list, or why Companion could not be read. */
export interface ButtonsReply {
  ok: boolean;
  reason?: string;
  buttons: CompanionButton[];
  /** Every page, with how many labelled buttons it holds (0 is an empty page). Absent from an older server. */
  pages?: CompanionPageSummary[];
}

/**
 * One read of Companion's export, with its failure on /log. Companion answers "I could not read
 * it" as a 200 with `ok: false` and a reason, and a dropped request throws: both are a read that
 * failed, and the card only draws the sentence, which is gone with the page. Logged once per
 * fetch (the query client does not retry), and the reply is handed back unchanged.
 */
export async function readCompanion<T extends { ok: boolean; reason?: string }>(what: string, read: () => Promise<T>): Promise<T> {
  let reply: T;
  try {
    reply = await read();
  } catch (err) {
    logReadFailure("companion", what, err);
    throw err;
  }
  if (!reply.ok) logReadFailure("companion", what, reply.reason ?? "it did not answer");
  return reply;
}

/** Companion's buttons and page list, under one key. */
export const companionButtonsQuery = {
  queryKey: ["companion:buttons"],
  queryFn: () => readCompanion("Companion's pages", () => invoke<ButtonsReply>("companion:buttons")),
} as const;
