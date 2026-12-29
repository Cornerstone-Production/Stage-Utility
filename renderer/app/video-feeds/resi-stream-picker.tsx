// resi-stream-picker.tsx: choosing which encoder or decoder a Resi feed shows.

import { useQuery } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";
import { useId } from "react";

import type { ResiDeviceKind, ResiFeedDevice, ResiFeedsDTO, ResiInventoryDTO } from "@main/types/resi";
import { Button, ErrorNote, Radio, RadioGroup } from "../../components/ui";
import { invoke } from "../../lib/api";
import { Mono } from "../../main/stageplots/mono";
import { resiListOf } from "../../main/video/use-resi-feed";
import { formatText } from "../resi/resi-text";

export interface ResiChoice {
  device: ResiDeviceKind;
  id: string;
}

const WORD: Record<ResiDeviceKind, string> = { encoder: "Encoder", decoder: "Decoder" };
const STATE: Record<ResiFeedDevice["state"], string> = { live: "Live", "off-air": "Off air", "stopped-reporting": "Stopped reporting", "no-stream": "No stream found" };
const keyOf = (c: ResiChoice): string => `${c.device}:${c.id}`;

/** Every device on the account, watched or not. Choosing one hands back its name too. */
export function ResiStreamPicker({ feeds, value, onChange }: { feeds: ResiFeedsDTO | null; value: ResiChoice | null; onChange: (choice: ResiChoice, name: string) => void }) {
  const group = useId();
  const { data, error, isFetching, refetch } = useQuery({ queryKey: ["resi:inventory"], queryFn: () => invoke<ResiInventoryDTO>("resi:inventory"), retry: false });
  const devices = (["encoder", "decoder"] as const).flatMap((device) =>
    (data?.[device === "encoder" ? "encoders" : "decoders"] ?? []).map((d, i) => ({ device, id: d.id, name: d.name || `${WORD[device]} ${i + 1}`, now: resiListOf(feeds, device)?.find((f) => f.id === d.id) })),
  );
  const gone = data && value && !devices.some((d) => keyOf(d) === keyOf(value));

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span id={group} className="text-footnote font-medium text-fg">
        Resi streams
      </span>
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <ErrorNote className="min-w-0 flex-1">Couldn&apos;t read the devices from Resi: {error.message}</ErrorNote>
          <Button variant="filled" size="small" onClick={() => void refetch()} disabled={isFetching}>
            Try again
          </Button>
        </div>
      )}
      {isFetching && !data && (
        <span role="status" className="flex items-center gap-1.5 text-caption1 text-fg-subtle">
          <Loader2Icon className="size-3.5 animate-spin" /> Reading the devices from Resi
        </span>
      )}
      {gone && <span className="text-caption1 text-warn-11">Resi no longer lists the {value.device} this feed was set to.</span>}
      {data && devices.length === 0 && <span className="text-caption1 text-fg-subtle">There are no encoders or decoders on this account.</span>}
      <RadioGroup
        aria-labelledby={group}
        value={value ? keyOf(value) : ""}
        onValueChange={(key) => {
          const d = devices.find((x) => keyOf(x) === key);
          if (d) onChange({ device: d.device, id: d.id }, d.name);
        }}
        className="grid min-w-0 gap-1.5"
      >
        {devices.map(({ device, id, name, now }) => (
          <label
            key={`${device}:${id}`}
            className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-2 rounded-[7px] border border-line p-2 hover:bg-fill has-[[aria-checked=true]]:border-focus has-[[aria-checked=true]]:bg-fill"
          >
            <Radio value={`${device}:${id}`} className="mt-0.5" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="block text-footnote font-semibold text-fg">{name}</span>
              <span className="block text-caption1 text-fg-muted">{[now?.site, WORD[device], now?.event && `Current event: ${now.event}`].filter(Boolean).join(" · ")}</span>
              {now && <span className="block text-caption1 text-fg">{now.format ? <Mono text={formatText(now.format)} /> : STATE[now.state]}</span>}
            </span>
          </label>
        ))}
      </RadioGroup>
      <span className="text-caption1 text-fg-muted">Resi streams play with the Video relay on or off. Each screen showing one downloads its own 6 to 7 Mbps.</span>
    </div>
  );
}
