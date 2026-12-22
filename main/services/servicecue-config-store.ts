// Persists ServiceCue-wide config — currently which service types appear on the
// landing page (curated per church, since service types differ between orgs).

import type { ServiceCueConfig } from "../types/stage.js";
import { DataStore } from "./data-store.js";
import { asObject, checked, restoredAround } from "./restore-check.js";
import { RepeatLog } from "./repeat-log.js";
import { scrub } from "./scrub.js";
import { SERVICECUE_LOG_TAG } from "./servicecue-legacy-names.js";
import { isPublishId } from "../types/servicecue-publish.js";

/** At most this many service types on the landing page. */
export const MAX_LANDING_TYPES = 200;

/**
 * Why POST /api/servicecue/config refuses this list, or null: at most MAX_LANDING_TYPES
 * Planning Center service type ids (1 to 20 digits). A repeat is not a refusal; the save
 * keeps the first.
 */
export function serviceTypeIdsRefusal(raw: unknown): string | null {
  if (!Array.isArray(raw)) return "body.serviceTypeIds (array) required";
  if (raw.length > MAX_LANDING_TYPES) return `At most ${MAX_LANDING_TYPES} service types.`;
  if (!raw.every(isPublishId)) return "Each service type id must be a Planning Center id: 1 to 20 digits.";
  return null;
}

const droppedLog = new RepeatLog("[servicecue] the landing page settings hold ids that are not Planning Center service type ids, left out:");

/**
 * The settings as the app reads them: the service type ids, each a Planning Center id and
 * each once. A file saved before the save route checked can hold others, and a list that
 * held them would be refused when the editor saved it back; they are said once and left out.
 */
export function readableConfig(raw: ServiceCueConfig): ServiceCueConfig {
  const all: unknown[] = Array.isArray(raw?.serviceTypeIds) ? raw.serviceTypeIds : [];
  const bad = all.filter((id) => !isPublishId(id));
  const said = bad.length ? droppedLog.fail(bad.slice(0, 10).map((id) => String(id).slice(0, 40)).join(", "), Date.now()) : droppedLog.ok(Date.now());
  if (said.line) console.warn(scrub(said.line));
  return { serviceTypeIds: [...new Set(all.filter(isPublishId))] };
}

/**
 * This IS the DataStore — there is no wrapper.
 *
 * The object that used to sit here forwarded load() and save() verbatim and
 * added nothing else, in seven files. It had to be edited every time the store's
 * own API grew, and it hid update() and reload() from callers for no reason.
 */
export const serviceCueConfigStore = new DataStore<ServiceCueConfig>(
  "servicecue-config.json",
  { serviceTypeIds: [] },
  "config",
  {
    renamedFrom: { filename: "scriptview-config.json", logTag: SERVICECUE_LOG_TAG },
    // The service type ids, and nothing else of the file. One bad field never refuses the
    // backup: ids that are not a list restore as none, and an id that is not text is
    // dropped, each said on a [config-snapshot] line. Text that is not a Planning Center id
    // is restored as it is and left out on read (readableConfig). Only a file that is not
    // an object is refused.
    restoreCheck: checked((raw) => {
      const file = asObject(raw, "the ServiceCue config");
      if (!Array.isArray(file.serviceTypeIds)) {
        restoredAround("servicecue", "servicecue-config.json serviceTypeIds", file.serviceTypeIds, "restored as no service types");
        return { serviceTypeIds: [] };
      }
      const ids = file.serviceTypeIds.filter((id): id is string => typeof id === "string");
      if (ids.length !== file.serviceTypeIds.length) {
        restoredAround("servicecue", "servicecue-config.json serviceTypeIds", file.serviceTypeIds.filter((id) => typeof id !== "string"), "dropped, as they are not text");
      }
      return { serviceTypeIds: ids };
    }),
  },
);
