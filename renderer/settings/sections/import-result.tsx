// What an import left behind: one report over every file of it, and the rows that name an
// object with work left, which the review shares.

import { useRouter } from "@tanstack/react-router";

import { plural } from "@main/services/plural";
import type { ImportReport, UnresolvableRef } from "@main/types/view-bundle";
import type { VideoFeed } from "@main/types/video";

import { Button } from "../../components/ui";
import { briefSource } from "../../lib/brief-source";
import type { BatchReport } from "../../lib/import-batch";
import { useAutoClose } from "../../lib/use-auto-close";
import { typeLabel } from "../../main/layout-objects";
import { Mono } from "../../main/stageplots/mono";
import { counts, Group, Panel, PanelFooter, Row } from "./bundle-rows";

/** What an object needs, and the word for the id it is bound to. */
const KIND: Record<UnresolvableRef["kind"], { need: string; bound: string }> = {
  wireless: { need: "a wireless channel", bound: "Channel" },
  charger: { need: "a charger bay", bound: "Bay" },
  spl: { need: "an SPL meter", bound: "Meter" },
  sensource: { need: "a people counter zone", bound: "Zone" },
  propresenter: { need: "a ProPresenter instance", bound: "Instance" },
  output: { need: "a screen", bound: "Screen" },
  "video-feed": { need: "a video feed", bound: "Feed" },
};

/** One row for each object: its own name or its kind, the view it is in, and what it points
 *  at. Named rather than counted, because a count says there is work but not where. */
export function needRows(list: readonly UnresolvableRef[], onOpen?: (u: UnresolvableRef) => void) {
  return list.map((u) => (
    <Row
      key={`${u.viewId}:${u.objectId}:${u.value}`}
      label={`${u.label || typeLabel(u.objectType)}, in ${u.viewName}`}
      sub={<>{KIND[u.kind].bound} <span className="font-mono">{u.value}</span></>}
      action={onOpen && "Open editor"}
      onClick={onOpen && (() => onOpen(u))}
    />
  ));
}

/** The work list, a group for each kind of thing needed. Each entry opens the editor for the
 *  view that holds the object. */
export function RebindList({ list, onOpen }: { list: readonly UnresolvableRef[]; onOpen?: (u: UnresolvableRef) => void }) {
  return [...new Set(list.map((u) => u.kind))].map((kind) => {
    const entries = list.filter((u) => u.kind === kind);
    return (
      <Group key={kind} title={<Mono text={`${plural(entries.length, "object needs", "objects need")} ${KIND[kind].need}`} />}>
        {needRows(entries, onOpen)}
      </Group>
    );
  });
}

type PatchRow = ImportReport["patchVariants"][number];

/** One line each, in the operator's words rather than the wire's. "reassigned"
 *  is not here: it has to name the variant the assignment came off, so it is
 *  built per row by patchLine below. */
const PATCH_OUTCOME: Record<Exclude<PatchRow["outcome"], "reassigned">, string> = {
  added: "added to that sheet, and this type now uses it",
  assigned: "already here — yours was kept, and this type now points at it",
  kept: "nothing changed — the sheet and its assignment are yours",
  replaced: "overwritten with the file's copy, and this type now uses it",
  "no-such-sheet": "no sheet here matches by id or name — nothing was written",
};

function patchLine(p: PatchRow): string {
  return p.outcome === "reassigned"
    ? `this type pointed at "${p.previousVariantName}" — it now uses the file's variant instead`
    : PATCH_OUTCOME[p.outcome];
}

/**
 * How long the report stays open by itself: never when anything failed, was skipped or did
 * not come in, 30 s when something is left for the operator to do, 10 s when nothing is.
 */
export function reportSeconds(report: BatchReport): 10 | 30 | null {
  if (
    report.unsure.length + report.notImported.length + report.skipped.length + report.images.failed.length > 0
    || report.patchVariants.some((p) => p.outcome === "no-such-sheet")
  ) return null;
  const left = report.rebind.length + report.linksLeftOff.length + report.groupsMissing.length
    + report.feeds.needPassword.length + report.feeds.newPushPasswords.length;
  return left > 0 ? 30 : 10;
}

const mono = (text: string) => <span className="font-mono">{text}</span>;

/** What landed, and what is left to do. Closes itself after reportSeconds(report) unless the
 *  operator is on it; it never takes focus, and the countdown is never announced. */
