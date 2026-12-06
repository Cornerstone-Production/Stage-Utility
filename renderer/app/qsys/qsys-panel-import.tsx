// qsys-panel-import.tsx — the Import dialog on /qsys/manage, as the approved mockup draws it
// (stage-utility-plans mockups/2026-12-06-qsys-panel-import).
//
// Four steps: File, Who uses it, Components, Import; then a result view in the same dialog.
// What each step shows comes from the server: step one posts the file to the preview endpoint
// (POST /api/qsys/panels/import-preview), which reads it as the import does and writes nothing, so
// the panels' addresses, the object counts and the components the design lacks (with same-Type
// candidates) are the server's answers. Nothing is written until the last button. A file the server
// refuses is shown on step one with the server's message.
//
// No auto-guessing: every component picker starts at "Leave unbound". With no Core connected the
// Components step is skipped and the result says the bindings were not checked.

import { useRef, useState } from "react";
import { componentTypeText, type PanelKind } from "@main/types/qsys";
import type { ImportReport } from "@main/types/view-bundle";
import type { MissingComponent, QsysImportPreview } from "@main/services/qsys/qsys-panel-import";
import { errorMessage } from "@main/services/errors";
import { Button, DialogContent, DialogDescription, DialogRoot, DialogTitle } from "../../components/ui";
import { invoke } from "../../lib/api";
import { logToServer } from "../../lib/client-log";
import { cn } from "../../lib/cn";
import { qsysPanelPath } from "./qsys-paths";

type Choice = "keep" | PanelKind;
const KIND_HELP: Record<PanelKind, string> = { staff: "dense, every control", volunteer: "big targets, and a cog that opens the app only with the staff PIN" };
const KIND_WORD: Record<PanelKind, string> = { staff: "Staff", volunteer: "Volunteer" };
const STEPS = ["File", "Who uses it", "Components", "Import"] as const;
const TITLES = ["Import panels", "Who uses it", "Match components", "Ready to import"] as const;

/** A number, drawn in the mono face with its noun. */
const N = ({ k }: { k: number }) => <span className="font-mono">{k}</span>;
const Count = ({ k, one, many }: { k: number; one: string; many: string }) => (
  <>
    <N k={k} /> {k === 1 ? one : many}
  </>
);
const Mono = ({ children, strong }: { children: React.ReactNode; strong?: boolean }) => <span className={cn("font-mono", strong && "text-fg")}>{children}</span>;

type Loaded = { name: string; bundle: Record<string, unknown>; preview: QsysImportPreview };

const rows = "overflow-hidden rounded-xl border border-line bg-surface";
const row = "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-line px-3 py-2.5 first:border-t-0";
const select = "h-7 max-w-full rounded-md border border-line-strong bg-field px-2 text-footnote text-fg focus:border-focus focus:outline-none disabled:cursor-not-allowed disabled:opacity-50";

/** The kind each panel will land as, and each panel's own choice. */
function kindOf(choice: Choice | undefined, fileKind: PanelKind): PanelKind {
  return choice && choice !== "keep" ? choice : fileKind;
}

