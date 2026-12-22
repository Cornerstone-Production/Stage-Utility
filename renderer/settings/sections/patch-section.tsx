import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLatestRef } from "@renderer/lib/use-latest-ref";
import { UploadIcon, PlusIcon, Trash2Icon, PrinterIcon } from "lucide-react";

import { errorMessage } from "@main/services/errors";
import { invoke, onNotification, type ApiError } from "../../lib/api";
import { useFailedReads } from "../../lib/use-failed-reads";
import { LeaveGuard } from "../../components/leave-guard";
import { Button, ErrorNote, Input, SkeletonRows, toast, confirm , UnsavedBanner, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui";
import { mergeOverrides, diffEndpoints, endpointsEqual, withoutDevice } from "../../lib/patch-resolve";
import { uid } from "@main/services/uid";
import { plural } from "@main/services/plural";
import { PatchDeviceManager, EYEBROW } from "./patch-device-manager";
import { PatchImport } from "./patch-import";
import { PatchWeekly } from "./patch-weekly";
import { PatchTable } from "./patch-table";
import { ExportMenu } from "./patch-export";
import { RippleSwitch, DEFAULT_RIPPLE, type RippleState } from "./patch-ripple-bar";
import { SheetTabs } from "./patch-sheet-tabs";
import { firstFreeNumbered } from "@main/services/first-free";
import { logFailure } from "../../lib/report-failure";

/** The Editing select's value for this week's one-off tweaks. */
const WEEK = "__week";

/** Assignments with every reference to a variant taken out: the service types and the plans that used it fall back
 *  to the default. A plan's one-off tweaks stay; an entry left with nothing is dropped. */
function withoutVariant(a: PatchAssignments, id: string): PatchAssignments {
  const byPlan: PatchAssignments["byPlan"] = {};
  for (const [planId, entry] of Object.entries(a.byPlan)) {
    const { variantId, ...rest } = entry;
    const kept = variantId === id ? rest : entry;
    if (Object.keys(kept).length) byPlan[planId] = kept;
  }
  return { byServiceType: Object.fromEntries(Object.entries(a.byServiceType).filter(([, vid]) => vid !== id)), byPlan };
}

const emptyAssignments = (): PatchAssignments => ({ byServiceType: {}, byPlan: {} });

/** The file as it is saved: each sheet's endpoints without ones whose every field is empty (a cell typed and
 *  cleared leaves one). Variants and tweaks are diffs against them, where an emptied field is a change, so they are kept. */
function withoutBlankEndpoints(f: PatchFile): PatchFile {
  const blank = (e: PatchEndpoint) => endpointsEqual(e, { rackId: e.rackId, dir: e.dir, index: e.index });
  return { ...f, sheets: f.sheets.map((s) => ({ ...s, endpoints: s.endpoints.filter((e) => !blank(e)) })) };
}

type LoadedPlan = { serviceTypeId: string | null; planId: string | null; planTitle: string | null };

/** What a week's one-off tweaks layer over: the default, with the plan's assigned variant over it. */
function weekBaseOf(s: PatchSheet, plan: LoadedPlan | null): PatchEndpoint[] {
  if (!plan?.planId) return s.endpoints;
  const vid = s.assignments.byPlan[plan.planId]?.variantId ?? (plan.serviceTypeId ? s.assignments.byServiceType[plan.serviceTypeId] : undefined);
  const v = vid ? s.variants.find((x) => x.id === vid) : undefined;
  return v ? mergeOverrides(s.endpoints, v.overrides) : s.endpoints;
}

/** A two-way switch between peers, e.g. Inputs / Outputs. */
function Seg<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: string }[]; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-lg border border-line bg-surface p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`rounded-md px-3 py-1 text-footnote transition-colors ${value === o.value ? "bg-fill-active text-fg" : "text-fg-muted hover:text-fg"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Stage patch editor (Settings → Patch). The patch is a set of SHEETS (tabs) —
 * Analog, Dante, WSG, Monitoring, … — each a rack-centric input/output patch with
 * its own devices, named variants, and per-service-type weekly assignment (see
 * docs/patch-sheet/DESIGN.md). Edits a local draft and saves the whole file via
 * patch:save (broadcasts patch:updated for live sync). Within a sheet, editing
 * "Default" changes its base patch; editing a variant stores only diffs.
 *
 * Layout: sheet tabs and toolbar on top; beside the sheet, a column holding the
 * Devices and Weekly assignment cards; the sheet itself is one card per rack.
 */
export function PatchSection() {
  const [saved, setSaved] = useState<PatchFile | null>(null);
  const [draft, setDraft] = useState<PatchFile | null>(null);
  const [activeSheetId, setActiveSheetId] = useState<string>("");
  const [dir, setDir] = useState<"in" | "out">("in");
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editingVariantId, setEditingVariantId] = useState<string | null>(null);
  const [group, setGroup] = useState<"rack" | "device">("rack");
  const [ripple, setRipple] = useState<RippleState>(DEFAULT_RIPPLE);
  const [plan, setPlan] = useState<LoadedPlan | null>(null);
  const { failed, fail } = useFailedReads<"patch" | "plan">("patch");

  const dirty = useMemo(() => (draft && saved ? JSON.stringify(draft) !== JSON.stringify(saved) : false), [draft, saved]);
  const dirtyRef = useLatestRef(dirty);
  /** The newest file the server has announced on patch:updated. */
  const announced = useRef<PatchFile | null>(null);
  /**
   * Show what a read or a save answered, unless the server announced a newer
   * file while it was out. A save is announced before it is answered, so another
   * window's save can land between the two; every save is stamped after the one
   * it replaces (patch-store.ts), so the stamp says which is newer.
   *
   * `sent` is the draft a save sent. The table stays editable while it is out, so a
   * draft edited since is kept, still unsaved, and based on this save's answer.
   */
  const adopt = useCallback((answer: PatchFile, sent?: PatchFile) => {
    const newer = announced.current;
    const shown = newer && Date.parse(newer.updatedAt) > Date.parse(answer.updatedAt) ? newer : answer;
    setSaved(shown);
    setDraft((d) => (!sent || d === sent ? shown : d && { ...d, updatedAt: answer.updatedAt }));
  }, []);

  useEffect(() => {
    invoke<PatchFile>("patch:get")
      .then((f) => { adopt(f); setActiveSheetId(f.sheets[0]?.id ?? ""); })
      .catch((err: unknown) => {
        // NOT an empty patch. This used to draw a blank default sheet, which
        // looked like a new install and which Save would have written over the
        // real patch. A `patch:updated` push still brings the editor up.
        fail("patch", "the patch", err);
      });
    invoke<StageState>("stage:getState")
      .then((s) => setPlan({ serviceTypeId: s.serviceTypeId, planId: s.planId, planTitle: s.planTitle }))
      .catch((err: unknown) => {
        // Not "no plan this week", which is what a null plan already says: it
        // hides This week without a word.
        fail("plan", "the current plan", err);
      });
    return onNotification("patch:updated", (p) => {
      const f = p as PatchFile;
      announced.current = f;
      setSaved(f);
      if (!dirtyRef.current) setDraft(f);
    });
  }, [adopt, dirtyRef, fail]);

  async function save() {
    if (!draft) return;
    const sent = draft;
    setSaving(true);
    try {
      // The draft's updatedAt is the file it was edited from: the server refuses it if another window saved since.
      adopt(await invoke<PatchFile>("patch:save", { file: withoutBlankEndpoints(sent), base: sent.updatedAt }), sent);
      toast.success("Patch saved");
    } catch (e) {
      if ((e as ApiError).code === "stale") {
        await resolveStale(e as ApiError);
      } else if ((e as ApiError).code === "plot-links-not-updated") {
        // The patch WAS saved (and announced); what failed is the stage plot points following it.
        // The answer carries no file, so read what is stored: the page must not show it as unsaved.
        toast.error(errorMessage(e));
        logFailure("patch", "update the stage plot points after the patch saved", e);
        try {
          adopt(await invoke<PatchFile>("patch:get"), sent);
        } catch (readErr) {
          fail("patch", "the patch after a save", readErr);
        }
      } else {
        toast.error(`Couldn't save the patch: ${errorMessage(e)}`);
      }
    } finally {
      setSaving(false);
    }
  }

  /** Another window saved since this draft was loaded. The draft stays on screen until the operator picks. */
  async function resolveStale(e: ApiError) {
    const reload = await confirm({
      title: "Someone else saved the patch",
      message: `${errorMessage(e)} Reload to load theirs, which discards yours, or keep yours on screen: saving them then replaces theirs.`,
      confirmLabel: "Reload theirs",
      cancelLabel: "Keep mine",
      destructive: true,
    });
    if (!reload) {
      const current = e.body?.updatedAt;
      if (typeof current === "string") setDraft((d) => (d ? { ...d, updatedAt: current } : d));
      return;
    }
    try {
      adopt(await invoke<PatchFile>("patch:get"));
    } catch (readErr) {
      fail("patch", "the patch after another window saved it", readErr);
      toast.error("Couldn't load their version. Your changes are still here; try again.");
    }
  }

  if (!draft) {
    return (
      <div className="py-6">
        {failed.has("patch") ? (
          <ErrorNote>Couldn't load the patch. Nothing has been changed; reload the page to try again.</ErrorNote>
        ) : (
          <SkeletonRows rows={4} />
        )}
      </div>
    );
  }

  // Active sheet (fall back to the first if the id drifted, e.g. after a delete).
  const sheet = draft.sheets.find((s) => s.id === activeSheetId) ?? draft.sheets[0];

  // Slice setters write back into the active sheet within the file.
  const patchSheet = (fn: (s: PatchSheet) => PatchSheet) =>
    setDraft((d) => (d ? { ...d, sheets: d.sheets.map((s) => (s.id === sheet.id ? fn(s) : s)) } : d));
  // Each takes an updater, run on the sheet as it is when it applies: two edits before a re-render both land.
  const changeDevices = (change: (prev: PatchDevice[]) => PatchDevice[]) => patchSheet((s) => ({ ...s, devices: change(s.devices) }));
  const changeEndpoints = (change: (prev: PatchEndpoint[]) => PatchEndpoint[]) => patchSheet((s) => ({ ...s, endpoints: change(s.endpoints) }));
  const changeAssignments = (change: (prev: PatchAssignments) => PatchAssignments) => patchSheet((s) => ({ ...s, assignments: change(s.assignments) }));
  const changeVariants = (change: (prev: PatchVariant[]) => PatchVariant[]) => patchSheet((s) => ({ ...s, variants: change(s.variants) }));

  /** Removes a device with its endpoints and the hops through it, in one change, once the operator says so. */
  async function removeDevice(id: string): Promise<boolean> {
    const d = sheet.devices.find((x) => x.id === id);
    if (!d) return false;
    const { endpoints, hops, variants, plans } = withoutDevice(sheet, id);
    const goes = [endpoints && `its ${plural(endpoints, "endpoint")}`, hops && `the ${plural(hops, "hop")} through it`].filter(Boolean).join(" and ");
    const elsewhere = [variants && plural(variants, "variant"), plans && plural(plans, "plan")].filter(Boolean).join(" and ");
    const message = `Remove "${d.name || "Unnamed device"}"?${goes ? ` This also removes ${goes}${elsewhere ? `, including in ${elsewhere}` : ""}.` : ""} Discard before saving to undo it.`;
    if (!(await confirm({ title: "Remove device?", message, confirmLabel: "Remove", destructive: true }))) return false;
    // On the sheet as it is when the confirm is answered, not as it was when Remove was pressed.
    patchSheet((s) => withoutDevice({ ...s, devices: s.devices.filter((x) => x.id !== id) }, id).sheet);
    return true;
  }

  // Sheet management (tabs).
  function switchSheet(id: string) {
    setActiveSheetId(id);
    setEditingVariantId(null);
  }
  function addSheet() {
    const id = uid("sheet");
    const s: PatchSheet = { id, name: firstFreeNumbered("Sheet", (candidate) => draft!.sheets.some((x) => x.name === candidate), draft!.sheets.length + 1), kind: "custom", devices: [], endpoints: [], variants: [], assignments: emptyAssignments() };
    setDraft((d) => (d ? { ...d, sheets: [...d.sheets, s] } : d));
    switchSheet(id);
  }
  function renameSheet(name: string) {
    patchSheet((s) => ({ ...s, name }));
  }
  async function deleteSheet() {
    if (draft!.sheets.length <= 1) return;
    if (!(await confirm({ title: "Delete sheet?", message: `Delete the "${sheet.name}" sheet, including its devices and patch?`, confirmLabel: "Delete", destructive: true }))) return;
    // Filtered from the draft as it is when the confirm is answered: an edit made to another sheet meanwhile stays.
    setDraft((d) => (d ? { ...d, sheets: d.sheets.filter((s) => s.id !== sheet.id) } : d));
    switchSheet(draft!.sheets.find((s) => s.id !== sheet.id)!.id);
  }

  const racks = sheet.devices.filter((d) => d.kind === "rack");
  const stageDevices = sheet.devices.filter((d) => d.kind !== "rack");
  const isWeek = editingVariantId === WEEK && !!plan?.planId;
  const editingVariant = editingVariantId && editingVariantId !== WEEK ? sheet.variants.find((v) => v.id === editingVariantId) ?? null : null;

  const weekBase = weekBaseOf(sheet, plan);
  const weekTweaks = plan?.planId ? sheet.assignments.byPlan[plan.planId]?.tweaks ?? {} : {};

  // What the table shows + where edits go: Default, a variant (diffed vs default),
  // or this week's tweaks (diffed vs default+variant, stored under the plan).
  const tableEndpoints = isWeek
    ? mergeOverrides(weekBase, weekTweaks)
    : editingVariant
      ? mergeOverrides(sheet.endpoints, editingVariant.overrides)
      : sheet.endpoints;

  // Each branch reads the sheet as it is when the change applies, not as this render drew it.
  const onTableChange = (change: (prev: PatchEndpoint[]) => PatchEndpoint[]) => {
    if (isWeek && plan?.planId) {
      const pid = plan.planId;
      patchSheet((s) => {
        const base = weekBaseOf(s, plan);
        const tweaks = diffEndpoints(change(mergeOverrides(base, s.assignments.byPlan[pid]?.tweaks ?? {})), base);
        const byPlan = { ...s.assignments.byPlan };
        const entry = { ...(byPlan[pid] ?? {}) };
        if (Object.keys(tweaks).length) entry.tweaks = tweaks;
        else delete entry.tweaks;
        if (Object.keys(entry).length) byPlan[pid] = entry;
        else delete byPlan[pid];
        return { ...s, assignments: { ...s.assignments, byPlan } };
      });
      return;
    }
    if (!editingVariant) { changeEndpoints(change); return; }
    const id = editingVariant.id;
    patchSheet((s) => ({
      ...s,
      variants: s.variants.map((v) => (v.id === id ? { ...v, overrides: diffEndpoints(change(mergeOverrides(s.endpoints, v.overrides)), s.endpoints) } : v)),
    }));
  };

  function newVariant() {
    const v: PatchVariant = { id: uid("var"), name: firstFreeNumbered("Variant", (candidate) => sheet.variants.some((x) => x.name === candidate), sheet.variants.length + 1), overrides: {} };
    changeVariants((prev) => [...prev, v]);
    setEditingVariantId(v.id);
  }
  function renameVariant(id: string, name: string) {
    changeVariants((prev) => prev.map((v) => (v.id === id ? { ...v, name } : v)));
  }
  async function deleteVariant(id: string) {
    const v = sheet.variants.find((x) => x.id === id);
    if (!(await confirm({ title: "Delete variant?", message: `Delete "${v?.name ?? "variant"}"? Weeks using it fall back to the default.`, confirmLabel: "Delete", destructive: true }))) return;
    // Run on the sheet as it is when the confirm is answered, not as it was when Delete was pressed.
    patchSheet((s) => ({
      ...s,
      variants: s.variants.filter((x) => x.id !== id),
      assignments: withoutVariant(s.assignments, id),
    }));
    setEditingVariantId(null);
  }

  return (
    <div className="flex flex-col gap-4">
      {/* The editor is a route of its own, so a sidebar link or Back unmounts it and the draft with it. */}
      <LeaveGuard dirty={dirty} message="The patch has changes that are not saved. Leaving loses them." />
      {dirty && (
        // pointer-events-none on the full-width wrapper so its transparent area
        // doesn't swallow clicks meant for the sticky ripple bar beneath it; only
        // the banner box itself (pointer-events-auto) is interactive.
        <div className="pointer-events-none sticky top-1 z-30 flex justify-end">
          <UnsavedBanner
            className="pointer-events-auto"
            compact
            saving={saving}
            onSave={save}
            onDiscard={() => saved && setDraft(saved)}
          />
        </div>
      )}

      {/* Sheet tabs, with the active one's Rename / Delete menu, and what is done
          with the whole sheet: import, export, print. */}
      <div className="patch-print-hide flex flex-wrap items-center gap-2 border-b border-line">
        <SheetTabs
          sheets={draft.sheets}
          activeId={sheet.id}
          onSwitch={switchSheet}
          onAdd={addSheet}
          onRename={renameSheet}
          onDelete={deleteSheet}
        />
        <div className="ml-auto flex items-center gap-1.5 pb-1.5">
          <Button variant="filled" size="small" onClick={() => setImporting((v) => !v)}>
            <UploadIcon className="size-3.5" /> Import
          </Button>
          <ExportMenu
            sheetId={sheet.id}
            variantId={editingVariant?.id ?? null}
            plan={isWeek && plan?.planId ? { planId: plan.planId, serviceTypeId: plan.serviceTypeId } : null}
            dirty={dirty}
          />
          <Button variant="filled" size="small" onClick={() => window.print()}>
            <PrinterIcon className="size-3.5" /> Print
          </Button>
        </div>
      </div>

      {/* Inputs / Outputs, which patch is being edited, how it is grouped, ripple */}
      <div className="patch-print-hide flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <Seg
          label="Direction"
          value={dir}
          onChange={setDir}
          options={[{ value: "in", label: "Inputs" }, { value: "out", label: "Outputs" }]}
        />
        <span className={`ml-1.5 ${EYEBROW}`}>Editing</span>
        {/* WEEK is only offered while a plan is loaded, so an operator editing
            this week's tweaks when the plan drops out would otherwise see the
            switcher snap to "Default patch" and start writing there. */}
        <Select value={editingVariantId ?? ""} onValueChange={(v) => setEditingVariantId(v || null)}>
          <SelectTrigger className="px-2" aria-label="Patch being edited"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="">Default patch</SelectItem>
            {plan?.planId && <SelectItem value={WEEK}>This week{plan.planTitle ? ` — ${plan.planTitle}` : ""}</SelectItem>}
            {sheet.variants.map((v) => (
              <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {editingVariant ? (
          <>
            <Input value={editingVariant.name} onChange={(e) => renameVariant(editingVariant.id, e.target.value)} className="w-40" placeholder="Variant name" aria-label="Variant name" />
            <button type="button" onClick={() => deleteVariant(editingVariant.id)} className="touch-target rounded-md p-1.5 text-fg-subtle hover:bg-fill hover:text-danger-11 transition-colors" aria-label="Delete variant">
              <Trash2Icon className="size-4" />
            </button>
            <span className="text-caption2 text-fg-muted">Only changes vs the default are saved.</span>
          </>
        ) : isWeek ? (
          <span className="text-caption2 text-fg-muted">One-off tweaks for this week only — saved over the assigned base.</span>
        ) : (
          <Button variant="transparent" size="small" onClick={newVariant}>
            <PlusIcon className="size-3.5" /> New variant
          </Button>
        )}
        <span className="flex-1" />
        <Seg
          label="Group by"
          value={group}
          onChange={setGroup}
          options={[{ value: "rack", label: "By rack" }, { value: "device", label: "By device" }]}
        />
        {/* Ripple fills down a rack, so it has nothing to do in By device. */}
        {group === "rack" && <RippleSwitch ripple={ripple} setRipple={setRipple} />}
      </div>

      {importing && (
        <PatchImport devices={sheet.devices} dir={dir} onChange={changeEndpoints} onClose={() => setImporting(false)} />
      )}

      {failed.has("plan") && (
        <ErrorNote className="patch-print-hide">Couldn't load the current plan, so This week isn't offered.</ErrorNote>
      )}

      {/* Devices and weekly assignment beside the sheet. On paper only the sheet
          prints, and the print stylesheet releases this grid (see styles.css). */}
      <div className="grid items-start gap-3.5 lg:grid-cols-[250px_minmax(0,1fr)]">
        <aside className="patch-print-hide flex flex-col gap-3">
          <PatchDeviceManager devices={sheet.devices} onChange={changeDevices} onRemove={removeDevice} />
          <PatchWeekly variants={sheet.variants} assignments={sheet.assignments} plan={plan} onChange={changeAssignments} />
        </aside>
        {/* The only thing that belongs on paper. Everything else here is editing
            chrome and is hidden by the print stylesheet. */}
        <div className="patch-print-sheet min-w-0">
          <PatchTable
            dir={dir}
            group={group}
            racks={racks}
            stageDevices={stageDevices}
            endpoints={tableEndpoints}
            onChange={onTableChange}
            ripple={ripple}
            setRipple={setRipple}
            showOwner={sheet.kind !== "analog"}
          />
        </div>
      </div>
    </div>
  );
}