export function ImportResult({ report, feeds, nameOfType, onOpenScreen, onClose }: {
  report: BatchReport;
  /** The video feeds here, for the address of one that was added. */
  feeds: readonly VideoFeed[] | null;
  /** A PCO service type id means nothing to a human. Resolved here rather than
   *  on the server, which knows the FILE's type name and not this machine's. */
  nameOfType: (id: string) => string;
  onOpenScreen: (id: string) => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const seconds = reportSeconds(report);
  const landed = counts([[report.screens.length, "screen"], [report.views.length, "view"]]);
  const { ref, secondsLeft, fractionLeft, held } = useAutoClose({ seconds, onClose });
  const openFeeds = () => router.navigate({ to: "/video-feeds" as never });
  return (
    <Panel
      ref={ref}
      label="Import report"
      status
      title={landed === "nothing" && report.unsure.length > 0 ? "The server did not answer in time" : <Mono text={`Imported ${landed}`} />}
      footer={
        <>
          {seconds !== null && (
            <div
              aria-hidden="true"
              className="h-0.5 origin-left bg-accent transition-transform duration-(--motion-settled) ease-linear motion-reduce:hidden"
              style={{ transform: `scaleX(${fractionLeft})` }}
            />
          )}
          <PanelFooter
            say={seconds === null
              ? "Stays open until you close it"
              : held
                ? "Stays open while you are on it"
                : <>Closes in <span className="font-mono">{secondsLeft}</span> s</>}
          >
            <Button className="text-fg" onClick={onClose}>Close</Button>
          </PanelFooter>
        </>
      }
    >
      {/* What did not come in and what is left to do first, then what landed. */}
      {report.unsure.length > 0 && (
        <Group title={<span className="text-fg">May have come in, check before importing again</span>} danger>
          {report.unsure.map((name, i) => (
            <Row key={i} label={mono(name)} sub="The server did not answer in time. Look for its screens and views above." tone="danger" />
          ))}
        </Group>
      )}

      {report.notImported.length > 0 && (
        <Group title={<span className="text-fg">Not imported</span>} danger>
          {report.notImported.map((f, i) => <Row key={i} label={mono(f.name)} sub={f.why} tone="danger" />)}
        </Group>
      )}

      {report.images.failed.length > 0 && (
        <Group title="Images that could not be written" danger>
          {report.images.failed.map((f) => <Row key={f} label={f} />)}
        </Group>
      )}

      {report.skipped.length > 0 && (
        <Group title="Skipped" danger>
          {report.skipped.map((k, i) => <Row key={i} label={k.text} sub={k.file && mono(k.file)} />)}
        </Group>
      )}

      <RebindList list={report.rebind} onOpen={(u) => router.navigate({ to: `/screens/${u.viewId}/edit` as never })} />

      {report.feeds.needPassword.length > 0 && (
        <Group title="Video feeds that need their password or address typed in">
          {report.feeds.needPassword.map((f) => (
            <Row key={f.id} label={f.name} sub="Passwords are never in the file" action="Video feeds" onClick={openFeeds} />
          ))}
        </Group>
      )}

      {report.feeds.newPushPasswords.length > 0 && (
        <Group title="Pushed feeds with a new password">
          {report.feeds.newPushPasswords.map((name, i) => (
            <Row key={i} label={name} sub="Its device needs the one made here" action="Video feeds" onClick={openFeeds} />
          ))}
        </Group>
      )}

      {report.linksLeftOff.length > 0 && (
        <Group title="Friendly links left off">
          {report.linksLeftOff.map((l) => (
            <Row
              key={l.id}
              label={l.name}
              sub={<>{mono(`/${l.slug}`)} was in use here. The screen works at {mono(`/${l.id}`)}</>}
              action="Screen settings"
              onClick={() => onOpenScreen(l.id)}
            />
          ))}
        </Group>
      )}

      {report.groupsMissing.length > 0 && (
        <Group title="Message groups that are not here">
          {report.groupsMissing.map((g, i) => <Row key={i} label={g.group} sub={`${g.screen} was in it, and is not in a group in its place`} />)}
        </Group>
      )}

      {report.plan && (
        <Group title="Service type">
          <Row
            label={nameOfType(report.plan.serviceTypeId)}
            sub={report.plan.retypedFrom
              ? `the file was exported from "${report.plan.serviceTypeName}" — landed here under this type instead`
              : "the type the file names, and the one it landed under"}
          />
          <Row
            label="Slot boards"
            sub={`${plural(report.slotBoards, "board")}, ${plural(report.slotRows, "row")}`}
          />
        </Group>
      )}

      {report.patchVariants.length > 0 && (
        <Group title="Patch variants">
          {report.patchVariants.map((p) => (
            <Row
              key={`${p.sheetName}:${p.variantName}`}
              label={`"${p.variantName}" on ${p.sheetName}`}
              sub={patchLine(p)}
              tone={p.outcome === "no-such-sheet" ? "warn" : undefined}
            />
          ))}
        </Group>
      )}

      {(report.presets.added + report.presets.kept + report.presets.replaced) > 0 && (
        <Group title="Slot presets">
          <Row
            label={`${report.presets.added} added, ${report.presets.kept} kept, ${report.presets.replaced} replaced`}
            sub="matched by id; a kept one is yours, untouched"
          />
        </Group>
      )}

      {report.screens.length > 0 && (
        <Group title="Screens added">
          {report.screens.map((s) => (
            <Row
              key={s.id}
              label={s.name}
              sub={<>{mono(`/${s.slug ?? s.id}`)}{s.renamedFrom && `, renamed because ${s.renamedFrom} was already here`}</>}
            />
          ))}
        </Group>
      )}

      {report.feeds.added.length > 0 && (
        <Group title="Video feeds added">
          {report.feeds.added.map((f) => {
            const source = feeds?.find((h) => h.id === f.id)?.source;
            return (
              <Row
                key={f.id}
                label={f.name}
                sub={
                  <>
                    {source && <span className="block font-mono">{briefSource(source)}</span>}
                    {f.renamedFrom && `A different ${f.renamedFrom} was already here`}
                  </>
                }
              />
            );
          })}
        </Group>
      )}

      {report.views.length > 0 && (
        <Group title="Views added">
          {report.views.map((v) => (
            <Row key={v.id} label={v.name} sub={v.renamedFrom && `Renamed because ${v.renamedFrom} was already here`} />
          ))}
        </Group>
      )}

      {report.targetsAdded.length > 0 && (
        <Group title="Targets added">
          {report.targetsAdded.map((t) => <Row key={t.id} label={`${t.kind.toUpperCase()} target "${t.name}"`} />)}
        </Group>
      )}

      {report.targetsKept.length > 0 && (
        <Group title="Left alone">
          {report.targetsKept.map((t) => (
            <Row key={t.id} label={`${t.kind.toUpperCase()} target "${t.name}"`} sub="already here — yours was kept, untouched" />
          ))}
        </Group>
      )}
    </Panel>
  );
}
