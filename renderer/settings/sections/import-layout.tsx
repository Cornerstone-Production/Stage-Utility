// Bringing a layout in from another install.
//
// Three states, because committing blind to a file off somebody's laptop is the
// wrong shape: pick it, see what is in it, then a report of what landed.
//
// The review runs the SAME collectRefs the server uses rather than a second walk
// of its own, so what this screen promises and what import actually does cannot
// drift apart.
//
// A PLAN file is the same three states with two more decisions in the middle:
// which service type on this machine its boards land under, and what to do where
// its patch variant or a preset collides with one already here. Slot rows cannot
// collide at all — an imported view gets a fresh id, so its boards are keys this
// machine has never used.

import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@main/services/errors";

import { invoke } from "../../lib/api";
import {
  Button,
  ButtonGroup,
  ErrorNote,
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
} from "../../components/ui";
import { cn } from "../../lib/cn";
import { collectRefsFrom } from "@main/services/view-refs";
import type { ViewBundle, ImportReport, UnresolvableRef } from "@main/types/view-bundle";
import { Group, ImportResult, RebindList, Row, reportSeconds } from "./import-result";
import type { ServiceTypeDTO } from "@main/types/pco";
import { ExportScreens } from "./export-screens";
import { plural } from "@main/services/plural";
import { readBundleFile } from "../../lib/read-bundle-file";

/** What the review screen shows, derived from the file alone. */
interface Review {
  bundle: ViewBundle;
  rootName: string;
  /** Every top-level view. One for a view export; one per board for a plan.
   *  Carries the id as well as the name, because two views may share a name and
   *  a name is not a React key. */
  roots: { id: string; name: string }[];
  /** Views that came along only because something embeds them. */
  embedded: { id: string; name: string }[];
  slotSets: number;
  notes: number;
  images: number;
  targets: number;
  rebind: UnresolvableRef[];
  /** Plan exports only. Counted from the file, not promised by it. */
  boards: number;
  rows: number;
  patchVariants: { sheetName: string; variantName: string }[];
  presets: number;
}

function review(bundle: ViewBundle): Review {
  const root = bundle.views[0];
  // Every root, matching what the server walks. A plan export has one root per
  // view the service type has a board on, and walking the first alone would
  // promise a shorter rebind list than the import produces.
  const refs = collectRefsFrom(bundle.views, bundle.roots?.length ? bundle.roots : [root.id]);
  const slots = bundle.sideData?.slots ?? {};
  const boardSets = Object.values(slots).flatMap((byType) => Object.values(byType ?? {}));
  const rootIds = new Set(bundle.roots?.length ? bundle.roots : [root.id]);
  return {
    roots: bundle.views.filter((v) => rootIds.has(v.id)).map((v) => ({ id: v.id, name: v.name })),
    boards: boardSets.length,
    rows: boardSets.reduce((n, rows) => n + (rows?.length ?? 0), 0),
    patchVariants: (bundle.sideData?.patchVariants ?? []).map((p) => ({
      sheetName: p.sheetName, variantName: p.variant.name,
    })),
    presets: bundle.sideData?.presets?.length ?? 0,
    bundle,
    rootName: root.name,
    // By ROOT, not by position. A plan export has one root per view the service
    // type has a board on, and "comes with it — the layout embeds this" on five
    // of six roots is a straight untruth about where they came from.
    embedded: bundle.views.filter((v) => !rootIds.has(v.id)).map((v) => ({ id: v.id, name: v.name })),
    slotSets: Object.keys(bundle.sideData?.slots ?? {}).length,
    notes: Object.keys(bundle.sideData?.notes ?? {}).length,
    images: Object.keys(bundle.images ?? {}).length,
    targets: (bundle.targets?.osc?.length ?? 0) + (bundle.targets?.rosstalk?.length ?? 0),
    rebind: refs.unresolvable,
  };
}