export function ImportPanelsDialog({ onClose, onToBindingCheck, onImported }: { onClose: () => void; onToBindingCheck: () => void; onImported: (panelIds: string[]) => void }) {
  const [step, setStep] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [kinds, setKinds] = useState<Record<string, Choice>>({});
  const [remap, setRemap] = useState<Record<string, string>>({});
  const [result, setResult] = useState<ImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const preview = loaded?.preview ?? null;
  const needsRemap = preview !== null && preview.coreConnected && preview.missing.length > 0;
  const go = (dir: 1 | -1) => setStep((s) => (s + dir === 2 && !needsRemap ? s + dir * 2 : s + dir));

  async function read(file: File) {
    setRefused(null);
    setBusy(true);
    try {
      let bundle: unknown;
      try {
        bundle = JSON.parse(await file.text());
      } catch {
        setRefused("That file is not JSON. Choose a file exported from Stage Utility.");
        return;
      }
      if (typeof bundle !== "object" || bundle === null || Array.isArray(bundle)) {
        setRefused("That file is not a Stage Utility export.");
        return;
      }
      const p = await invoke<QsysImportPreview>("qsys:previewPanelImport", { file: bundle });
      setLoaded({ name: file.name, bundle: bundle as Record<string, unknown>, preview: p });
      setKinds(Object.fromEntries(p.panels.map((x) => [x.id, "keep" as Choice])));
      setRemap({});
    } catch (err) {
      logToServer("qsys", `a panel import file was refused by the preview: ${errorMessage(err)}`);
      setLoaded(null);
      setRefused(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function doImport() {
    if (!loaded) return;
    setBusy(true);
    try {
      const qsysKinds = Object.fromEntries(Object.entries(kinds).filter(([, c]) => c !== "keep"));
      const qsysRemap = Object.fromEntries(Object.entries(remap).filter(([, to]) => to));
      const report = await invoke<ImportReport>("views:import", { bundle: loaded.bundle, qsysKinds, qsysRemap });
      setResult(report);
      onImported(report.qsysPanels.map((p) => p.id));
    } catch (err) {
      // Back on the review step, with the server's reason: nothing was written.
      logToServer("qsys", `a panel import was refused: ${errorMessage(err)}`);
      setRefused(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const all = (() => {
    const v = Object.values(kinds);
    return v.length > 0 && v.every((x) => x === v[0]) ? v[0]! : null;
  })();

  return (
    <DialogRoot open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] max-w-[560px] flex-col gap-0 p-0 @container"
        data-qsys-import
        // The mockup ignores a click on the scrim: a wizard holding a chosen file and its matches is not lost to a stray tap. Esc and Close still leave.
        onInteractOutside={(e) => e.preventDefault()}
      >
        {result && preview ? (
          <ResultView report={result} fileName={loaded!.name} onClose={onClose} onToBindingCheck={onToBindingCheck} />
        ) : (
          <>
            <div className="flex flex-col gap-4 overflow-auto px-4 pb-2 pt-5 @[421px]:px-6 @[421px]:pt-6">
              <div>
                <DialogTitle className="pr-7 text-[15px] leading-5">{TITLES[step]}</DialogTitle>
                <DialogDescription className="mt-1">
                  {step === 0 && "Choose a file you exported from Stage Utility."}
                  {step === 1 && "Staff or volunteer decides how the panel looks and what its cog does. Change it later in a panel's Settings."}
                  {step === 2 && preview && (
                    <>
                      <Count k={preview.missing.length} one="component" many="components" /> in this file {preview.missing.length === 1 ? "is" : "are"} not in the design on this Core. Pick the one each should use. Every object bound to it moves with it.
                    </>
                  )}
                  {step === 3 && "Nothing is written until you import."}
                </DialogDescription>
              </div>
              <Stepper step={step} skip={!needsRemap} />
              {step === 0 && <FileStep loaded={loaded} refused={refused} busy={busy} input={input} read={read} clear={() => { setLoaded(null); setRefused(null); }} />}
              {step === 1 && preview && <KindStep preview={preview} kinds={kinds} setKinds={setKinds} all={all} />}
              {step === 2 && preview && <ComponentStep preview={preview} remap={remap} setRemap={setRemap} />}
              {step === 3 && preview && <ReviewStep preview={preview} kinds={kinds} remap={remap} />}
              {step === 3 && refused && <p className="rounded-lg bg-danger-9/14 px-2.5 py-2 text-caption1 text-danger-11" role="alert" data-qsys-import-refused>{refused}</p>}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 pb-4 pt-3 @[421px]:px-6 @[421px]:pb-6 @[421px]:pt-4">
              {step > 0 && (
                <Button className="mr-auto" onClick={() => go(-1)} disabled={busy}>
                  Back
                </Button>
              )}
              <Button onClick={onClose}>Cancel</Button>
              {step < 3 ? (
                <Button variant="accent" onClick={() => go(1)} disabled={step === 0 && !loaded}>
                  Next
                </Button>
              ) : (
                <Button variant="accent" onClick={() => void doImport()} disabled={busy}>
                  <span>
                    Import <Count k={preview?.panels.length ?? 0} one="panel" many="panels" />
                  </span>
                </Button>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </DialogRoot>
  );
}

function Stepper({ step, skip }: { step: number; skip: boolean }) {
  return (
    <ol className="m-0 flex list-none gap-1.5 p-0" aria-label="Steps">
      {STEPS.map((short, i) => {
        const cur = i === step;
        return (
          <li
            key={short}
            aria-current={cur ? "step" : undefined}
            className={cn("flex min-w-0 flex-1 flex-col gap-1 text-caption1", cur ? "text-fg" : "text-fg-subtle", i === 2 && skip && "opacity-50")}
          >
            <span className={cn("h-[3px] rounded-sm", cur || i < step ? "bg-accent" : "bg-line-strong")} />
            <span className="overflow-hidden text-ellipsis whitespace-nowrap">
              <N k={i + 1} /> <span className={cn(!cur && "hidden @[421px]:inline")}>{short}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function FileStep({ loaded, refused, busy, input, read, clear }: { loaded: Loaded | null; refused: string | null; busy: boolean; input: React.RefObject<HTMLInputElement | null>; read: (f: File) => Promise<void>; clear: () => void }) {
  const [over, setOver] = useState(false);
  const p = loaded?.preview;
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="application/json,.json"
        aria-label="Panel file to import"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void read(f);
        }}
      />
      {loaded && p ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3 py-2.5">
            <span className="text-footnote">
              <b className="font-medium">{loaded.name}</b>{" "}
              <span className="text-fg-muted">
                <Count k={p.panels.length} one="panel" many="panels" />, <Count k={p.objects} one="object" many="objects" />
              </span>
            </span>
            <Button size="small" onClick={clear}>
              Choose another
            </Button>
          </div>
          <div className={rows}>
            {p.panels.map((x) => (
              <div key={x.id} className={row}>
                <span className="flex min-w-0 flex-col">
                  <span className="text-footnote font-medium">{x.name}</span>
                  <span className="font-mono text-caption1 text-fg-subtle">{qsysPanelPath(x.slug)}</span>
                </span>
                <span className="text-caption1 text-fg-muted">
                  {KIND_WORD[x.kind]} &middot; <Count k={x.objects} one="object" many="objects" />
                </span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div
          className={cn("flex flex-col items-center gap-2 rounded-xl border-[1.5px] border-dashed border-line-strong bg-field px-4 py-7 text-center", over && "border-accent")}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const f = e.dataTransfer.files[0];
            if (f) void read(f);
          }}
        >
          <span className="text-footnote text-fg-muted">Drop a file here, or</span>
          <Button variant="filled" disabled={busy} onClick={() => input.current?.click()}>
            Choose a file
          </Button>
          <span className="text-caption1 text-fg-subtle">A view file, as exported from a panel.</span>
        </div>
      )}
      {refused && <p className="rounded-lg bg-danger-9/14 px-2.5 py-2 text-caption1 text-danger-11" role="alert" data-qsys-import-refused>{refused}</p>}
    </>
  );
}

function KindStep({ preview, kinds, setKinds, all }: { preview: QsysImportPreview; kinds: Record<string, Choice>; setKinds: (k: Record<string, Choice>) => void; all: Choice | null }) {
  return (
    <>
      <div>
        <div className="mb-1.5 text-footnote font-medium text-fg" id="qsys-import-all">
          All panels in the file
        </div>
        <div role="group" aria-labelledby="qsys-import-all" className="flex w-full overflow-hidden rounded-lg border border-line-strong">
          {(
            [
              ["keep", "Keep file's kind"],
              ["staff", "Staff"],
              ["volunteer", "Volunteer"],
            ] as const
          ).map(([v, t]) => (
            <button
              key={v}
              type="button"
              aria-pressed={all === v}
              onClick={() => setKinds(Object.fromEntries(preview.panels.map((p) => [p.id, v])))}
              className={cn(
                "min-h-9 flex-1 border-l border-line-strong px-2 text-footnote first:border-l-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
                all === v ? "bg-accent-soft font-medium text-accent-soft-fg" : "bg-field text-fg-muted",
              )}
            >
              {t}
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-caption1 text-fg-muted">
          {all === null ? "Mixed. Each panel below has its own choice." : all === "keep" ? "Each panel keeps the kind it was exported with." : `Every panel imports as ${KIND_WORD[all].toLowerCase()}: ${KIND_HELP[all]}.`}
        </p>
      </div>
      <div className={rows} aria-label="Kind for each panel">
        {preview.panels.map((p) => (
          <div key={p.id} className={row}>
            <span className="flex min-w-0 flex-col">
              <span className="text-footnote font-medium">{p.name}</span>
              <span className="text-caption1 text-fg-muted">In the file: {KIND_WORD[p.kind]}</span>
            </span>
            <select className={select} aria-label={`Kind for ${p.name}`} value={kinds[p.id] ?? "keep"} onChange={(e) => setKinds({ ...kinds, [p.id]: e.target.value as Choice })}>
              <option value="keep">Keep ({KIND_WORD[p.kind]})</option>
              <option value="staff">Staff</option>
              <option value="volunteer">Volunteer</option>
            </select>
          </div>
        ))}
      </div>
    </>
  );
}

function remapCount(missing: MissingComponent[], remap: Record<string, string>) {
  let rebound = 0;
  let done = 0;
  let left = 0;
  for (const m of missing) {
    if (remap[m.component]) {
      done++;
      rebound += m.objects;
    } else left += m.objects;
  }
  return { rebound, done, left };
}

function ComponentStep({ preview, remap, setRemap }: { preview: QsysImportPreview; remap: Record<string, string>; setRemap: (r: Record<string, string>) => void }) {
  const rc = remapCount(preview.missing, remap);
  return (
    <>
      <div className={rows}>
        {preview.missing.map((m) => {
          const sel = remap[m.component] ?? "";
          const type = m.type === null ? null : componentTypeText(m.type);
          return (
            <div key={m.component} className="flex flex-col gap-2 border-t border-line p-3 first:border-t-0" data-qsys-import-missing={m.component}>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-mono text-footnote font-medium">{m.component}</span>
                {type && <span className="inline-block rounded-full bg-fill px-2 text-caption1 leading-[18px] text-fg-muted">{type}</span>}
                <span className="text-caption1 text-fg-muted">
                  <Count k={m.objects} one="object" many="objects" /> on <Count k={m.perPanel.length} one="panel" many="panels" />
                </span>
              </div>
              {m.candidates.length === 0 ? (
                <p className="text-caption1 text-fg-muted">
                  {type ? `No ${type} components in this design; stays unbound.` : "The file does not say what this component is, so none can stand in for it; stays unbound."}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <select className={cn(select, "min-w-0 flex-[1_1_200px]")} aria-label={`Component for ${m.component}`} value={sel} onChange={(e) => setRemap({ ...remap, [m.component]: e.target.value })}>
                      <option value="">Leave unbound</option>
                      {m.candidates.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <p className={cn("text-caption1", sel ? "text-accent" : "text-fg-muted")}>
                    {sel ? (
                      <>
                        Rebinds <Count k={m.objects} one="object" many="objects" /> to <Mono>{sel}</Mono>.
                      </>
                    ) : (
                      <>
                        Stays unbound. <Count k={m.objects} one="object" many="objects" /> {m.objects === 1 ? "shows" : "show"} on the binding check.
                      </>
                    )}
                  </p>
                </>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-caption1 text-fg-muted" aria-live="polite">
        <span>
          <N k={rc.done} /> of <N k={preview.missing.length} /> matched
        </span>
        <span>
          <Count k={rc.rebound} one="object" many="objects" /> rebound
        </span>
        <span className={cn(rc.left > 0 && "text-warn-11")}>
          <N k={rc.left} /> stay unbound
        </span>
      </div>
    </>
  );
}

function ReviewStep({ preview, kinds, remap }: { preview: QsysImportPreview; kinds: Record<string, Choice>; remap: Record<string, string> }) {
  const rc = remapCount(preview.missing, remap);
  return (
    <>
      <div className={rows}>
        {preview.panels.map((p) => {
          const kind = kindOf(kinds[p.id], p.kind);
          return (
            <div key={p.id} className={row}>
              <span className="flex min-w-0 flex-col">
                <span className="text-footnote font-medium">{p.name}</span>
                <span className="text-caption1 text-fg-muted">
                  Opens at <span className="font-mono text-fg">{qsysPanelPath(p.landsAt)}</span>
                  {p.landsAt !== p.slug && (
                    <>
                      , since <Mono>{qsysPanelPath(p.slug)}</Mono> is taken here
                    </>
                  )}
                </span>
              </span>
              <span className="text-caption1 text-fg-muted">
                {KIND_WORD[kind]}
                {kind !== p.kind && ` (file: ${p.kind})`}
              </span>
            </div>
          );
        })}
      </div>
      {preview.coreConnected ? (
        preview.missing.length > 0 && (
          <div className={rows}>
            <div className="flex flex-col gap-0.5 px-3 py-2.5">
              <span className="text-footnote font-medium">Components</span>
              {preview.missing.map((m) => (
                <span key={m.component} className="text-caption1 text-fg-muted">
                  <Mono strong>{m.component}</Mono>{" "}
                  {remap[m.component] ? (
                    <>
                      <span className="text-fg-subtle">&rarr;</span> <Mono strong>{remap[m.component]}</Mono>, <Count k={m.objects} one="object" many="objects" />
                    </>
                  ) : (
                    "stays unbound"
                  )}
                </span>
              ))}
            </div>
          </div>
        )
      ) : (
        <p className="rounded-lg bg-fill px-2.5 py-2 text-caption1 text-fg-muted">
          No Q-SYS Core is connected, so components are not matched and the bindings are not checked. The panels arrive as the file has them and their controls stay greyed until a Core is connected.
        </p>
      )}
      {preview.coreConnected && rc.left > 0 && (
        <p className="rounded-lg bg-warn-9/14 px-2.5 py-2 text-caption1 text-warn-11">
          <Count k={rc.left} one="object" many="objects" /> will stay unbound until you bind them in the editor.
        </p>
      )}
    </>
  );
}

function ResultView({ report, fileName, onClose, onToBindingCheck }: { report: ImportReport; fileName: string; onClose: () => void; onToBindingCheck: () => void }) {
  const panels = report.qsysPanels;
  const remaps = report.qsysImport?.remaps ?? [];
  const unbound = report.qsysImport?.unbound ?? null;
  const gaps = panels.filter((p) => p.missingSiblings.length > 0);
  // What the import itself reported as not done: a file's keys it could not use, a server that did not pick the views up,
  // a picture that did not come across. A 200 with any of these is not a clean success.
  const notes = [...report.skipped, ...report.images.failed.map((f) => `The picture ${f} could not be written`)];
  const link = (
    <button type="button" className="font-medium underline" onClick={onToBindingCheck}>
      binding check
    </button>
  );
  return (
    <>
      <div className="flex flex-col gap-4 overflow-auto px-4 pb-2 pt-5 @[421px]:px-6 @[421px]:pt-6">
        <div>
          <DialogTitle className="pr-7 text-[15px] leading-5">
            Imported <Count k={panels.length} one="panel" many="panels" />
          </DialogTitle>
          <DialogDescription className="mt-1">
            From <Mono>{fileName}</Mono>. The panels are on the page behind this.
          </DialogDescription>
        </div>
        <div className={rows}>
          {panels.map((p) => (
            <div key={p.id} className={row}>
              <span className="flex min-w-0 flex-col">
                <span className="text-footnote font-medium">{p.name}</span>
                <span className="text-caption1 text-fg-muted">
                  Opens at <span className="font-mono text-fg">{qsysPanelPath(p.slug)}</span>
                  {p.renamedFrom !== undefined && (
                    <>
                      . <Mono>{qsysPanelPath(p.renamedFrom)}</Mono> is taken here; that panel is untouched
                    </>
                  )}
                </span>
              </span>
              <span className="text-caption1 text-fg-muted">
                {p.kind ? KIND_WORD[p.kind] : ""}
                {p.kind && p.fileKind && p.kind !== p.fileKind ? ` (file: ${p.fileKind})` : ""}
              </span>
            </div>
          ))}
        </div>
        {remaps.length > 0 && (
          <div className={rows}>
            <div className="flex flex-col gap-0.5 px-3 py-2.5">
              <span className="text-footnote font-medium">Components matched</span>
              {remaps.map((m) => (
                <span key={m.from} className="text-caption1 text-fg-muted">
                  <Mono strong>{m.from}</Mono> <span className="text-fg-subtle">&rarr;</span> <Mono strong>{m.to}</Mono>, <Count k={m.objects} one="object" many="objects" /> rebound
                </span>
              ))}
            </div>
          </div>
        )}
        {unbound === null ? (
          <p className="rounded-lg bg-fill px-2.5 py-2 text-caption1 text-fg-muted">
            No Core was connected, so the bindings were not checked. Connect one and read the {link}.
          </p>
        ) : unbound > 0 ? (
          <p role="status" className="rounded-lg bg-warn-9/14 px-2.5 py-2 text-caption1 text-warn-11">
            <N k={unbound} /> {unbound === 1 ? "object stays" : "objects stay"} unbound. They are on the {link}.
          </p>
        ) : (
          <p role="status" className="rounded-lg bg-ok-9/14 px-2.5 py-2 text-caption1 text-ok-11">
            Every object is bound to a component in this design.
          </p>
        )}
        {gaps.map((gap) => (
          <p key={gap.id} className="rounded-lg bg-fill px-2.5 py-2 text-caption1 text-fg-muted">
            {gap.name} names <Mono>{gap.missingSiblings.join(", ")}</Mono> for its cog menu, and no panel has that address. It is kept, the cog menu leaves it out, and the Panels list names it.
          </p>
        ))}
        {notes.length > 0 && (
          <div role="alert" className="flex flex-col gap-1 rounded-lg bg-warn-9/14 px-2.5 py-2 text-caption1 text-warn-11" data-qsys-import-notes>
            {notes.map((n, i) => (
              <span key={i}>{n}</span>
            ))}
          </div>
        )}
        <p className="text-caption1 text-fg-muted">The allowlist does not travel in a file. Add the controls these panels use under Allowlist, or they stay read-only.</p>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 px-4 pb-4 pt-3 @[421px]:px-6 @[421px]:pb-6 @[421px]:pt-4">
        <Button variant="accent" onClick={onClose}>
          Done
        </Button>
      </div>
    </>
  );
}
