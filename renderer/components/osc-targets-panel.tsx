import { applyReplyUnlessPushed, invoke as ipc, onNotification } from "../lib/api";
import { useResyncOn, useSavedState } from "@renderer/lib/use-resync-on";
import { useNameDraft } from "@renderer/lib/use-name-draft";
import { useEffect, useState, type ChangeEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Input,
  Switch,
  NumberInput,
  InfoHint,
  toast,
} from "../components/ui";
import { TrashIcon, Loader2Icon } from "lucide-react";
import { cn } from "../lib/cn";
import { WIDE_PANEL_ATTR } from "./integration-dialog-size";
import { TargetBadge } from "./connection-badge";
import { IntegrationRowList, ListSettingRow } from "./integration-row-list";
import { TestResult, useConnectionTest, type TestOutcome } from "./test-result";
import { errorMessage } from "@main/services/errors";
import { TARGET_NAME_MAX, TARGET_TEXT_MAX } from "@main/services/target-list";
import { logFailure } from "../lib/report-failure";
import { writeTo } from "../lib/optimistic";

/** Where the server pushes the list each save also answers with. */
const CHANGED = "osc:targets-changed";
/** What each field shows when the target has never stored it. */
const CONFIG_DEFAULTS = { host: "", port: 8000, subscribeAddress: "", subscribeIntervalSec: 9 };

function TargetCard({ target, onChange }: { target: OscTarget; onChange: (t: OscTarget[]) => void }) {
  // A refused rename, or an emptied field, puts the saved name back (useNameDraft).
  const name = useNameDraft(target.name, (renamed) => patch({ name: renamed }));
  // Each field follows its own saved value and nothing else: another window's change
  // reaches an open card, and another field's save answering does not put back what
  // is being typed in this one.
  const [host, setHost] = useSavedState(String(target.config.host ?? ""));
  const [port, setPort] = useSavedState(Number(target.config.port ?? CONFIG_DEFAULTS.port));
  const [sub, setSub] = useSavedState(String(target.config.subscribeAddress ?? ""));
  const [subSec, setSubSec] = useSavedState(Number(target.config.subscribeIntervalSec ?? CONFIG_DEFAULTS.subscribeIntervalSec));
  const test = useConnectionTest(
    () => ipc<TestOutcome>("osc:testTarget", { id: target.id }),
    (err) => logFailure("osc", "test target", err, target.id),
  );

  /** Resolves false when the save was refused, after saying so. */
  async function patch(p: Record<string, unknown>): Promise<boolean> {
    try {
      await applyReplyUnlessPushed(CHANGED, () => ipc<OscTarget[]>("osc:updateTarget", { id: target.id, patch: p }), onChange);
      return true;
    } catch (err) {
      toast.error(`Failed to save: ${errorMessage(err)}`);
      logFailure("osc", "save target", err, target.id);
      return false;
    }
  }
  const patchConfig = (p: Record<string, unknown>) => {
    // A Test answers for the address it ran against. A field left as it was is no
    // edit — a blur saves it all the same — so only a changed one takes the answer down.
    if (Object.entries(p).some(([k, v]) => ((target.config as Record<string, unknown>)[k] ?? (CONFIG_DEFAULTS as Record<string, unknown>)[k]) !== v)) test.invalidate();
    return patch({ config: p });
  };

  async function handleRemove() {
    try {
      await applyReplyUnlessPushed(CHANGED, () => ipc<OscTarget[]>("osc:removeTarget", { id: target.id }), onChange);
    } catch (err) {
      toast.error(`Failed to remove: ${errorMessage(err)}`);
      logFailure("osc", "remove", err);
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <Input
          value={name.draft}
          onChange={(e: ChangeEvent<HTMLInputElement>) => name.setDraft(e.target.value)}
          onBlur={name.commit}
          maxLength={TARGET_NAME_MAX}
          placeholder="Target name"
          className="w-40 min-w-0"
          aria-label="Target name"
        />
        <div className="flex-1 min-w-0" />
        <TargetBadge connection={target.connection} message={target.message} connectedWord="Active" />
        <Switch checked={target.enabled} onCheckedChange={(v) => patch({ enabled: v })} aria-label={`Enable ${target.name}`} />
        <Button variant="transparent" size="small" iconOnly onClick={handleRemove} aria-label="Remove target">
          <TrashIcon className="size-3.5 text-red-10" />
        </Button>
      </div>

      <div className="flex items-center gap-2 pl-1">
        <Input
          value={host}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setHost(e.target.value)}
          onBlur={() => patchConfig({ host: host.trim() })}
          maxLength={TARGET_TEXT_MAX}
          placeholder="192.168.1.50"
          className="flex-1 min-w-0"
          aria-label="Host"
        />
        <NumberInput value={port} onChange={setPort} onCommit={(n) => patchConfig({ port: n })} min={1} max={65535} className="w-44" aria-label="Port" />
      </div>

      <div className="flex items-center gap-2 pl-1">
        <Input
          value={sub}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setSub(e.target.value)}
          onBlur={() => patchConfig({ subscribeAddress: sub.trim() })}
          maxLength={TARGET_TEXT_MAX}
          placeholder="Subscribe/keepalive address (optional, e.g. /xremote)"
          className="flex-1 min-w-0"
          aria-label="Subscribe address"
        />
        <NumberInput value={subSec} onChange={setSubSec} onCommit={(n) => patchConfig({ subscribeIntervalSec: n })} min={1} max={60} suffix="s" className="w-28" aria-label="Subscribe interval seconds" />
        <InfoHint>
          Optional. Some gear (e.g. Behringer/Midas) only sends feedback while it keeps hearing from a
          subscriber — enter the address it expects (like /xremote) and how often to send it. Leave blank
          if your device pushes state on its own.
        </InfoHint>
      </div>

      <div className="flex items-center gap-2 pl-1">
        <Button variant="transparent" size="small" onClick={test.test} disabled={test.testing}>
          {test.testing ? <Loader2Icon className="size-3.5 text-gray-9 animate-spin" /> : null}
          Test
        </Button>
        {test.result !== null && <TestResult result={test.result} />}
      </div>
    </div>
  );
}

