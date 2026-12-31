// What is in the picked files, before anything is written.
//
// BatchReview is any number of files of screens and views: tick what to bring in, and say
// whether their video feeds come too. PlanReview is one plan file, with its two decisions:
// which service type here its boards land under, and what to do where its patch variant or a
// preset collides with one here. Slot rows cannot collide: an imported view gets a fresh id,
// so its boards are keys this machine has never used.

import { useState } from "react";

import { joinWithAnd, plural } from "@main/services/plural";
import { bundleRoots } from "@main/services/screen-bundle";
import { collectRefsFrom } from "@main/services/view-refs";
import type { ServiceTypeDTO } from "@main/types/pco";
import type { VideoFeed } from "@main/types/video";
import type { UnresolvableRef, ViewBundle } from "@main/types/view-bundle";
import type { Output } from "@main/types/views";

import { Button, ButtonGroup, ErrorNote, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from "../../components/ui";
import { briefSource } from "../../lib/brief-source";
import { cn } from "../../lib/cn";
import { broughtBy, withTick } from "../../lib/bundle-selection";
import { contentsOf, feedOutcomes, isOpen, keptOf, linksLeftOff, needsHere, type BatchFile, type ImportRequest, type OpenFile } from "../../lib/import-batch";
import { Mono } from "../../main/stageplots/mono";
import { listLoadState, type ListRead } from "../../components/integration-row-list";
import { counts, Group, Panel, PanelFooter, Row, Rows, TickGroup, TickRow } from "./bundle-rows";
import { needRows, RebindList } from "./import-result";

/** What comes along with one file's views. */
function comesWith(bundle: ViewBundle): [number, string][] {
  const c = contentsOf(bundle);
  return [[c.slotSets, "slot board"], [c.notes, "note"], [c.images, "image"], [c.targets, "OSC or RossTalk target"]];
}

/** The rows a view's own things are listed in; a plan file says more about its boards. */
function ContentRows({ bundle, slots }: { bundle: ViewBundle; slots: string }) {
  const c = contentsOf(bundle);
  return (
    <>
      {c.slotSets > 0 && <Row label="Slot rows" sub={slots} tag={String(c.slotSets)} />}
      {c.notes > 0 && <Row label="Notes and checklists" sub="keyed to their objects" tag={String(c.notes)} />}
      {c.images > 0 && <Row label="Images" sub="identical ones are shared, not duplicated" tag={String(c.images)} />}
      {c.targets > 0 && <Row label="OSC and RossTalk targets" sub="a local one of the same id is kept" tag={String(c.targets)} />}
    </>
  );
}

const slug = (s: string) => <span className="font-mono">/{s}</span>;

function FileTicks({ file, alone, leftOff, onChange }: {
  file: OpenFile;
  alone: boolean;
  leftOff: ReturnType<typeof linksLeftOff>;
  onChange: (include: OpenFile["include"]) => void;
}) {
  const { bundle, include } = file;
  const screens = bundle.screens ?? [];
  const by = broughtBy(screens, bundle.views, include);
  const names = new Map(bundle.views.map((v) => [v.id, v.name]));
  const contents = counts(comesWith(keptOf(file)), ", ");
  return (
    <div>
      <TickGroup
        name={<span className={cn("text-fg", !alone && "font-mono")}>{alone ? "All" : file.name}</span>}
        ticked={include.screens.size + bundle.views.filter((v) => include.views.has(v.id) || by.has(v.id)).length}
        total={screens.length + bundle.views.length}
        onChange={(on) => onChange({
          screens: new Set(on ? screens.map((s) => s.id) : []),
          views: new Set(on ? bundle.views.map((v) => v.id) : []),
        })}
        right={!alone && `from ${bundle.source?.server ?? "an unnamed server"}`}
      >
        {screens.map((s) => {
          const first = leftOff.get(s);
          return (
            <TickRow
              key={s.id}
              name={s.name}
              sub={`Screen, shows ${names.get(s.viewId ?? "") ?? "nothing"}`}
              warn={first === undefined
                ? undefined
                : first === null
                  ? <>The link {slug(s.slug!)} is in use here, so it is left off</>
                  : <>The link {slug(s.slug!)} goes to {first}, so it is left off</>}
              dim
              ticked={include.screens.has(s.id)}
              onChange={(on) => onChange({ ...include, screens: withTick(include.screens, s.id, on) })}
            />
          );
        })}
        {bundle.views.map((v) => {
          const with_ = by.get(v.id);
          return (
            <TickRow
              key={v.id}
              name={v.name}
              sub={`View${with_ ? `, comes with ${joinWithAnd(with_)}` : ""}`}
              dim
              ticked={with_ !== undefined || include.views.has(v.id)}
              locked={with_ !== undefined}
              onChange={(on) => onChange({ ...include, views: withTick(include.views, v.id, on) })}
            />
          );
        })}
      </TickGroup>
      {!alone && contents !== "nothing" && (
        <p className="px-3 pt-1.5 text-caption1 text-fg-muted">Comes with <Mono text={contents} /></p>
      )}
    </div>
  );
}

export function BatchReview({ files, onFiles, feeds, feedsFailed, outputs, busy, error, onCancel, onImport }: {
  files: readonly BatchFile[];
  onFiles: (files: BatchFile[]) => void;
  /** The video feeds here, or null until they have been read. */
  feeds: readonly VideoFeed[] | null;
  feedsFailed: boolean;
  outputs: readonly Output[];
  busy: boolean;
  /** Why the last press brought nothing in. */
  error: string | null;
  onCancel: () => void;
  onImport: (feeds: boolean) => void;
}) {
  // On for every review: opening another file starts a new one.
  const [bring, setBring] = useState(true);
  const open = files.filter(isOpen);
  const kept = open.map(keptOf);
  const only = files.length === 1 ? open[0] : undefined;
  const label = counts([
    [kept.reduce((n, b) => n + (b.screens?.length ?? 0), 0), "screen"],
    [kept.reduce((n, b) => n + b.views.length, 0), "view"],
  ]);
  const outcomes = feedOutcomes(kept, feeds ?? [], bring);
  const leftOff = linksLeftOff(open, outputs);

  const needs = needsHere(kept, outputs, feeds);
  const playsVideo = kept.some((b) => collectRefsFrom(b.views, bundleRoots(b)).feedIds.length > 0);

  return (
    <Panel
      label="Import review"
      busy={busy}
      title={only ? "Import screens and views" : <>Import from <Mono text={String(files.length)} /> files</>}
      hint={`${only ? `${only.name}, from ${only.bundle.source?.server ?? "an unnamed server"}. ` : ""}Untick anything you do not want. Everything arrives as new. Nothing here is changed.`}
      footer={
        <PanelFooter>
          <Button className="text-fg" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button variant="accent" onClick={() => onImport(bring)} disabled={label === "nothing"} aria-disabled={busy || undefined}>Import {label}</Button>
        </PanelFooter>
      }
    >
      {files.map((file, i) => isOpen(file)
        ? (
          <FileTicks
            key={i}
            file={file}
            alone={files.length === 1}
            leftOff={leftOff}
            onChange={(include) => onFiles(files.map((f, j) => (j === i ? { ...file, include } : f)))}
          />
        )
        : (
          <Group key={i} danger title={<span className="font-mono text-fg">{file.name}</span>}>
            <Row label="Will not be imported" sub={file.refused} tone="danger" />
          </Group>
        ))}

      {only && comesWith(kept[0]!).some(([n]) => n > 0) && (
        <Group title="Comes with it">
          <ContentRows bundle={kept[0]!} slots="every service type" />
        </Group>
      )}

      {outcomes.length > 0 && (
        <Rows>
          <label className="flex cursor-pointer items-start justify-between gap-3 border-b border-line px-3 py-2.5 text-footnote text-fg">
            <span className="min-w-0">
              <span id="bring-feeds" className="block">Bring in the video feeds these views use</span>
              <span id="bring-feeds-sub" className="block text-caption1 text-fg-muted">
                {bring ? "Off, widgets play the feeds already here, where there is a match." : "The file's feeds are left out."}
              </span>
            </span>
            <Switch checked={bring} onCheckedChange={setBring} aria-labelledby="bring-feeds" aria-describedby="bring-feeds-sub" />
          </label>
          {outcomes.map(({ feed, text, warn }, i) => (
            <Row
              key={i}
              label={feed.name}
              sub={
                <>
                  <span className="block font-mono text-fg-muted">{`${briefSource(feed.source)}`}</span>
                  {feeds !== null && text}
                </>
              }
              tone={feeds !== null && warn ? "warn" : undefined}
            />
          ))}
        </Rows>
      )}
      {feedsFailed && feeds === null && playsVideo && (
        <ErrorNote>Couldn&apos;t read the video feeds here, so what these views&apos; Video widgets will play is not shown.</ErrorNote>
      )}

      {needs.length > 0 && <NeedsHere list={needs} />}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Panel>
  );
}

/** Objects bound to hardware or a screen of the file's own server. Closed: it is what to
 *  expect, and the report lists what is left of it. */
function NeedsHere({ list }: { list: UnresolvableRef[] }) {
  return (
    <details>
      <summary className="cursor-pointer rounded-md py-0.5 text-footnote text-warn-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
        <Mono text={plural(list.length, "object needs", "objects need")} /> something picked here after the import
      </summary>
      <div className="mt-2">
        <Rows>{needRows(list)}</Rows>
      </div>
    </details>
  );
}

export function PlanReview({ bundle, serviceTypes, serviceTypesRead, currentServiceTypeId, busy, error, onCancel, onImport }: {
  bundle: ViewBundle & { plan: NonNullable<ViewBundle["plan"]> };
  /** This machine's service types, for the picker. Empty when Planning Center is not
   *  configured, which is also when no plan file can be landed usefully. */
  serviceTypes: ServiceTypeDTO[];
  /** How reading them is going; a list that is unread or failed is not an empty one. */
  serviceTypesRead: ListRead | undefined;
  currentServiceTypeId: string | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onImport: (request: ImportRequest) => void;
}) {
  const { plan } = bundle;
  const typeIsHere = serviceTypes.some((t) => t.id === plan.serviceTypeId);
  // The id the file names when this machine has it, else the type the machine is on: a picker
  // that starts on nothing is a Confirm that does something the operator did not choose.
  // Worked out each render until the operator picks, so types that arrive after Retry
  // are the default too.
  const [picked, setLandUnder] = useState<string | null>(null);
  // The current type is gone only when a list has landed and lacks it: a list that is loading, failed or absent says nothing, and the machine's own type still stands.
  const landed = serviceTypesRead ? serviceTypesRead.hasRows && !serviceTypesRead.error : serviceTypes.length > 0;
  const currentGone = landed && !serviceTypes.some((t) => t.id === currentServiceTypeId);
  const landUnder = picked ?? (typeIsHere ? plan.serviceTypeId : currentServiceTypeId && !currentGone ? currentServiceTypeId : serviceTypes[0]?.id ?? "");
  const typesUnread = serviceTypesRead && listLoadState({ ...serviceTypesRead, noun: "the service types" });
  const [onClash, setOnClash] = useState<"keep" | "replace">("keep");

  // Every root, as the import reads them: a plan export has one per view the service type has
  // a board on, and "the layout embeds this" on five of six is untrue.
  const roots = bundleRoots(bundle);
  const c = contentsOf(bundle);
  const variants = bundle.sideData?.patchVariants ?? [];
  const presets = bundle.sideData?.presets?.length ?? 0;
  const { unresolvable } = collectRefsFrom(bundle.views, roots);

  return (
    <Panel
      label="Import review"
      busy={busy}
      title={`Import "${plan.serviceTypeName}"`}
      hint={`Stage Utility ${bundle.appVersion}${bundle.source?.server ? ` · from ${bundle.source.server}` : ""}`}
      footer={
        <PanelFooter>
          <Button className="text-fg" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button variant="accent" onClick={() => onImport({ bundle, serviceTypeId: landUnder || undefined, onClash })} aria-disabled={busy || undefined}>
            Import {plural(bundle.views.length, "view")}
          </Button>
        </PanelFooter>
      }
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-3">
          <span className="text-footnote text-fg">Import as service type</span>
          {typesUnread ?? (
            <Select value={landUnder} onValueChange={setLandUnder} disabled={serviceTypes.length === 0}>
              <SelectTrigger className="w-52">
                <SelectValue placeholder={serviceTypes.length === 0 ? "No types here" : "Select…"} />
              </SelectTrigger>
              <SelectContent>
                {serviceTypes.map((t) => (
                  <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        {!typesUnread && (
          <p className="text-caption2 text-fg-subtle">
            {typeIsHere ? "The file's type id matches one here." : "No type here has that id; pick one."}
          </p>
        )}
      </div>

      <Group title="Views">
        {bundle.views.filter((v) => roots.includes(v.id)).map((v) => (
          <Row key={v.id} label={v.name} sub="has a board for this service type" />
        ))}
        {bundle.views.filter((v) => !roots.includes(v.id)).map((v) => (
          <Row key={v.id} label={v.name} sub="comes with it — the layout embeds this" tag="embedded" />
        ))}
      </Group>

      {(c.slotSets + c.notes + c.images + c.targets + variants.length + presets) > 0 && (
        <Group title="Comes with it">
          <ContentRows bundle={bundle} slots={`${plural(c.layouts, "board")}, ${plural(c.rows, "row")}`} />
          {variants.map((p) => (
            <Row key={`${p.sheetName}:${p.variant.name}`} label={`Patch variant "${p.variant.name}"`} sub={`on ${p.sheetName} — the rig itself stays here`} />
          ))}
          {presets > 0 && <Row label="Slot presets" sub="saved arrangements, global" tag={String(presets)} />}
        </Group>
      )}

      {unresolvable.length > 0 && (
        <>
          <RebindList list={unresolvable} />
          <p className="text-caption1 text-warn-11">
            These keep their bindings. Most render as unconfigured; a screen tile
            instead says the screen no longer exists. Nothing is cleared.
          </p>
        </>
      )}

      {variants.length + presets > 0 && (
        <div className="flex flex-col gap-1.5">
          <ButtonGroup role="group" aria-label="What to do where they clash">
            <Button
              variant={onClash === "keep" ? "accent" : "filled"}
              aria-pressed={onClash === "keep"}
              size="small"
              onClick={() => setOnClash("keep")}
            >
              Keep mine where they clash
            </Button>
            <Button
              variant={onClash === "replace" ? "accent" : "filled"}
              aria-pressed={onClash === "replace"}
              size="small"
              onClick={() => setOnClash("replace")}
            >
              Replace mine
            </Button>
          </ButtonGroup>
          <p className="text-caption2 text-fg-subtle">
            Only the patch assignment and presets can clash. Imported views always arrive as
            new views, so their slot rows never do.
          </p>
        </div>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Panel>
  );
}
