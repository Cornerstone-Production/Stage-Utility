// history-milestones-panel.tsx — the operator's list of dates worth marking.
//
// "Moved to two services", "new building", "Kickoff 2026". They draw as marks
// under the Trends chart on History → All services. The chart also derives its
// own marks, where a plan's series title changes between consecutive recordings
// of one type; those are not editable here because they are not an opinion —
// they are a fact about the recordings, re-derived on every read.
//
// In Advanced rather than on History itself: it is a short list somebody edits
// twice a year, and the History tab is a reading surface.
//
// The store REFUSES a date it cannot draw (see history-milestones-store.ts), so
// a bad one comes back as a failure toast rather than as a row that silently
// never appears.

import { useEffect, useRef, useState } from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";

import { errorMessage } from "@main/services/errors";
import { MAX_LABEL_LENGTH } from "@main/services/history-milestone-limits";
import { invoke, type IpcChannel } from "../../lib/api";
import { settingText } from "./advanced-settings";
import { useFailedReads, type FailedReads } from "../../lib/use-failed-reads";
import {
  Button,
  ErrorNote,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  confirm,
  toast,
} from "../../components/ui";
import type { StoredMilestone } from "./history-trends/trends";
import { logFailure } from "../../lib/report-failure";

/** Read `channel` once on mount and hand the answer to `set`; an answer landing after unmount is dropped. */
function useMountRead<T, R, K extends string>(
  channel: IpcChannel,
  select: (raw: T) => R,
  set: (value: R) => void,
  fail: FailedReads<K>["fail"],
  key: K,
  what: string,
): void {
  useEffect(() => {
    let cancelled = false;
    invoke<T>(channel)
      .then((raw) => {
        if (!cancelled) set(select(raw));
      })
      .catch((err: unknown) => {
        if (!cancelled) fail(key, what, err);
      });
    return () => {
      cancelled = true;
    };
  }, [channel, select, set, fail, key, what]);
}

const typeNames = (list: ServiceTimeline[]) => {
  const seen = new Map<string, string>();
  for (const t of list ?? []) {
    if (t.serviceTypeId && !seen.has(t.serviceTypeId)) seen.set(t.serviceTypeId, t.serviceTypeName ?? t.serviceTypeId);
  }
  return [...seen].map(([id, name]) => ({ id, name }));
};

const milestoneList = (l: StoredMilestone[]) => l ?? [];

/** Every service type that has ever recorded, for the optional scope picker. */
function useServiceTypes(): { types: { id: string; name: string }[]; unread: boolean } {
  const [types, setTypes] = useState<{ id: string; name: string }[]>([]);
  const { failed, fail } = useFailedReads<"types">("history");
  // The picker still offers "Every service type": a milestone that applies
  // to everything is the common case, and still reachable. What is lost is
  // every other name, so the panel says so — a milestone scoped to one type
  // shows that type's id until the names can be read, and the note is what
  // says why.
  useMountRead("serviceTimeline:list", typeNames, setTypes, fail, "types", "the service types for the milestones");
  return { types, unread: failed.has("types") };
}

/** The value the Select carries for "no service type" — Radix treats "" as
 *  "nothing selected" and would render the placeholder instead of the option. */
const EVERY_TYPE = "__all";

