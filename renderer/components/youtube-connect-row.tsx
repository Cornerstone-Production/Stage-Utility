// youtube-connect-row.tsx — the "oauth-device" ConfigField for YouTube.
//
// Renders one of four states off GET /api/integrations/youtube/connect and
// polls it every 2 seconds while pending — nothing else on the card needs to
// move, so the polling starts and stops with this one row rather than living
// higher up. react-query's own `refetchInterval` owns the polling (it already
// stops on unmount, the same reason the Automation page's cue-state poll uses
// it), so the row itself only decides WHETHER to keep polling: "pending",
// forever, and nothing else. The "Paste a token instead" disclosure keeps the
// old password field reachable underneath, unchanged, for the OAuth Playground
// path.

import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import { useServerNow } from "../lib/server-clock";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke, type IpcChannel } from "../lib/api";
import { errorMessage } from "@main/services/errors";
import { formatHms } from "@main/services/duration-format";
import { isMask } from "@main/services/mask";
import { Button, Input } from "./ui";

type ConnectStatus =
  | { status: "idle" }
  | { status: "pending"; userCode: string; verificationUrl: string; expiresAt: number }
  | { status: "connected"; channelTitle?: string | null }
  | { status: "error"; message: string };

const POLL_MS = 2000;
const QUERY_KEY = ["youtube-connect-status"];

interface YouTubeConnectRowProps {
  /** The saved client id/secret are blank, or the card has unsaved changes to
   *  them — either way there is nothing yet for Connect to use. */
  disabled: boolean;
  disabledHint: string;
  /** The integration's current error, from the card's live state, or null. A
   *  token on file can still be refused (the check right after Connect, or a
   *  revoke later), and a bare "Connected" over that is what the operator must
   *  not read. */
  problem?: string | null;
  /** The raw `refreshToken` field, so the disclosure below can still edit a
   *  hand-pasted token without a schema change. */
  rawValue: unknown;
  onRawChange: (v: string) => void;
  /** How often to poll while pending. Overridable so a test can prove polling
   *  starts and stops without waiting out the real 2s cadence. */
  pollMs?: number;
}

function formatCountdown(expiresAt: number, now: number): string {
  // A pairing code lives minutes, and the row has room for "m:ss" only.
  return formatHms((expiresAt - now) / 1000, { hours: "never" });
}

export function YouTubeConnectRow({
  disabled,
  disabledHint,
  problem = null,
  rawValue,
  onRawChange,
  pollMs = POLL_MS,
}: YouTubeConnectRowProps) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);

  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => invoke<ConnectStatus>("youtube:connectStatus"),
    // Only "pending" ever needs another look — idle, connected and error are
    // all terminal until an action (Connect, Cancel, Disconnect, Try again)
    // changes them, and those write the cache directly rather than waiting
    // for the next tick.
    refetchInterval: (query) => (query.state.data?.status === "pending" ? pollMs : false),
  });
  const state: ConnectStatus = data ?? { status: "idle" };

  // The countdown's own tick, independent of the status poll, and on the
  // SERVER's clock — `expiresAt` is the server's deadline, so a console an hour
  // out would count down to the wrong one. Reads the page's clock rather than
  // subscribing for itself: this row only ever renders inside the operator
  // shell, whose context bar feeds that clock on every page.
  const now = useServerNow(1000, state.status === "pending");

  async function run(channel: IpcChannel): Promise<void> {
    setBusy(true);
    try {
      const next = await invoke<ConnectStatus>(channel);
      queryClient.setQueryData(QUERY_KEY, next);
    } catch (err) {
      queryClient.setQueryData(QUERY_KEY, { status: "error", message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex w-80 max-sm:w-full flex-col gap-2">
      {state.status === "idle" && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="small"
            variant="accent"
            onClick={() => void run("youtube:connectStart")}
            disabled={disabled || busy}
          >
            {busy && <Loader2Icon className="size-3.5 animate-spin" />}
            Connect YouTube
          </Button>
          <span className="text-caption1 text-fg-muted">{disabled ? disabledHint : "Not connected"}</span>
        </div>
      )}

      {state.status === "pending" && (
        <div className="flex flex-col gap-1">
          <div className="font-mono text-lg tracking-widest">{state.userCode}</div>
          <div className="text-caption1 text-fg-muted">Enter this code at google.com/device</div>
          <div className="text-caption1 text-fg-muted">Expires in {formatCountdown(state.expiresAt, now)}</div>
          <Button
            size="small"
            variant="transparent"
            className="self-start"
            onClick={() => void run("youtube:connectCancel")}
            disabled={busy}
          >
            Cancel
          </Button>
        </div>
      )}

      {state.status === "connected" && problem && (
        // The token is on file, so Reconnect and Disconnect stay.
        <span className="text-body text-red-10">{problem}</span>
      )}

      {state.status === "connected" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body">
            Connected{state.channelTitle ? ` — ${state.channelTitle}` : ""}
          </span>
          <Button
            size="small"
            variant="transparent"
            onClick={() => void run("youtube:connectStart")}
            disabled={disabled || busy}
          >
            Reconnect
          </Button>
          <Button
            size="small"
            variant="transparent"
            onClick={() => void run("youtube:connectDisconnect")}
            disabled={busy}
          >
            Disconnect
          </Button>
        </div>
      )}

      {state.status === "error" && (
        <div className="flex flex-col gap-1">
          <span className="text-body text-red-10">{state.message}</span>
          <Button
            size="small"
            variant="accent"
            className="self-start"
            onClick={() => void run("youtube:connectStart")}
            disabled={disabled || busy}
          >
            Try again
          </Button>
        </div>
      )}

      <button
        type="button"
        className="self-start text-caption1 text-accent underline underline-offset-2 hover:text-accent-hover"
        onClick={() => setShowPaste((v) => !v)}
      >
        Paste a token instead
      </button>
      {showPaste && (
        <Input
          type="password"
          autoComplete="new-password"
          // A stored token arrives as the mask. The field starts empty and shows the mask as its
          // placeholder, so typing replaces nothing and appends to nothing: only what the operator
          // typed is sent.
          value={typed ?? (typeof rawValue === "string" && !isMask(rawValue) ? rawValue : "")}
          onChange={(e) => {
            setTyped(e.target.value);
            onRawChange(e.target.value);
          }}
          placeholder={typeof rawValue === "string" && isMask(rawValue) ? rawValue : "Refresh Token"}
          aria-label="Refresh Token"
          className="w-80 max-sm:w-full"
        />
      )}
    </div>
  );
}
