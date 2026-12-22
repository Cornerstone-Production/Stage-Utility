import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, PlusIcon, TrashIcon } from "lucide-react";

import { invoke, onNotification } from "../lib/api";
import { Button, InfoHint, Input, NumberInput, Separator, Switch, toast } from "./ui";
import { useSavedState } from "@renderer/lib/use-resync-on";
import { TARGET_NAME_MAX, TARGET_TEXT_MAX } from "@main/services/target-list";
import { useNameDraft } from "@renderer/lib/use-name-draft";
import { reportFailure } from "../lib/report-failure";
import { WIDE_PANEL_ATTR } from "./integration-dialog-size";
import { TargetBadge } from "./connection-badge";
import { listLoadState, useLogLoadFailure } from "./integration-row-list";

const DEFAULT_PORT = 7788;

/**
 * Run one write and answer whether it landed. A failure is toasted and logged under
 * [rosstalk], never left to reject unhandled, which is what every write on this
 * panel used to do: no toast, and nothing in /log.
 */
async function attempt(verb: string, what: string, fn: () => Promise<void>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    reportFailure("rosstalk", `${verb} ${what}`, err);
    return false;
  }
}

function TargetCard({ target, onChanged }: { target: RossTalkTarget; onChanged: () => void }) {
  // A refused rename, or an emptied field, puts the saved name back (useNameDraft).
  const name = useNameDraft(target.name, (renamed) => patch({ name: renamed }));
  // Each field follows its own saved value and nothing else, so another field's save
  // answering does not put back what is being typed in this one.
  const savedHost = String(target.config.host ?? "");
  const [host, setHost] = useSavedState(savedHost);
  const savedPort = Number(target.config.port ?? DEFAULT_PORT);
  const [port, setPort] = useSavedState(savedPort);
  const [family, setFamily] = useSavedState<RossTalkFamily>(target.config.family ?? "carbonite");
  const [testing, setTesting] = useState(false);

  /** Resolves false when the save was refused, after saying so. The name field puts
   *  the saved name back then; host, port and family keep what was typed. */
  function patch(patchBody: Record<string, unknown>): Promise<boolean> {
    return attempt("save", `target "${target.name}"`, async () => {
      await invoke("rosstalk:updateTarget", { id: target.id, patch: patchBody });
      onChanged();
    });
  }

  async function test() {
    setTesting(true);
    try {
      await attempt("test", `target "${target.name}"`, async () => {
        const r = await invoke<{ ok: boolean; message?: string }>("rosstalk:test", { id: target.id });
        if (r.ok) toast.success(r.message ?? "Reachable");
        else toast.error(r.message ?? "Could not reach the device");
      });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-surface p-3">
      <div className="flex items-center gap-2">
        <Input
          value={name.draft}
          onChange={(e) => name.setDraft(e.target.value)}
          onBlur={name.commit}
          maxLength={TARGET_NAME_MAX}
          className="h-7 flex-1 min-w-0 text-footnote font-medium"
          aria-label="Target name"
        />
        <TargetBadge connection={target.connection} message={target.message} connectedWord="Connected" />
        <Switch
          checked={target.enabled}
          onCheckedChange={(v) => void patch({ enabled: v })}
          aria-label="Enable target"
        />
        <Button
          variant="transparent"
          size="small"
          iconOnly
          aria-label="Remove target"
          onClick={() =>
            void attempt("remove", `target "${target.name}"`, async () => {
              await invoke("rosstalk:removeTarget", { id: target.id });
              onChanged();
            })
          }
        >
          <TrashIcon className="size-3.5 text-red-10" />
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-caption2 text-fg-muted">Host</span>
          <Input
            value={host}
            placeholder="192.168.1.50"
            onChange={(e) => setHost(e.target.value)}
            onBlur={() => host !== savedHost && void patch({ config: { host } })}
            maxLength={TARGET_TEXT_MAX}
            className="h-7 text-footnote"
          />
        </label>
        <label className="flex w-24 shrink-0 flex-col gap-1">
          <span className="text-caption2 text-fg-muted">Port</span>
          <NumberInput
            value={port}
            min={1}
            max={65535}
            onChange={setPort}
            // onChange fires per keystroke; each save reconnects the target.
            onCommit={(v) => v !== savedPort && void patch({ config: { port: v } })}
            className="h-7 text-footnote"
          />
        </label>
        <label className="flex w-40 shrink-0 flex-col gap-1">
          <span className="flex items-center gap-1 text-caption2 text-fg-muted">
            Device
            <InfoHint>
              Carbonite and Ultrix share command names but not their meaning — XPT has different
              syntax on each, and GPI fires a GPI output on a Carbonite but a salvo on an Ultrix.
              Setting this correctly is what stops a command reaching the wrong kind of device.
            </InfoHint>
          </span>
          {/* Left as a raw <select>: RossTalkFamily is a fixed two-value union
              (main/types/rosstalk.ts) that has never grown or shrunk, and a
              missing config.family already resolves to "carbonite" above — the
              stored value can never fall outside these two options. */}
          <select
            value={family}
            onChange={(e) => {
              const v = e.target.value as RossTalkFamily;
              setFamily(v);
              void patch({ config: { family: v } });
            }}
            className="h-7 rounded-md border border-line-strong bg-field px-2.5 py-1 text-footnote text-fg focus:border-focus focus:outline-none focus:ring-1 focus:ring-focus"
            aria-label="Device family"
          >
            <option value="carbonite">Carbonite switcher</option>
            <option value="ultrix">Ultrix router</option>
          </select>
        </label>
        <Button variant="filled" size="small" onClick={() => void test()} disabled={testing}>
          {testing ? <Loader2Icon className="size-3.5 animate-spin" /> : null} Test
        </Button>
      </div>
    </div>
  );
}

/**
 * RossTalk targets + the global simulate switch.
 *
 * Simulate is deliberately the most prominent control here: it is the difference
 * between a rule logging what it would do and a command reaching a live switcher.
 */
export function RossTalkTargetsPanel() {
  const qc = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["rosstalk:targets"],
    queryFn: () => invoke<{ targets: RossTalkTarget[]; simulate: boolean }>("rosstalk:targets"),
    retry: 1,
  });
  const refresh = useCallback(
    () => void qc.invalidateQueries({ queryKey: ["rosstalk:targets"] }),
    [qc],
  );

  // Targets change from the server too (a connection comes up, simulate is toggled
  // elsewhere), so mirror the broadcast rather than relying on local writes.
  useEffect(() => onNotification("rosstalk:targets-changed", refresh), [refresh]);

  const targets = data?.targets ?? [];
  useLogLoadFailure("rosstalk", "RossTalk targets", error);
  const loadState = listLoadState({ loading: isLoading, error, hasRows: targets.length > 0, onRetry: () => void refetch(), noun: "RossTalk targets" });
  const simulate = data?.simulate ?? true;

  return (
    // Host + port + device + test is ~560px of row that cannot wrap, so this
    // panel's dialog takes the wide variant. The marker is what
    // integration-dialog-size.test.tsx reads off the rendered page, so the width
    // and the panel cannot drift apart.
    <div className="flex flex-col gap-3" {...{ [WIDE_PANEL_ATTR]: "" }}>
      <div
        className={
          "flex items-start gap-3 rounded-lg border p-3 " +
          (simulate ? "border-amber-6 bg-amber-2/60" : "border-line bg-surface")
        }
      >
        <div className="flex-1 min-w-0">
          <div className="text-footnote font-medium text-fg">Simulate mode</div>
          <p className="mt-0.5 text-caption1 text-fg-muted">
            {simulate
              ? "Commands are logged, not sent. Nothing reaches your switcher."
              : "Commands are sent to the device. Turn simulate on to test safely."}
          </p>
        </div>
        <Switch
          checked={simulate}
          onCheckedChange={(v) =>
            void attempt("change", "simulate mode", async () => {
              await invoke("rosstalk:setSimulate", { simulate: v });
              refresh();
            })
          }
          aria-label="Simulate mode"
        />
      </div>

      <Separator />

      {loadState ??
        (targets.length === 0 ? (
          <p className="text-caption1 text-fg-muted">
            No targets yet. Add one per Ross device — a Carbonite switcher or an Ultrix router.
          </p>
        ) : (
          targets.map((t) => <TargetCard key={t.id} target={t} onChanged={refresh} />)
        ))}

      {!loadState && <div>
        <Button
          variant="filled"
          size="small"
          onClick={() =>
            void attempt("add", "a target", async () => {
              await invoke("rosstalk:addTarget", {});
              refresh();
            })
          }
        >
          <PlusIcon className="size-3.5" /> Add target
        </Button>
      </div>}
    </div>
  );
}
