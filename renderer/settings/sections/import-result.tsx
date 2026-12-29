// What an import left behind: the report shown after one, and the rows and lists the review
// before it shares (what each row says, how a needs row reads, one place for both).

import { useRouter } from "@tanstack/react-router";

import { Button } from "../../components/ui";
import { cn } from "../../lib/cn";
import { useAutoClose } from "../../lib/use-auto-close";
import { typeLabel } from "../../main/layout-objects";
import type { ImportReport, UnresolvableRef } from "@main/types/view-bundle";
import { plural } from "@main/services/plural";

const KIND_LABEL: Record<UnresolvableRef["kind"], string> = {
  wireless: "a wireless channel",
  charger: "a charger bay",
  spl: "an SPL meter",
  sensource: "a people counter zone",
  propresenter: "a ProPresenter instance",
  output: "a screen",
  "video-feed": "a video feed",
};

/** "2 objects need a wireless channel" / "1 object needs an SPL meter".
 *  One place, because the review sheet and the report both say it. */
function needLine(kind: UnresolvableRef["kind"], count: number): string {
  return count === 1
    ? `1 object needs ${KIND_LABEL[kind]}`
    : `${count} objects need ${KIND_LABEL[kind]}`;
}

function groupByKind(list: UnresolvableRef[]): Record<string, UnresolvableRef[]> {
  const out: Record<string, UnresolvableRef[]> = {};
  for (const u of list) (out[u.kind] ??= []).push(u);
  return out;
}

export function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h4 className="mb-1.5 text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">{title}</h4>
      <div className="overflow-hidden rounded-lg border border-line">{children}</div>
    </div>
  );
}

export function Row({ label, sub, tag, warn, mono, action, onClick }: {
  label: string; sub?: string; tag?: string; warn?: boolean; mono?: boolean;
  action?: string; onClick?: () => void;
}) {
  const inner = (
    <>
      <span aria-hidden="true" className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", warn ? "bg-warn-9" : "bg-accent")} />
      <span className="min-w-0 flex-1">
        <span className="block text-footnote text-fg">{label}</span>
        {sub && <span className={cn("block truncate text-caption2 text-fg-subtle", mono && "font-mono")}>{sub}</span>}
      </span>
      {tag && <span className="shrink-0 rounded-full border border-line-strong px-2 py-0.5 text-caption2 text-fg-subtle">{tag}</span>}
      {action && <span className="shrink-0 text-caption2 text-accent">{action}</span>}
    </>
  );
  const shared = "flex w-full items-start gap-2.5 border-b border-line px-3 py-2 text-left last:border-b-0";
  return onClick
    ? <button type="button" onClick={onClick} className={cn(shared, "transition-colors hover:bg-fill")}>{inner}</button>
    : <div className={shared}>{inner}</div>;
}

/**
 * The work list.
 *
 * Named individually rather than counted, because the destination is a
 * different rig and rebinding is the expected path — a count tells you there is
 * work but not where. Each entry opens the editor for the view that holds it;
 * selecting the object itself needs an editor change and rides with the inline
 * pickers in the follow-up.
 */
export function RebindList({ list, onOpen }: { list: UnresolvableRef[]; onOpen?: (u: UnresolvableRef) => void }) {
  return (
    <>
      {Object.entries(groupByKind(list)).map(([kind, entries]) => (
        <Group key={kind} title={needLine(kind as UnresolvableRef["kind"], entries.length)}>
          {entries.map((u) => (
            <Row
              key={`${u.viewId}:${u.objectId}`}
              label={`${u.label || typeLabel(u.objectType)}, in ${u.viewName}`}
              sub={u.value}
              mono
              warn
              action={onOpen && "Open editor"}
              onClick={onOpen && (() => onOpen(u))}
            />
          ))}
        </Group>
      ))}
      <p className="text-caption1 text-warn-11">
        These keep their bindings. Most render as unconfigured; a screen tile
        instead says the screen no longer exists. Nothing is cleared.
      </p>
    </>
  );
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
 * How long the report stays open by itself: never when anything failed or was skipped,
 * 30 s when something is left for the operator to do, 10 s when nothing is.
 */
export function reportSeconds(report: ImportReport): 10 | 30 | null {
  if (
    report.skipped.length > 0
    || report.images.failed.length > 0
    || report.patchVariants.some((p) => p.outcome === "no-such-sheet")
  ) return null;
  return report.rebind.length > 0 ? 30 : 10;
}

/** What landed, and what is left to do. Closes itself after reportSeconds(report) unless the
 *  operator is on it; it never takes focus, and the countdown is never announced. */
export function ImportResult({ report, nameOfType, onClose }: {
  report: ImportReport;
  /** A PCO service type id means nothing to a human. Resolved here rather than
   *  on the server, which knows the FILE's type name and not this machine's. */
  nameOfType: (id: string) => string;
  onClose: () => void;
}) {
  const router = useRouter();
  const seconds = reportSeconds(report);
  const { ref, secondsLeft, fractionLeft, held } = useAutoClose({ seconds, onClose });
  return (
    <section ref={ref} className="mt-3 basis-full overflow-hidden rounded-xl border border-line-strong bg-surface">
      <header className="border-b border-line px-4 py-3">
        <h3 role="status" className="text-callout font-semibold text-fg">
          Imported {plural(report.views.length, "view")}
        </h3>
      </header>
      <div className="flex flex-col gap-3 px-4 py-3">
        {/* What is left to do first, then what landed. */}
        {report.images.failed.length > 0 && (
          <Group title="Images that could not be written">
            {report.images.failed.map((f) => <Row key={f} label={f} warn />)}
          </Group>
        )}

        {report.skipped.length > 0 && (
          <Group title="Skipped">
            {report.skipped.map((k, i) => <Row key={i} label={k} warn />)}
          </Group>
        )}

        {report.rebind.length > 0 && (
          <RebindList list={report.rebind} onOpen={(u) => router.navigate({ to: `/screens/${u.viewId}/edit` as never })} />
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
                warn={p.outcome === "no-such-sheet"}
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

        <Group title="Added">
          {report.views.map((v) => (
            <Row
              key={v.id}
              label={v.name}
              sub={v.renamedFrom ? `renamed — a view called "${v.renamedFrom}" was already here` : undefined}
            />
          ))}
          {report.targetsAdded.map((t) => <Row key={t.id} label={`${t.kind.toUpperCase()} target "${t.name}"`} />)}
        </Group>

        {report.targetsKept.length > 0 && (
          <Group title="Left alone">
            {report.targetsKept.map((t) => (
              <Row key={t.id} label={`${t.kind.toUpperCase()} target "${t.name}"`} sub="already here — yours was kept, untouched" />
            ))}
          </Group>
        )}
      </div>
      {seconds !== null && (
        <div
          aria-hidden="true"
          className="h-0.5 origin-left bg-accent transition-transform duration-(--motion-settled) ease-linear motion-reduce:hidden"
          style={{ transform: `scaleX(${fractionLeft})` }}
        />
      )}
      <footer className="flex items-center justify-end gap-2 border-t border-line bg-fill/40 px-4 py-3">
        <span className="mr-auto text-caption1 text-fg-subtle">
          {seconds === null
            ? "Stays open until you close it"
            : held
              ? "Stays open while you are on it"
              : <>Closes in <span className="font-mono">{secondsLeft}</span> s</>}
        </span>
        <Button variant="transparent" size="small" onClick={onClose}>Close</Button>
      </footer>
    </section>
  );
}
