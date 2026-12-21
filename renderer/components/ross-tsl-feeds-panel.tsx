import { usePeopleCountState } from "../main/use-people-count-state";
import { type ChangeEvent } from "react";
import {
  Button,
  Input,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
  NumberInput,
  InfoHint,
} from "./ui";
import { PlusIcon, TrashIcon, Loader2Icon } from "lucide-react";
import { feedId, useRepeaterRows } from "./integration-panel-helpers";
import { WIDE_PANEL_ATTR } from "./integration-dialog-size";

// ---- Ross TSL feeds editor --------------------------------------------------

interface TslFeed {
  id: string;
  metric: "attendance" | "occupancy";
  zoneId: string | null;
  displayIndex: number;
  prefix?: string;
  suffix?: string;
}

const TSL_MAX_INDEX = 126;

/** The smallest TSL address no feed uses (126 when all are taken): two feeds on one address write the same tile. */
export function firstFreeTslIndex(taken: readonly number[]): number {
  const used = new Set(taken);
  let n = 0;
  while (used.has(n) && n < TSL_MAX_INDEX) n++;
  return n;
}

// Maps each people count (attendance/occupancy, building total or a zone) to a
// TSL display address on the Ross multiviewer. Stored as non-secret config.feeds.
export function RossTslFeedsPanel({
  state,
  onStateChange,
}: {
  state: IntegrationState;
  onStateChange: (next: IntegrationState) => void;
}) {
  const people = usePeopleCountState();
  const zones = people?.zones ?? [];
  const { rows: feeds, update, remove, add, save, saving } = useRepeaterRows<TslFeed>({
    integrationId: "ross-tsl",
    configKey: "feeds",
    state,
    onStateChange,
    // Defaulted on the way in, the same as the ProPresenter instances: prefix and
    // suffix are optional in storage and always shown as "", so typing into one
    // and clearing it again wrote a key a feed saved by an older build never had
    // — and the dialog would then claim unsaved work over an unchanged feed.
    defaults: { prefix: "", suffix: "" },
    unsavedId: "ross-tsl-feeds",
    savedToast: "TSL feeds saved.",
    logTag: "tsl",
    failedWhat: "save feeds",
  });
  const addFeed = () =>
    add((prev) => ({ id: feedId(), metric: "attendance", zoneId: null, displayIndex: firstFreeTslIndex(prev.map((f) => f.displayIndex)), prefix: "", suffix: "" }));

  return (
    // Metric + zone + TSL # + prefix + suffix is ~620px of row and the widest
    // unbreakable line in any integration, so this panel's dialog takes the wide
    // variant. The marker is what integration-dialog-size.test.tsx reads off the
    // rendered page, so the width and the panel cannot drift apart.
    <div className="flex flex-col gap-2" {...{ [WIDE_PANEL_ATTR]: "" }}>
      <span className="flex items-center gap-1.5 text-caption2 font-semibold uppercase tracking-wider text-gray-9">
        Multiviewer feeds
        <InfoHint>
          Each feed drives one multiviewer tile. Pick the metric (Attendance = total counted; In room =
          occupancy) and a zone (or building total), set TSL # to the tile&apos;s UMD address on the Ross
          (0–126, must match the tile), and optional prefix/suffix wrap the number (e.g. &quot;In room: &quot; … &quot; ppl&quot;).
        </InfoHint>
      </span>
      {feeds.length === 0 && (
        <span className="text-caption2 text-gray-9">
          Add a feed to drive a multiviewer tile&apos;s text. Set the same TSL address on the Ross tile.
        </span>
      )}
      {feeds.map((f, i) => (
        <div key={f.id} className="flex flex-wrap items-center gap-1.5">
          <Select value={f.metric} onValueChange={(v: string) => update(i, { metric: v as TslFeed["metric"] })}>
            <SelectTrigger className="w-32" aria-label="Metric"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="attendance">Attendance</SelectItem>
              <SelectItem value="occupancy">In room</SelectItem>
            </SelectContent>
          </Select>
          <Select value={f.zoneId ?? ""} onValueChange={(v: string) => update(i, { zoneId: v || null })}>
            <SelectTrigger className="w-36" aria-label="Zone"><SelectValue placeholder="Building total" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="">Building total</SelectItem>
              {zones.map((z) => <SelectItem key={z.id} value={z.id}>{z.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <div className="flex items-center gap-1">
            <span className="text-caption2 text-gray-9">TSL #</span>
            <NumberInput value={f.displayIndex} step={1} min={0} max={TSL_MAX_INDEX} aria-label="TSL number" onChange={(v) => update(i, { displayIndex: Math.round(v) })} className="w-24" />
          </div>
          <Input value={f.prefix ?? ""} onChange={(e: ChangeEvent<HTMLInputElement>) => update(i, { prefix: e.target.value })} placeholder="prefix" aria-label="Prefix" className="w-20" />
          <Input value={f.suffix ?? ""} onChange={(e: ChangeEvent<HTMLInputElement>) => update(i, { suffix: e.target.value })} placeholder="suffix" aria-label="Suffix" className="w-20" />
          <Button variant="transparent" size="small" iconOnly onClick={() => remove(i)} aria-label="Remove feed">
            <TrashIcon className="size-3.5" />
          </Button>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Button variant="transparent" size="small" onClick={addFeed}>
          <PlusIcon className="size-3.5" /> Add feed
        </Button>
        <Button variant="filled" size="small" onClick={save} disabled={saving}>
          {saving ? <Loader2Icon className="size-3.5 animate-spin" /> : null} Save feeds
        </Button>
      </div>
    </div>
  );
}