export function HistoryMilestonesPanel() {
  const [list, setList] = useState<StoredMilestone[]>([]);
  const [date, setDate] = useState("");
  const [label, setLabel] = useState("");
  const [typeId, setTypeId] = useState(EVERY_TYPE);
  const [saving, setSaving] = useState(false);
  const { types, unread: typesUnread } = useServiceTypes();
  // A failed read is not "No milestones yet". It used to toast once and then
  // say exactly that for as long as the panel was open. A save or a delete
  // answers with the whole list, which settles it either way.
  const { failed, fail, clear } = useFailedReads<"list">("history");

  useMountRead("history:listMilestones", milestoneList, setList, fail, "list", "the milestones");

  // A ref, not `saving`: two Enters inside one tick both read the same render's
  // state, and the server stores every save under a fresh id, so the second
  // would be a duplicate row.
  const inFlight = useRef(false);

  async function add() {
    if (!date || !label.trim() || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    try {
      setList(await invoke<StoredMilestone[]>("history:saveMilestone", {
        date,
        label: label.trim(),
        serviceTypeId: typeId === EVERY_TYPE ? null : typeId,
      }));
      clear("list");
      setDate("");
      setLabel("");
      setTypeId(EVERY_TYPE);
    } catch (e) {
      toast.error(`Couldn't save that milestone: ${errorMessage(e)}`);
      logFailure("history", "save that milestone", e);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  async function remove(m: StoredMilestone) {
    if (!(await confirm({
      title: "Delete milestone?",
      message: `Remove "${m.label}" from the Trends chart. The recordings themselves are untouched.`,
      confirmLabel: "Delete",
      destructive: true,
    }))) return;
    try {
      setList(await invoke<StoredMilestone[]>("history:deleteMilestone", { id: m.id }));
      clear("list");
    } catch (e) {
      toast.error(`Couldn't delete that milestone: ${errorMessage(e)}`);
      logFailure("history", "delete that milestone", e);
    }
  }

  const text = settingText("history-milestones");
  const typeName = (id: string | null) => (id ? types.find((t) => t.id === id)?.name ?? id : "Every service type");

  return (
    <div data-testid="history-milestones" data-setting-id="history-milestones" className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-col">
        <span className="text-footnote font-medium leading-tight text-fg">{text.name}</span>
        <span className="mt-0.5 text-caption2 leading-tight text-fg-subtle">{text.description}</span>
      </div>

      <div className="flex flex-col gap-1">
        {list.map((m) => (
          <div key={m.id} data-milestone-row={m.id} className="flex items-center gap-2 rounded-lg border border-line px-2.5 py-1.5">
            <span className="shrink-0 font-mono text-caption1 tabular-nums text-fg-muted">{m.date}</span>
            <span className="min-w-0 flex-1 truncate text-footnote text-fg">{m.label}</span>
            <span className="shrink-0 truncate text-caption2 text-fg-subtle">{typeName(m.serviceTypeId)}</span>
            <Button
              variant="transparent"
              size="small"
              onClick={() => void remove(m)}
              aria-label={`Delete milestone ${m.label}`}
              className="shrink-0 text-danger-11"
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        ))}
        {failed.has("list") ? (
          <ErrorNote>Couldn't load the milestones.</ErrorNote>
        ) : (
          list.length === 0 && <p className="text-caption2 text-fg-subtle">No milestones yet.</p>
        )}
      </div>
      {typesUnread && (
        <ErrorNote>Couldn't load the service type names, so only Every service type can be picked.</ErrorNote>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-caption2 text-fg-subtle">
          Date
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            aria-label="Milestone date"
            className="rounded-md border border-line-strong bg-field px-2.5 py-1 text-footnote text-fg"
          />
        </label>
        <label className="flex min-w-40 flex-1 flex-col gap-1 text-caption2 text-fg-subtle">
          Label
          <Input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void add();
            }}
            placeholder="Moved to two services"
            aria-label="Milestone label"
            maxLength={MAX_LABEL_LENGTH}
          />
        </label>
        <label className="flex flex-col gap-1 text-caption2 text-fg-subtle">
          Applies to
          <Select value={typeId} onValueChange={setTypeId}>
            <SelectTrigger aria-label="Milestone service type" className="h-8 text-footnote">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={EVERY_TYPE}>Every service type</SelectItem>
              {types.map((t) => (
                <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <Button variant="accent" size="small" disabled={!date || !label.trim() || saving} onClick={() => void add()}>
          <PlusIcon className="size-3.5" /> Add
        </Button>
      </div>
    </div>
  );
}
