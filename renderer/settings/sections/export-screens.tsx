// Export screens and views: tick any mix, see what the file will hold, download it.
//
// What a tick brings and what the file will hold come from the walk the server's export
// does (collectRefsFrom), over this page's own views, so the sentence is what is in the file.

import { useEffect, useRef, useState } from "react";

import { errorMessage } from "@main/services/errors";
import { joinWithAnd } from "@main/services/plural";
import { collectRefsFrom } from "@main/services/view-refs";
import type { VideoFeed } from "@main/types/video";
import type { Output, View } from "@main/types/views";

import { Button, Callout, ErrorNote, toast } from "../../components/ui";
import { fetchDownload } from "../../lib/api";
import { broughtBy, selectedRoots, withTick, type BundleSelection } from "../../lib/bundle-selection";
import { downloadBlob } from "../../lib/download";
import { Mono } from "../../main/stageplots/mono";
import { counts, Panel, PanelFooter, TickGroup, TickRow } from "./bundle-rows";

const boxId = (screenId: string): string => `export-${screenId}`;
const query = (ids: readonly string[]): string => ids.map(encodeURIComponent).join(",");

export function ExportScreens({ outputs, views, allViews, feeds, onClose }: {
  outputs: readonly Output[];
  /** The views to offer, in the order to list them. */
  views: readonly View[];
  /** Every view here: one that is not offered can still be embedded. */
  allViews: readonly View[];
  /** Null until they have been read; a feed is then named by its id. */
  feeds: readonly Pick<VideoFeed, "id" | "name">[] | null;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState<BundleSelection>({ screens: new Set(), views: new Set() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Closed, replaced or left: a file still being built is given up, not saved to a page that moved on.
  const sent = useRef<AbortController | null>(null);
  useEffect(() => () => sent.current?.abort(), []);

  // Only what is still here: a screen or view removed while the panel is open is not asked for.
  const screens = outputs.filter((o) => picked.screens.has(o.id));
  const chosen: BundleSelection = {
    screens: picked.screens,
    views: new Set(views.filter((v) => picked.views.has(v.id)).map((v) => v.id)),
  };
  const by = broughtBy(outputs, allViews, chosen);
  const roots = selectedRoots(outputs, allViews, chosen);
  const refs = collectRefsFrom(allViews, roots);
  const embedded = allViews.filter((v) => refs.embeddedViewIds.includes(v.id));
  const ticked = views.filter((v) => chosen.views.has(v.id) || by.has(v.id)).length;
  const feedNames = feeds === null ? refs.feedIds : feeds.filter((f) => refs.feedIds.includes(f.id)).map((f) => f.name);

  // An Embedded screen widget keeps working only when its screen is in the file too.
  const missing = new Map(refs.unresolvable.flatMap((u) => {
    const screen = u.kind === "output" ? outputs.find((o) => o.id === u.value && !picked.screens.has(o.id)) : undefined;
    return screen ? [[`${u.viewId}:${screen.id}`, { view: u.viewName, screen }]] : [];
  }));

  const viewCount = roots.length + embedded.length;
  const nothing = screens.length + roots.length === 0;
  const rest = counts([[refs.boardIds.length, "slot board"], [refs.imageFiles.length, "image"], [feedNames.length, "video feed"]], ", ");
  const viewName = (id: string | null) => allViews.find((v) => v.id === id)?.name ?? "nothing";
  const tickScreen = (id: string, on: boolean) => setPicked({ ...picked, screens: withTick(picked.screens, id, on) });

  async function save(): Promise<void> {
    if (busy) return;
    const { signal } = (sent.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      const { filename, blob } = await fetchDownload(
        `/api/outputs/export?screens=${query(screens.map((s) => s.id))}&views=${query([...chosen.views])}`,
        "stage-utility-screens.json",
        signal,
      );
      if (signal.aborted) return;
      downloadBlob(filename, blob);
      toast.success(`Exported ${filename}`);
      onClose();
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      label="Export"
      title="Export screens and views"
      hint="Tick what goes in the file. A screen brings the view it shows, its friendly link and its display options."
      footer={
        <PanelFooter>
          <Button className="text-fg" onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={nothing} aria-disabled={busy || undefined} onClick={() => void save()}>
            {nothing ? "Export" : `Export ${counts([[screens.length, "screen"], [viewCount, "view"]])}`}
          </Button>
        </PanelFooter>
      }
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] items-start gap-4">
        {outputs.length > 0 && (
          <TickGroup
            name="All screens"
            ticked={screens.length}
            total={outputs.length}
            onChange={(on) => setPicked({ ...picked, screens: new Set(on ? outputs.map((o) => o.id) : []) })}
            right={<span className="font-mono">{`${screens.length} of ${outputs.length}`}</span>}
          >
            {outputs.map((o) => (
              <TickRow
                key={o.id}
                boxId={boxId(o.id)}
                name={o.name}
                sub={`Shows ${viewName(o.viewId)}`}
                ticked={picked.screens.has(o.id)}
                onChange={(on) => tickScreen(o.id, on)}
              />
            ))}
          </TickGroup>
        )}
        {views.length > 0 && (
          <TickGroup
            name="All views"
            ticked={ticked}
            total={views.length}
            onChange={(on) => setPicked({ ...picked, views: new Set(on ? views.map((v) => v.id) : []) })}
            right={<span className="font-mono">{`${ticked} of ${views.length}`}</span>}
          >
            {views.map((v) => {
              const names = by.get(v.id);
              return (
                <TickRow
                  key={v.id}
                  name={v.name}
                  sub={names && `Comes with ${joinWithAnd(names)}`}
                  ticked={names !== undefined || chosen.views.has(v.id)}
                  locked={names !== undefined}
                  onChange={(on) => setPicked({ ...picked, views: withTick(picked.views, v.id, on) })}
                />
              );
            })}
          </TickGroup>
        )}
      </div>

      {[...missing].map(([key, { view, screen }]) => (
        <Callout key={key} tone="warn" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span>{view} has an Embedded screen widget showing {screen.name}, which is not ticked. It will need a screen after the import.</span>
          <Button size="small" className="border border-line-strong text-fg" onClick={() => {
            tickScreen(screen.id, true);
            // The offer goes with its press; focus goes to the row it ticked.
            document.getElementById(boxId(screen.id))?.focus();
          }}>
            Tick {screen.name}
          </Button>
        </Callout>
      ))}

      {nothing ? (
        <p className="text-footnote text-fg-muted">Nothing ticked yet.</p>
      ) : (
        <p className="text-footnote text-fg-muted">
          The file will hold <Mono text={counts([[screens.length, "screen"], [viewCount, "view"]], ", ")} />
          {embedded.length > 0 && ` (including ${embedded.map((v) => {
            const names = by.get(v.id) ?? [];
            return `${v.name}, which ${joinWithAnd(names)} ${names.length === 1 ? "embeds" : "embed"}`;
          }).join("; ")})`}
          {rest !== "nothing" && <>, <Mono text={rest} /></>}.
        </p>
      )}
      {feedNames.length > 0 && (
        <Callout tone="warn" >
          The file will hold the network addresses and user names of these video feeds: {feedNames.join(", ")}. Passwords are never in it.
        </Callout>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Panel>
  );
}