export function OscTargetsPanel({ className }: { className?: string }) {
  const queryClient = useQueryClient();
  const targetsQuery = useQuery({
    queryKey: ["osc:listTargets"],
    queryFn: () => ipc<OscTarget[]>("osc:listTargets"),
    retry: 1,
  });
  const portQuery = useQuery({
    queryKey: ["osc:getFeedbackPort"],
    queryFn: () => ipc<{ port: number }>("osc:getFeedbackPort"),
  });

  const targets = targetsQuery.data ?? [];
  const [portInput, setPortInput] = useState(9000);
  useResyncOn([portQuery.data], () => {
    if (portQuery.data) setPortInput(portQuery.data.port);
  });

  useEffect(() => {
    return onNotification(CHANGED, (p) => {
      queryClient.setQueryData(["osc:listTargets"], p as OscTarget[]);
    });
  }, [queryClient]);

  function applyUpdate(next: OscTarget[]) {
    queryClient.setQueryData(["osc:listTargets"], next);
  }

  async function handleAdd() {
    try {
      await applyReplyUnlessPushed(CHANGED, () => ipc<OscTarget[]>("osc:addTarget", {}), applyUpdate);
    } catch (err) {
      toast.error(`Failed to add target: ${errorMessage(err)}`);
      logFailure("osc", "add target", err);
    }
  }

  async function commitPort(port: number) {
    if (port === portQuery.data?.port) return;
    const next = await writeTo(
      queryClient,
      ["osc:getFeedbackPort"],
      () => ipc<{ port: number }>("osc:setFeedbackPort", { port }),
      { tag: "osc", fail: "Failed to set port" },
    );
    // A refused save puts back the port stored NOW, read from the cache as it is at this moment:
    // another save may have landed while this one was out, and the port from when this one
    // started is no longer what is stored.
    setPortInput(next?.port ?? queryClient.getQueryData<{ port: number }>(["osc:getFeedbackPort"])?.port ?? 9000);
    if (next) toast.success(`OSC feedback port set to ${next.port}`);
  }

  const portField = (
    <ListSettingRow title="Feedback port" hint="Local UDP port devices send OSC feedback to.">
      <NumberInput value={portInput} onChange={setPortInput} onCommit={commitPort} min={1} max={65535} className="w-28" aria-label="OSC feedback port" />
    </ListSettingRow>
  );

  const body = (
    <IntegrationRowList
      rows={targets}
      rowKey={(t) => t.id}
      renderRow={(t) => <TargetCard target={t} onChange={applyUpdate} />}
      loading={targetsQuery.isLoading}
      error={targetsQuery.error}
      onRetry={() => void targetsQuery.refetch()}
      noun="OSC targets"
      logTag="osc"
      empty={{ title: "No OSC targets", hint: "Add a target device to send OSC from custom-layout buttons." }}
      addLabel="Add target"
      onAdd={handleAdd}
    />
  );

  return (
    // Host + port, then subscribe address + interval: ~520px of row that cannot
    // wrap without looking broken, so this panel's dialog takes the wide
    // variant. The marker is what integration-dialog-size.test.tsx reads off the
    // rendered page, so the width and the panel cannot drift apart.
    <div className={cn("flex flex-col gap-0", className)} {...{ [WIDE_PANEL_ATTR]: "" }}>
      {portField}
      {body}
    </div>
  );
}
