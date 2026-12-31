// Shared by the repeater panels an integration dialog can hold.

import { useState } from "react";

import { sameJson } from "@main/services/canonical-json";
import { applyReplyUnlessPushed, invoke } from "../lib/api";
import { reportFailure } from "../lib/report-failure";
import { uid } from "@main/services/uid";
import { toast } from "./ui";
import { useReportUnsavedWork } from "./unsaved-work";

/** A stable key for a newly added repeater row. Shared because the Ross TSL
 *  feeds panel and the ProPresenter instances panel both mint row ids; uid()
 *  carries the plain-HTTP fallback. */
export function feedId(): string {
  return uid("feed");
}

/** Whether a repeater panel's buffer still matches what is saved.
 *
 *  A bare JSON.stringify of the two arrays is not enough. A row the operator
 *  has edited carries its keys in the order the patches applied them, and an
 *  optional field left alone is `undefined` in the buffer but absent in the
 *  saved copy — both compare unequal while nothing has actually changed, which
 *  would put the "Unsaved changes" modal in front of a dismissal with nothing
 *  to save. Shared because the Ross TSL feeds panel and the ProPresenter
 *  instances panel both answer this question. */
export function sameRows(a: unknown, b: unknown): boolean {
  return sameJson(a, b);
}

/** A saved repeater row in the shape its editor works in.
 *
 *  A row's optional fields are absent in storage but always SHOWN — the
 *  TSL prefix renders `?? ""`.
 *  Nudging such a field back to the value already on screen still WRITES the
 *  key, so the buffer stops matching the saved copy, `sameRows` reports unsaved
 *  work, and the dialog raises its modal over a row nothing has changed. That is
 *  the same defect as a numeric field storing String(n), one panel over.
 *
 *  Filling the defaults in on the way IN makes both sides the same shape. A row
 *  the panel ADDS must be built with them too, or the first save leaves the
 *  buffer a key short of what came back. */
export function withDefaults<T extends object>(rows: readonly T[], defaults: Partial<T>): T[] {
  return rows.map((row) => {
    const out = { ...row };
    for (const key of Object.keys(defaults) as (keyof T)[]) {
      if (out[key] === undefined) out[key] = defaults[key] as T[keyof T];
    }
    return out;
  });
}

/** What a panel that buffers one config key is told about itself. */
interface PanelSaveOptions {
  /** The integration the value belongs to, and the config key it is stored under. */
  integrationId: string;
  configKey: string;
  onStateChange: (next: IntegrationState) => void;
  /** The id the panel reports its unsaved buffer under. */
  unsavedId: string;
  /** The success toast ("TSL feeds saved."). */
  savedToast: string;
  /** The [tag] and wording of the failure: `could not ${failedWhat}`. */
  logTag: string;
  failedWhat: string;
}

interface RepeaterRowsOptions<T extends object> extends PanelSaveOptions {
  state: IntegrationState;
  /** Optional fields the editor always shows; see withDefaults. */
  defaults?: Partial<T>;
}

/**
 * The save of a panel that holds one config key, handed to the dialog, whose Save and
 * Discard act on it. Answers whether that save is running.
 *
 * The value lives in the panel and not in the dialog's form, and the key is not in the
 * descriptor's configSchema, so the dialog cannot see it: the panel reports the
 * buffer upward through useReportUnsavedWork or Escape throws the edit away.
 */
export function usePanelSave(o: PanelSaveOptions, value: unknown, dirty: boolean, discard: () => void): boolean {
  const [saving, setSaving] = useState(false);
  async function save(): Promise<boolean> {
    setSaving(true);
    try {
      await applyReplyUnlessPushed("integrations:state-changed", () => invoke<IntegrationState>("integrations:setConfig", { id: o.integrationId, config: { [o.configKey]: value } }), o.onStateChange);
      toast.success(o.savedToast);
      return true;
    } catch (err) {
      reportFailure(o.logTag, o.failedWhat, err);
      return false;
    } finally {
      setSaving(false);
    }
  }
  useReportUnsavedWork(o.unsavedId, dirty, { save, discard });
  return saving;
}

/**
 * The buffer and the row edits of a repeater panel, over usePanelSave: the Ross TSL
 * feeds and the extra ProPresenter instances. What differs between them is the row,
 * its editor and its nouns, and those stay in the panels.
 */
export function useRepeaterRows<T extends { id: string }>(o: RepeaterRowsOptions<T>) {
  const saved = o.state.config[o.configKey];
  const initial = withDefaults(Array.isArray(saved) ? (saved as T[]) : [], o.defaults ?? {});
  const [rows, setRows] = useState<T[]>(initial);

  const update = (idx: number, patch: Partial<T>) => setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  const remove = (idx: number) => setRows((prev) => prev.filter((_, i) => i !== idx));
  /** `make` sees the rows so far, to number or name the new one. */
  const add = (make: (prev: readonly T[]) => T) => setRows((prev) => [...prev, make(prev)]);

  usePanelSave(o, rows, !sameRows(rows, initial), () => setRows(initial));

  return { rows, update, remove, add };
}