export function ImportLayout({ serviceTypes = [], currentServiceTypeId = null, exports, children }: {
  /** This machine's service types, for the plan file's type picker. Empty when
   *  Planning Center is not configured, which is also when no plan file can be
   *  landed usefully. */
  serviceTypes?: ServiceTypeDTO[];
  currentServiceTypeId?: string | null;
  /** What Export… offers. */
  exports: Omit<React.ComponentProps<typeof ExportScreens>, "onClose">;
  /** The buttons after these: a panel opens under the whole row. */
  children?: React.ReactNode;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<Review | null>(null);
  // The last import's report, and whether it is showing. Kept after it closes when it had
  // work left, so "Last import" can bring it back.
  const [last, setLast] = useState<{ report: ImportReport; open: boolean } | null>(null);
  // The export picker opens where the review and the report do: one of the three at a time.
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [landUnder, setLandUnder] = useState<string>("");
  const [onClash, setOnClash] = useState<"keep" | "replace">("keep");

  const plan = pending?.bundle.plan;
  const fileTypeIsHere = !!plan && serviceTypes.some((t) => t.id === plan.serviceTypeId);
  const canClash = !!pending && (pending.patchVariants.length > 0 || pending.presets > 0);

  // Screens is a KEPT page: this state outlives a trip to Home, and leaving destroys the
  // Effects. So this cleanup IS the leave, as in screens-route.tsx. The report closes and is
  // not dropped: "Open editor" on one of its rows leaves the page, and the rows after it are
  // still to do.
  useEffect(() => () => setLast((l) => l && { ...l, open: false }), []);

  async function take(file: File): Promise<void> {
    setError(null);
    setLast(null);
    setExporting(false);
    try {
      const parsed = await readBundleFile<ViewBundle>(file, "stage-utility-view", "a view export");
      if (!Array.isArray(parsed.views) || parsed.views.length === 0) {
        throw new Error("That file has no views in it.");
      }
      const next = review(parsed);
      // Default to the id the file names when this machine has it, else to
      // whatever type the machine is on — a picker that starts on nothing is a
      // Confirm that does something the operator did not choose.
      const here = parsed.plan && serviceTypes.some((t) => t.id === parsed.plan!.serviceTypeId)
        ? parsed.plan.serviceTypeId
        : currentServiceTypeId ?? serviceTypes[0]?.id ?? "";
      setLandUnder(here);
      setOnClash("keep");
      setPending(next);
    } catch (err) {
      setPending(null);
      setError(errorMessage(err));
    }
  }

  async function confirm(): Promise<void> {
    if (!pending) return;
    setBusy(true);
    try {
      const report = await invoke<ImportReport>("views:import", {
        bundle: pending.bundle,
        // Only for a plan file. The server ignores them otherwise, but sending
        // them would still read as a choice that was made.
        ...(plan ? { serviceTypeId: landUnder || undefined, onClash } : {}),
      });
      setLast({ report, open: true });
      setPending(null);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          // Cleared so picking the same file twice fires onChange again.
          e.target.value = "";
          if (f) void take(f);
        }}
      />
      <Button
        variant="transparent"
        size="small"
        onClick={() => fileRef.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const f = e.dataTransfer.files?.[0];
          if (f) void take(f);
        }}
        className={cn(dragging && "ring-1 ring-accent")}
      >
        Import layout…
      </Button>
      {last && !last.open && reportSeconds(last.report) !== 10 && (
        <Button
          variant="transparent"
          size="small"
          className="text-accent"
          onClick={() => { setExporting(false); setLast({ report: last.report, open: true }); }}
        >
          Last import
        </Button>
      )}
      <Button
        variant="transparent"
        size="small"
        aria-expanded={exporting}
        disabled={busy}
        onClick={() => {
          setError(null);
          setPending(null);
          setLast((l) => l && { ...l, open: false });
          setExporting(!exporting);
        }}
      >
        Export…
      </Button>
      {children}

      {exporting && <ExportScreens {...exports} onClose={() => setExporting(false)} />}

      {error && <ErrorNote className="mt-2 basis-full">{error}</ErrorNote>}

      {pending && (
        <section className="mt-3 basis-full overflow-hidden rounded-xl border border-line-strong bg-surface">
          <header className="border-b border-line px-4 py-3">
            <h3 className="text-callout font-semibold text-fg">
              {plan ? `Import "${plan.serviceTypeName}"` : "Import layout"}
            </h3>
            <p className="mt-0.5 text-caption1 text-fg-subtle">
              {plan ? `Stage Utility ${pending.bundle.appVersion}` : pending.rootName}
              {pending.bundle.source?.server ? ` · from ${pending.bundle.source.server}` : ""}
            </p>
          </header>

          <div className="flex flex-col gap-3 px-4 py-3">
            {plan && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-footnote text-fg">Import as service type</span>
                  <Select
                    value={landUnder}
                    onValueChange={setLandUnder}
                    disabled={serviceTypes.length === 0}
                  >
                    <SelectTrigger className="w-52">
                      <SelectValue placeholder={serviceTypes.length === 0 ? "No types here" : "Select…"} />
                    </SelectTrigger>
                    <SelectContent>
                      {serviceTypes.map((t) => (
                        <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <p className="text-caption2 text-fg-subtle">
                  {fileTypeIsHere
                    ? "The file's type id matches one here."
                    : "No type here has that id; pick one."}
                </p>
              </div>
            )}

            <Group title="Views">
              {pending.roots.map((v) => (
                <Row
                  key={v.id}
                  label={v.name}
                  sub={plan ? "has a board for this service type" : "the layout you picked"}
                />
              ))}
              {pending.embedded.map((v) => (
                <Row key={v.id} label={v.name} sub="comes with it — the layout embeds this" tag="embedded" />
              ))}
            </Group>

            {(pending.slotSets > 0 || pending.notes > 0 || pending.images > 0 || pending.targets > 0
              || pending.patchVariants.length > 0 || pending.presets > 0) && (
              <Group title="Comes with it">
                {pending.slotSets > 0 && (
                  plan
                    ? <Row label="Slot rows" sub={`${plural(pending.boards, "board")}, ${plural(pending.rows, "row")}`} tag={String(pending.slotSets)} />
                    : <Row label="Slot rows" sub="every service type" tag={String(pending.slotSets)} />
                )}
                {pending.patchVariants.map((p) => (
                  <Row key={`${p.sheetName}:${p.variantName}`} label={`Patch variant "${p.variantName}"`} sub={`on ${p.sheetName} — the rig itself stays here`} />
                ))}
                {pending.presets > 0 && <Row label="Slot presets" sub="saved arrangements, global" tag={String(pending.presets)} />}
                {pending.notes > 0 && <Row label="Notes and checklists" sub="keyed to their objects" tag={String(pending.notes)} />}
                {pending.images > 0 && <Row label="Images" sub="identical ones are shared, not duplicated" tag={String(pending.images)} />}
                {pending.targets > 0 && <Row label="OSC and RossTalk targets" sub="a local one of the same id is kept" tag={String(pending.targets)} />}
              </Group>
            )}

            {pending.rebind.length > 0 && <RebindList list={pending.rebind} />}

            {canClash && (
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
          </div>

          <footer className="flex justify-end gap-2 border-t border-line bg-fill/40 px-4 py-3">
            <Button variant="transparent" size="small" onClick={() => setPending(null)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="accent" size="small" onClick={() => void confirm()} disabled={busy}>
              Import {plural(pending.bundle.views.length, "view")}
            </Button>
          </footer>
        </section>
      )}

      {last?.open && (
        <ImportResult
          report={last.report}
          nameOfType={(id) => serviceTypes.find((t) => t.id === id)?.name ?? id}
          onClose={() => setLast({ report: last.report, open: false })}
        />
      )}
    </>
  );
}
