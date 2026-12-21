// The inspector's controls for a Mic slots widget: which board it shows, a way to
// make one, and a link to the page where boards are edited.
//
// A widget used to carry its own slots (or embed a screen's); it now points at a
// board, the same set of layouts a slots screen can show, so the slots are edited
// in one place for every screen and widget.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { AppLink } from "../app/app-link";
import { useRouterHandle } from "../lib/use-search-param";
import { Button, Input, toast } from "../components/ui";
import { invoke } from "../lib/api";
import { errorMessage } from "@main/services/errors";
import { gridBoardId, pointedGrid } from "@main/services/slot-boards";
import { Row, RowNumber, RowSelect } from "./inspector-rows";
import { QUIET_LINK } from "../lib/link-classes";
import { cn } from "../lib/cn";
import { logFailure } from "../lib/report-failure";
import { useLatestRef } from "../lib/use-latest-ref";

type GridConfig = Extract<LayoutObjectConfig, { type: "slots-grid" }>;

const NONE = "__none__";
const NEW = "__new__";

/** Which other screens and widgets show the board: editing it changes them too. */
function AlsoOn({ board, objectId }: { board: SlotBoardDTO | undefined; objectId: string }) {
  const others = (board?.shownOn ?? []).filter((s) => !(s.kind === "object" && s.id === objectId));
  if (others.length === 0) return null;
  return (
    <p className="text-caption2 text-fg-muted leading-snug" data-also-on>
      Also on: {others.map((s) => (s.kind === "object" ? `${s.name} (widget)` : s.name)).join(", ")}. Editing this board changes them too.
    </p>
  );
}

export function SlotsGridBoard({
  objectId,
  config,
  onConfig,
}: {
  objectId: string;
  config: GridConfig;
  onConfig: (c: LayoutObjectConfig) => void;
}) {
  const qc = useQueryClient();
  // The link is a router link wherever there is a router; a page rendered alone (a
  // test, a preview) gets the same address as a plain anchor.
  const router = useRouterHandle();
  const { data: boards = [], error } = useQuery({ queryKey: ["boards:list"], queryFn: () => invoke<SlotBoardDTO[]>("boards:list") });
  const current = gridBoardId(config, objectId);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // State lags a render behind, so two Enters in one tick both read busy as false.
  const creating = useRef(false);
  // The config as of now: create() awaits, and an edit made meanwhile must not be
  // overwritten by the one captured when it started.
  const latest = useLatestRef(config);

  async function create() {
    const trimmed = name.trim();
    if (!trimmed || creating.current) return;
    creating.current = true;
    setBusy(true);
    try {
      const made = await invoke<{ id: string; boards: SlotBoardDTO[] }>("boards:create", { name: trimmed });
      qc.setQueryData(["boards:list"], made.boards);
      onConfig(pointedGrid(latest.current, made.id));
      setNaming(false);
      setName("");
    } catch (err) {
      toast.error(`Couldn't create the board: ${errorMessage(err)}`);
      logFailure("slots", "create the board", err);
    } finally {
      creating.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <RowSelect
        label="Board"
        hint="The set of slots this widget shows. Screens and other widgets can show the same board."
        value={naming ? NEW : (current ?? NONE)}
        options={[
          { value: NONE, label: "None" },
          ...boards.map((b) => ({ value: b.id, label: b.name })),
          // A widget whose board is not in the list (deleted elsewhere) still reads as it is.
          ...(current && !boards.some((b) => b.id === current) ? [{ value: current, label: "Unknown board" }] : []),
          { value: NEW, label: "New board…" },
        ]}
        onChange={(v) => {
          if (v === NEW) setNaming(true);
          else {
            setNaming(false);
            onConfig(pointedGrid(config, v === NONE ? null : v));
          }
        }}
      />
      {current && (
        <AlsoOn board={boards.find((b) => b.id === current)} objectId={objectId} />
      )}
      {error != null && <p className="text-caption2 text-danger-11">Couldn't load the boards: {errorMessage(error)}.</p>}
      {naming && (
        <Row label="Name" hint="The board is made now, and stays if you discard this layout">
          <div className="flex items-center gap-1.5">
            <Input
              value={name}
              autoFocus
              aria-label="New board name"
              placeholder="Pastors widget"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
            <Button variant="accent" size="small" disabled={!name.trim() || busy} onClick={() => void create()}>
              Create
            </Button>
          </div>
        </Row>
      )}
      <RowNumber
        label="Display width"
        hint="This widget's active width in inches, for a board aligned to chargers. Blank leaves it unaligned."
        value={config.displayWidthIn ?? config.slotsLayout?.displayWidthIn ?? null}
        step={0.25}
        min={1}
        suffix="in"
        placeholder="Not set"
        onChange={(n) => onConfig(pointedGrid(config, current, n))}
        onUnset={() => onConfig(pointedGrid(config, current, null))}
      />
      {current && (
        router ? (
          <AppLink to="/mic-slots" search={{ board: current } as never} className={cn(QUIET_LINK, "text-caption1")}>
            Edit in Mic slots
          </AppLink>
        ) : (
          <a href={`/mic-slots?board=${encodeURIComponent(current)}`} className={cn(QUIET_LINK, "text-caption1")}>
            Edit in Mic slots
          </a>
        )
      )}
    </>
  );
}
