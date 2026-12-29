// Moving screens and views in and out: the Import… and Export… buttons, and the one panel
// that opens under them. Export is a picker. Import is pick the files, see what is in them,
// then a report of what landed, because committing blind to a file off somebody's laptop is
// the wrong shape.

import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";

import type { ServiceTypeDTO } from "@main/types/pco";
import type { VideoFeed } from "@main/types/video";
import type { ImportReport } from "@main/types/view-bundle";

import { Button, ErrorNote } from "../../components/ui";
import type { ListRead } from "../../components/integration-row-list";
import { invoke } from "../../lib/api";
import { cn } from "../../lib/cn";
import { isOpen, mergeReports, openFiles, sendFiles, type BatchFile, type BatchReport, type FileResult, type ImportRequest } from "../../lib/import-batch";
import { ExportScreens } from "./export-screens";
import { BatchReview, PlanReview } from "./import-review";
import { ImportResult, reportSeconds } from "./import-result";

/** What is open under the buttons. */
type Showing = { is: "export" } | { is: "review"; files: BatchFile[] } | { is: "report" } | null;

const sendOne = (request: ImportRequest) => invoke<ImportReport>("views:import", request);

export function ImportLayout({ serviceTypes = [], serviceTypesRead, currentServiceTypeId = null, outputs, views, allViews, feeds, feedsFailed = false, onOpenScreen, children }: {
  /** This machine's service types, for a plan file's type picker. */
  serviceTypes?: ServiceTypeDTO[];
  /** How reading them is going, for the picker to say so; undefined while Planning Center
   *  is off. Never left out, so a caller that forgets it does not compile. */
  serviceTypesRead: ListRead | undefined;
  currentServiceTypeId?: string | null;
  /** The video feeds here, or null until they have been read. */
  feeds: readonly VideoFeed[] | null;
  feedsFailed?: boolean;
  /** Show a screen's settings. */
  onOpenScreen: (id: string) => void;
  /** The buttons after these: the panel opens under the whole row. */
  children?: ReactNode;
} & Pick<ComponentProps<typeof ExportScreens>, "outputs" | "views" | "allViews">) {
  const fileRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLButtonElement>(null);
  const exportRef = useRef<HTMLButtonElement>(null);
  const [showing, setShowing] = useState<Showing>(null);
  // The last import's report. Kept after it closes, so "Last import" can bring one back that
  // had work left.
  const [report, setReport] = useState<BatchReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Screens is a KEPT page: this state outlives a trip to Home, and leaving destroys the
  // Effects. So this cleanup IS the leave, as in screens-route.tsx. The report closes and is
  // not dropped: "Open editor" on one of its rows leaves the page, and the rows after it are
  // still to do.
  useEffect(() => () => setShowing((s) => (s?.is === "report" ? null : s)), []);

  // A panel opens under the cards, which may be the bottom of the window. Only when one
  // opens: coming back to a kept page runs this again, and must not move it.
  const panelRef = useRef<HTMLDivElement>(null);
  const panel = showing?.is ?? null;
  const scrolledTo = useRef<string | null>(null);
  const refocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    refocus.current?.focus({ preventScroll: true });
    refocus.current = null;
    if (panel !== null && panel !== scrolledTo.current) panelRef.current?.scrollIntoView?.({ block: "nearest" });
    scrolledTo.current = panel;
  }, [panel]);

  /** Focus in a panel that goes returns to the button that opened it. A report that closes
   *  by itself never has it, so that moves nothing. */
  function show(next: Showing): void {
    if (panelRef.current?.contains(document.activeElement)) refocus.current = (panel === "export" ? exportRef : importRef).current;
    setError(null);
    setShowing(next);
  }

  async function take(picked: FileList | null | undefined): Promise<void> {
    const list = [...(picked ?? [])];
    if (list.length === 0 || busy) return;
    show(null);
    setReport(null);
    setBusy(true);
    const files = await openFiles(list);
    setBusy(false);
    const [first] = files;
    if (files.length === 1 && first && !isOpen(first)) setError(first.refused);
    else setShowing({ is: "review", files });
  }

  /** Nothing in keeps the review and says why; anything in, or that may be, is a report. */
  async function run(send: () => Promise<FileResult[]>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const results = await send();
    setBusy(false);
    if (results.some((r) => "report" in r || r.unsure)) {
      setReport(mergeReports(results));
      show({ is: "report" });
      return;
    }
    setError(results.flatMap((r) => ("error" in r ? [results.length === 1 ? r.error : `${r.name}: ${r.error}`] : [])).join(" "));
  }

  const files = showing?.is === "review" ? showing.files : [];
  const plan = files.length === 1 && isOpen(files[0]!) && files[0].bundle.plan ? files[0] : null;

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        multiple
        accept="application/json,.json"
        className="hidden"
        onChange={(e) => {
          void take(e.target.files);
          // Cleared so picking the same file twice fires onChange again.
          e.target.value = "";
        }}
      />
      <Button
        ref={importRef}
        size="small"
        aria-disabled={busy || undefined}
        onClick={() => { if (!busy) fileRef.current?.click(); }}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void take(e.dataTransfer.files);
        }}
        className={cn("text-fg", dragging && "ring-1 ring-accent")}
      >
        Import…
      </Button>
      {report && showing?.is !== "report" && reportSeconds(report) !== 10 && (
        <Button size="small" className="text-accent" onClick={() => show({ is: "report" })}>
          Last import
        </Button>
      )}
      <Button
        ref={exportRef}
        size="small"
        className="text-fg"
        aria-disabled={busy || undefined}
        aria-expanded={showing?.is === "export"}
        onClick={() => { if (!busy) show(showing?.is === "export" ? null : { is: "export" }); }}
      >
        Export…
      </Button>
      {children}

      <div ref={panelRef} className="basis-full empty:hidden">
        {error && showing?.is !== "review" && <ErrorNote className="mt-2">{error}</ErrorNote>}

        {showing?.is === "export" && (
          <ExportScreens outputs={outputs} views={views} allViews={allViews} feeds={feeds} onClose={() => show(null)} />
        )}

        {showing?.is === "review" && plan && (
          <PlanReview
            bundle={{ ...plan.bundle, plan: plan.bundle.plan! }}
            serviceTypes={serviceTypes}
            serviceTypesRead={serviceTypesRead}
            currentServiceTypeId={currentServiceTypeId}
            busy={busy}
            error={error}
            onCancel={() => show(null)}
            onImport={(request) => void run(() => sendFiles([plan], false, () => sendOne(request)))}
          />
        )}

        {showing?.is === "review" && !plan && (
          <BatchReview
            files={showing.files}
            onFiles={(next) => setShowing({ ...showing, files: next })}
            feeds={feeds}
            feedsFailed={feedsFailed}
            outputs={outputs}
            busy={busy}
            error={error}
            onCancel={() => show(null)}
            onImport={(bring) => void run(() => sendFiles(showing.files, bring, sendOne))}
          />
        )}

        {showing?.is === "report" && report && (
          <ImportResult
            report={report}
            feeds={feeds}
            nameOfType={(id) => serviceTypes.find((t) => t.id === id)?.name ?? id}
            onOpenScreen={onOpenScreen}
            onClose={() => show(null)}
          />
        )}
      </div>
    </>
  );
}
