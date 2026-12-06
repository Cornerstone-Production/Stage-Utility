// qsys-panel-import.ts — what a view file does to this Core's Q-SYS panels, before and while it lands.
//
// Three jobs, all pure (no store, no log; the callers hold both):
//
//   componentTypesOf   what an export records: the Type of each component its panels
//                      use, as the exporting Core reported it. A file carries addresses
//                      (component, control) and nothing says what a component IS, so
//                      without this the import could not tell which design component is
//                      a fair stand-in for one the file names.
//   previewQsysImport  what importing the file would do, without writing: each panel's
//                      address and kind, its object count, and the components the file
//                      uses that this design lacks, with the same-Type candidates here.
//   applyQsysChoices   the operator's two choices, applied to the file's views before
//                      they land: a kind per panel, and a design component per missing one.
//
// A remap only rebinds to a component of the same Type that is in the design. The Type
// of a component the file names comes from the file (componentTypes) and nowhere else:
// a file exported with no Core connected carries none, and then nothing is offered and
// a remap of that component is refused, never guessed.

import { slotsOf, type PanelKind, type QsysBinding } from "../../types/qsys.js";
import type { LayoutObject, View } from "../../types/views.js";
import { walkLayoutObjects } from "../layout-walk.js";
import { landQsysPanels } from "./qsys-import.js";
import type { QsysCatalog } from "./qsys-service.js";

/** The Core's components as a lookup: Code Name to Type. Null while no Core is connected. */
export type DesignTypes = ReadonlyMap<string, string>;

export function designTypesOf(catalog: QsysCatalog | null): DesignTypes | null {
  return catalog ? new Map(catalog.components.map((c) => [c.name, c.type])) : null;
}

/** The components a layout object binds, indicators included, each once. */
function componentsOf(o: LayoutObject): Set<string> {
  const out = new Set<string>();
  for (const { binding } of slotsOf(o.config)) {
    if (!binding) continue;
    out.add(binding.component);
    if (binding.indicator) out.add(binding.indicator.component);
  }
  return out;
}

/** A panel's objects (containers' children included) and, per component it binds, how many objects bind it and which controls. */
function usesOf(view: View): { objects: number; uses: Map<string, { objects: number; controls: Set<string> }> } {
  const uses = new Map<string, { objects: number; controls: Set<string> }>();
  let objects = 0;
  walkLayoutObjects(view.layout?.objects ?? [], (o) => {
    objects++;
    for (const comp of componentsOf(o)) {
      const u = uses.get(comp) ?? { objects: 0, controls: new Set<string>() };
      u.objects++;
      uses.set(comp, u);
    }
    for (const { binding } of slotsOf(o.config)) {
      for (const b of binding ? [binding, ...(binding.indicator ? [binding.indicator] : [])] : []) uses.get(b.component)?.controls.add(b.control);
    }
  });
  return { objects, uses };
}

/** The Type of every component the panels in `views` bind that the Core has, for an export to carry. */
export function componentTypesOf(views: readonly View[], design: DesignTypes | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!design) return out;
  for (const v of views) {
    if (!v.qsys) continue;
    for (const comp of usesOf(v).uses.keys()) {
      const type = design.get(comp);
      if (type !== undefined) out[comp] = type;
    }
  }
  return out;
}

/** The file's recorded component Types, read as a lookup. Anything that is not text is not a Type. */
export function fileTypesOf(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [comp, type] of Object.entries(raw)) if (typeof type === "string" && type) out.set(comp, type);
  return out;
}

export interface PanelPreview {
  /** The panel's id in the FILE: the key the kind choice is made under. */
  id: string;
  name: string;
  /** The address the file names, and the one it would land at here. */
  slug: string;
  landsAt: string;
  kind: PanelKind;
  objects: number;
}

export interface MissingComponent {
  component: string;
  /** What the file says it is; null when the file does not say (exported with no Core). */
  type: string | null;
  /** Objects that bind it, across all the panels, and per panel (by the file's id). */
  objects: number;
  perPanel: { id: string; objects: number }[];
  controls: string[];
  /** Components in this design of the same Type; none when the Type is unknown. */
  candidates: string[];
}

export interface QsysImportPreview {
  panels: PanelPreview[];
  objects: number;
  /** Whether a Core is connected; when not, nothing is matched and `missing` is empty. */
  coreConnected: boolean;
  missing: MissingComponent[];
  /** Siblings a panel names that no panel will have after the import. */
  missingSiblings: { panel: string; names: string[] }[];
}

const panelsOf = (views: readonly View[]): View[] => views.filter((v) => v.qsys);

/**
 * What importing `views` would do against the views already here and the Core's
 * design. `views` are the file's views as the importer reads them (checked blocks).
 * Throws when the file holds no Q-SYS panel: this is the Q-SYS page's import.
 */
