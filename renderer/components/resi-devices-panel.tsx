import { parseWatch, RESI_LABEL_MAX } from "@main/services/resi-watch";
import type { ResiDeviceKind, ResiInventoryDTO, ResiWatch, ResiWatchEntry } from "@main/types/resi";
import { isMask } from "@main/services/mask";
import { useQuery } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";
import { useState } from "react";
import { invoke } from "../lib/api";
import { sameRows, usePanelSave } from "./integration-panel-helpers";
import { Button, Checkbox, ErrorNote, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui";

const KINDS = [
  { kind: "encoder", title: "Encoders", word: "Encoder" },
  { kind: "decoder", title: "Decoders", word: "Decoder" },
] as const satisfies readonly { kind: ResiDeviceKind; title: string; word: string }[];

const HEADING = "text-caption2 font-semibold uppercase tracking-wider text-gray-9";

/** A device as the panel edits it. One that is turned off keeps what was typed for it until the panel closes. */
interface Row extends ResiWatchEntry {
  on: boolean;
}
interface Draft {
  encoderMode: ResiWatch["encoderMode"];
  rows: Row[];
}

const draftOf = (watch: ResiWatch): Draft => ({ encoderMode: watch.encoderMode, rows: watch.devices.map((d) => ({ ...d, on: true })) });

/** What Save stores. With every encoder watched, an encoder is only listed to give it a name or a site. */
function watchOf({ encoderMode, rows }: Draft): ResiWatch {
  const kept = rows.filter((r) => (r.kind === "encoder" && encoderMode === "all" ? r.name.trim() || r.site.trim() : r.on));
  return parseWatch({ devices: { encoderMode, devices: kept } });
}

interface PanelProps {
  state: IntegrationState;
  onStateChange: (next: IntegrationState) => void;
}

/** Which encoders and decoders to watch, and what to call them. There is no list to choose from until the sign-in is saved. */
export function ResiDevicesPanel(props: PanelProps) {
  const { username, password } = props.state.config;
  if (username && isMask(password)) return <DevicePicker {...props} />;
  return (
    <div className="flex flex-col gap-1.5">
      <span className={HEADING}>Devices to watch</span>
      <span className="text-caption2 text-gray-9">Save the Resi email and password to choose encoders and decoders.</span>
    </div>
  );
}

/** Stored as config.devices. */
function DevicePicker({ state, onStateChange }: PanelProps) {
  const saved = parseWatch(state.config);
  const [draft, setDraft] = useState<Draft>(() => draftOf(saved));
  const watch = watchOf(draft);
  const dirty = !sameRows(watch, watchOf(draftOf(saved)));
  const { save, saving } = usePanelSave(
    { integrationId: "resi", configKey: "devices", onStateChange, unsavedId: "resi-devices", savedToast: "Resi devices saved.", logTag: "resi", failedWhat: "save the devices" },
    watch,
    dirty,
  );

  const { data: inventory, error, isFetching, refetch } = useQuery({
    queryKey: ["resi:inventory", state.config.username],
    queryFn: () => invoke<ResiInventoryDTO>("resi:inventory"),
    retry: false,
  });

  const all = draft.encoderMode === "all";
  const rowFor = (kind: ResiDeviceKind, id: string) => draft.rows.find((r) => r.kind === kind && r.id === id);
  const patch = (kind: ResiDeviceKind, id: string, change: Partial<Row>) =>
    setDraft((d) => ({
      ...d,
      rows: d.rows.some((r) => r.kind === kind && r.id === id)
        ? d.rows.map((r) => (r.kind === kind && r.id === id ? { ...r, ...change } : r))
        : [...d.rows, { kind, id, name: "", site: "", on: true, ...change }],
    }));
  /** Choosing starts from what was watched, which was all of them. Going back to all keeps which were not, for choosing again. */
  const setMode = (encoderMode: Draft["encoderMode"]) =>
    setDraft((d) => ({
      encoderMode,
      rows: [...d.rows, ...(inventory?.encoders ?? []).filter((e) => !d.rows.some((r) => r.kind === "encoder" && r.id === e.id)).map(({ id }): Row => ({ kind: "encoder", id, name: "", site: "", on: encoderMode === "selected" }))],
    }));

  const groups = KINDS.map(({ kind, title, word }) => {
    const listed = inventory?.[kind === "encoder" ? "encoders" : "decoders"] ?? [];
    // Kept until it is unticked and saved: Resi can drop a device for a day. With every encoder watched there is nothing to keep.
    const gone = kind === "encoder" && all ? [] : draft.rows.filter((r) => r.kind === kind && !listed.some((d) => d.id === r.id));
    const devices = [
      ...listed.map((d, i) => ({ id: d.id, name: d.name || `${word} ${i + 1}`, missing: false })),
      ...gone.map((r) => ({ id: r.id, name: r.name || r.id, missing: inventory !== undefined })),
    ].map((d) => ({ ...d, kind, word, watched: (kind === "encoder" && all) || rowFor(kind, d.id)?.on === true }));
    return { kind, title, devices };
  });
  const watched = groups.flatMap((g) => g.devices.filter((d) => d.watched));

  return (
    <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className={HEADING}>Devices to watch</span>
        <span className="text-caption2 text-gray-9">Choose which devices appear on the Resi page and in the layout editor. Resi reads Live while a watched encoder is streaming.</span>
      </div>
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <ErrorNote className="min-w-0 flex-1">Couldn&apos;t read the devices from Resi: {error.message}</ErrorNote>
          <Button variant="filled" size="small" onClick={() => void refetch()} disabled={isFetching}>
            Try again
          </Button>
        </div>
      )}
      {isFetching && !inventory && (
        <span role="status" className="flex items-center gap-1.5 text-caption2 text-gray-9">
          <Loader2Icon className="size-3.5 animate-spin" /> Reading the devices from Resi
        </span>
      )}
      <Select value={draft.encoderMode} onValueChange={(v: string) => setMode(v as Draft["encoderMode"])} disabled={!inventory}>
        <SelectTrigger className="w-48" aria-label="Encoder selection">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All encoders</SelectItem>
          <SelectItem value="selected">Selected encoders</SelectItem>
        </SelectContent>
      </Select>
      <div className="grid gap-3 sm:grid-cols-2">
        {groups.map(({ kind, title, devices }) => (
          <div key={kind} role="group" aria-label={title} className="flex min-w-0 flex-col gap-1.5">
            <span className="text-footnote font-medium text-fg">{title}</span>
            {inventory && devices.length === 0 && <span className="text-caption2 text-gray-9">None on this account.</span>}
            {devices.map((d) => (
              <label key={d.id} className="flex min-w-0 items-center gap-2 text-footnote text-fg">
                <Checkbox checked={d.watched} disabled={kind === "encoder" && all} onCheckedChange={(on) => patch(kind, d.id, { on: on === true })} />
                <span className="min-w-0 truncate">{d.name}</span>
                {d.missing && <span className="shrink-0 text-caption2 text-danger-11">Resi no longer lists this</span>}
              </label>
            ))}
          </div>
        ))}
      </div>
      {watched.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className={HEADING}>Device labels</span>
          {watched.map((d) => (
            <div key={`${d.kind}:${d.id}`} className="grid items-center gap-1.5 sm:grid-cols-3">
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-footnote font-medium text-fg">{d.name}</span>
                <span className="text-caption2 text-gray-9">{d.word}</span>
              </span>
              {(["name", "site"] as const).map((key) => (
                <Input
                  key={key}
                  value={rowFor(d.kind, d.id)?.[key] ?? ""}
                  maxLength={RESI_LABEL_MAX}
                  placeholder={key === "name" ? "Friendly name" : "Site label"}
                  aria-label={`${d.name} ${key === "name" ? "friendly name" : "site label"}`}
                  onChange={(e) => patch(d.kind, d.id, { [key]: e.target.value })}
                />
              ))}
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        <Button variant="transparent" size="small" onClick={() => setDraft(draftOf(saved))} disabled={!dirty}>
          Discard
        </Button>
        <Button variant="filled" size="small" onClick={() => void save()} disabled={!dirty}>
          {saving ? <Loader2Icon className="size-3.5 animate-spin" /> : null} Save devices
        </Button>
      </div>
    </fieldset>
  );
}