export function previewQsysImport(views: readonly View[], fileTypes: ReadonlyMap<string, string>, existing: readonly View[], design: DesignTypes | null): QsysImportPreview {
  const panels = panelsOf(views);
  if (panels.length === 0) throw new Error("import — this file has no Q-SYS panels in it");
  const landed = landQsysPanels(panels, existing);
  const byId = new Map(landed.panels.map((p) => [p.id, p]));

  const previews: PanelPreview[] = [];
  const perComponent = new Map<string, { perPanel: { id: string; objects: number }[]; controls: Set<string> }>();
  let total = 0;
  for (const v of panels) {
    const { objects, uses } = usesOf(v);
    total += objects;
    previews.push({ id: v.id, name: v.name, slug: v.qsys!.slug, landsAt: byId.get(v.id)!.slug, kind: v.qsys!.kind, objects });
    for (const [comp, u] of uses) {
      const c = perComponent.get(comp) ?? { perPanel: [], controls: new Set<string>() };
      c.perPanel.push({ id: v.id, objects: u.objects });
      for (const ctl of u.controls) c.controls.add(ctl);
      perComponent.set(comp, c);
    }
  }

  const missing: MissingComponent[] = [];
  if (design) {
    for (const [component, c] of perComponent) {
      if (design.has(component)) continue;
      const type = fileTypes.get(component) ?? null;
      missing.push({
        component,
        type,
        objects: c.perPanel.reduce((n, p) => n + p.objects, 0),
        perPanel: c.perPanel,
        controls: [...c.controls].sort(),
        candidates: type === null ? [] : [...design].filter(([, t]) => t === type).map(([name]) => name).sort(),
      });
    }
    missing.sort((a, b) => a.component.localeCompare(b.component));
  }

  // The addresses each panel lands under, so a sibling the file names follows a rename.
  const missingSiblings = landed.panels.filter((p) => p.missingSiblings.length > 0).map((p) => ({ panel: p.name, names: p.missingSiblings }));
  return { panels: previews, objects: total, coreConnected: design !== null, missing, missingSiblings };
}

/** What the operator chose on the import dialog, already read into Maps. */
export interface QsysChoices {
  /** The file's panel id to the kind it should import as. A panel not here keeps the file's. */
  kinds: ReadonlyMap<string, PanelKind>;
  /** A component the file names that this design lacks, to the design component to use. */
  remap: ReadonlyMap<string, string>;
  /** The Core's components, or null with none connected. */
  design: DesignTypes | null;
  /** What the file says each component is (fileTypesOf). */
  fileTypes: ReadonlyMap<string, string>;
}

export interface AppliedChoices {
  views: View[];
  /** Per panel (by the file's id), the kind it was exported with and the kind it lands as. */
  kinds: Map<string, { fileKind: PanelKind; kind: PanelKind }>;
  remaps: { from: string; to: string; objects: number }[];
  /** Objects, across the panels, still bound to a component this design lacks; null with no Core. */
  unbound: number | null;
}

/**
 * Apply the choices to the file's views: a kind per panel, and every binding of a
 * remapped component moved to the one picked, in every view of the file (a panel
 * may embed a view with Q-SYS objects). Refuses, writing nothing, a kind that is not
 * staff or volunteer, a remap with no Core connected, a remap of a component the
 * file does not use or this design already has, and a target that is not in the
 * design or is not the same Type the file records for the component it replaces.
 */
export function applyQsysChoices(views: readonly View[], choices: QsysChoices): AppliedChoices {
  const { design, fileTypes } = choices;
  const panels = panelsOf(views);
  const preview = panels.length > 0 ? previewQsysImport(views, fileTypes, [], design) : null;
  const missing = new Map((preview?.missing ?? []).map((m) => [m.component, m]));

  if (choices.remap.size > 0 && design === null) {
    throw new Error("import — no Q-SYS Core is connected, so components cannot be matched; import without matching and bind them in the editor");
  }
  for (const [from, to] of choices.remap) {
    const m = missing.get(from);
    if (!m) throw new Error(`import — ${JSON.stringify(from)} is not a component this file uses that the design lacks`);
    const target = design!.get(to);
    if (target === undefined) throw new Error(`import — ${JSON.stringify(to)} is not a component in the design`);
    if (m.type === null) throw new Error(`import — the file does not say what ${JSON.stringify(from)} is, so no component can stand in for it`);
    if (target !== m.type) throw new Error(`import — ${JSON.stringify(to)} is a ${target} component and ${JSON.stringify(from)} is a ${m.type}: a component is matched only to one of its own type`);
  }

  const kinds = new Map<string, { fileKind: PanelKind; kind: PanelKind }>();
  const out = views.map((v) => {
    const cloned = structuredClone(v);
    if (cloned.qsys) {
      const fileKind = cloned.qsys.kind;
      const kind = choices.kinds.get(v.id) ?? fileKind;
      cloned.qsys = { ...cloned.qsys, kind };
      kinds.set(v.id, { fileKind, kind });
    }
    if (choices.remap.size > 0) {
      walkLayoutObjects(cloned.layout?.objects ?? [], (o) => {
        for (const { binding } of slotsOf(o.config)) rebind(binding, choices.remap);
      });
    }
    return cloned;
  });

  let left = 0;
  if (design) {
    for (const v of out) {
      if (!v.qsys) continue;
      walkLayoutObjects(v.layout?.objects ?? [], (o) => {
        if ([...componentsOf(o)].some((c) => !design.has(c))) left++;
      });
    }
  }
  const unbound = design ? left : null;
  const remaps = [...choices.remap].map(([from, to]) => ({ from, to, objects: missing.get(from)!.objects }));
  return { views: out, kinds, remaps, unbound };
}

function rebind(binding: QsysBinding | null | undefined, remap: ReadonlyMap<string, string>): void {
  if (!binding) return;
  binding.component = remap.get(binding.component) ?? binding.component;
  if (binding.indicator) binding.indicator.component = remap.get(binding.indicator.component) ?? binding.indicator.component;
}
