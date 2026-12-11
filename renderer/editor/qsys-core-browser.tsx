// qsys-core-browser.tsx — pick the control a Q-SYS object binds to, from the live Core.
//
// Components first, then the controls of one that fit the object. What fits is
// decided here and nowhere else, so an object can only be bound to something it
// can use:
//
//   - an object that WRITES (`writable`) is offered only allowlisted controls the
//     writer would accept: not read-only, and a numeric one has write limits
//     (isWritable, the writer's own rule, from main/types/qsys.ts);
//   - an object that only READS is offered every control of the right kind.
//
// With no Core connected it says so and offers nothing: a binding is an address
// on a real design, and a list made up for the occasion would be a way to bind a
// control that is not there. An existing binding stays visible and clearable.
// Nothing is read until the browser is opened.
//
// With component groups set (main/types/qsys-groups.ts), chips over the list show
// one group's components, or those in none; search works inside the chosen one.

import { useEffect, useState } from "react";
import { ChevronLeftIcon, XIcon } from "lucide-react";

import { choicesOf, componentTypeText, isMeterComponent, isReadOnlyDirection, isMeterControl, isSelectorButton, isWritable, kindOf, type QsysBinding } from "@main/types/qsys";
import { allowableEntry } from "@main/types/qsys-allow-entry";
import { inFilter, type ComponentGroup } from "@main/types/qsys-groups";
import { errorMessage } from "@main/services/errors";
import { rangeOf } from "@main/types/qsys-taper";
import { Button, Input } from "../components/ui";
import { invoke, type ApiError } from "../lib/api";
import { cn } from "../lib/cn";
import { logReadFailure, logToServer } from "../lib/client-log";
import { naturalCompare } from "../lib/natural-order";
import { BROWSER_GROUP_KEY, GroupChips, useGroupFilter } from "./qsys-group-chips";

/**
 * What an object wants to bind: a level, an on/off, a button, a choice list, a
 * meter, or text. `press` is a selector's button: a trigger, or an on/off control
 * (a selector plugin's `Button N` is a Boolean, on for the chosen one), both
 * written true on a press. `any` is the allowlist's own picker: every control the
 * Core does not report read-only, whatever its kind.
 */
export type QsysBrowseKind = "any" | "gain" | "boolean" | "trigger" | "press" | "choice" | "meter" | "string";

interface CatalogControl {
  Name: string;
  Type?: string;
  Direction?: string;
  Value?: unknown;
  ValueMin?: number;
  ValueMax?: number;
  Choices?: unknown;
  /** A selector button's name as the Core draws it, when the server could read it. */
  Legend?: string;
}
interface CatalogComponent {
  name: string;
  type: string;
  controls: CatalogControl[];
  /** The Core would not say its buttons' names. */
  legendError?: string;
}
interface AllowEntry {
  component: string;
  control: string;
  min: number | null;
  max: number | null;
}

// The panel's own rules (types/qsys-taper.ts rangeOf, types/qsys.ts choicesOf), so the
// editor offers exactly what a panel will draw live.
const hasRange = (c: CatalogControl) => rangeOf(c) !== null;
const hasChoices = (c: CatalogControl) => choicesOf(c) !== null;

/** Whether a control is the kind of thing an object of `kind` binds to. Writability is separate. */
export function fitsKind(kind: QsysBrowseKind, componentType: string, c: CatalogControl): boolean {
  switch (kind) {
    case "any":
      return !isReadOnlyDirection(c.Direction);
    case "meter":
      return isMeterControl(componentType, { Name: c.Name, Type: String(c.Type ?? "") });
    case "gain":
      // Nothing on a meter component is a level to write: a meter2's hold.time is numeric and ranged, but a setting.
      return kindOf(c) === "number" && hasRange(c) && !isMeterComponent(componentType) && !isMeterControl(componentType, { Name: c.Name, Type: String(c.Type ?? "") });
    case "boolean":
      return kindOf(c) === "boolean";
    case "trigger":
      return kindOf(c) === "trigger";
    case "press":
      return kindOf(c) === "trigger" || kindOf(c) === "boolean";
    case "string":
      return kindOf(c) === "text";
    case "choice":
      return hasChoices(c);
  }
}

export type QsysCoreLoad =
  | { state: "loading" }
  | { state: "no-core" }
  | { state: "failed"; what: "catalog" | "allowlist" }
  /** `groups` null: they could not be read, so the list is not filtered and says so. */
  | { state: "ready"; components: CatalogComponent[]; allow: Map<string, AllowEntry> | null; rev: string | null; groups: ComponentGroup[] | null };
export type { CatalogComponent, CatalogControl, AllowEntry };
export { hasChoices };

const keyOf = (component: string, control: string) => `${component}\u0000${control}`;

/** The name a Core draws on a control, when it reported a non-empty one. */
export const legendOf = (c: CatalogControl): string | null => (typeof c.Legend === "string" && c.Legend.trim() ? c.Legend.trim() : null);
export const allowKey = keyOf;

const LOADING: QsysCoreLoad = { state: "loading" };

/**
 * The Core's catalog (and the allowlist when `writable`) for an editor control,
 * read once per `request`: a number the caller bumps each time it wants a fresh
 * read (a browser opening; the design may have been redeployed since), or null
 * for none. "loading" until that request's read answers.
 */
export function useQsysCoreLoad(request: number | null, writable: boolean): QsysCoreLoad {
  const [answer, setAnswer] = useState<{ request: number; writable: boolean; load: Exclude<QsysCoreLoad, { state: "loading" }> } | null>(null);
  useEffect(() => {
    if (request === null) return;
    let current = true;
    void loadQsysCore(writable).then((load) => {
      if (current) setAnswer({ request, writable, load });
    });
    return () => {
      current = false;
    };
  }, [request, writable]);
  return answer && answer.request === request && answer.writable === writable ? answer.load : LOADING;
}

/** What a Core read says while it is not ready: reading, no Core, or what could not be read. Nothing once ready. */
export function CoreLoadNotice({ load, className }: { load: QsysCoreLoad; className?: string }) {
  switch (load.state) {
    case "loading":
      return <p className={cn("text-caption2 text-fg-muted", className)}>Reading the Core…</p>;
    case "no-core":
      return (
        <p role="status" className={cn("text-caption2 text-fg-muted", className)}>
          No Q-SYS Core is connected, so there is nothing to choose from. Set it up under Settings, Integrations, Q-SYS.
        </p>
      );
    case "failed":
      return (
        <p role="alert" className={cn("text-caption2 text-danger-11", className)}>
          {load.what === "catalog" ? "The Core's controls could not be read. See /log." : "The allowlist could not be read, so no writable control is known. See /log."}
        </p>
      );
    case "ready":
      return null;
  }
}

/** The Core's catalog, the allowlist when `writable`, and the component groups, as the browser reads them. Never throws; says what failed. */
export async function loadQsysCore(writable: boolean): Promise<Exclude<QsysCoreLoad, { state: "loading" }>> {
  let catalog: { components: CatalogComponent[] };
  try {
    catalog = await invoke<{ components: CatalogComponent[] }>("qsys:catalog");
    if (!Array.isArray(catalog?.components)) throw new Error("the catalog answer has no component list");
  } catch (err) {
    // 503 is the server saying there is no connection. Anything else is a failed read.
    if ((err as ApiError).status === 503) return { state: "no-core" };
    logReadFailure("qsys", "the Core's catalog for the control browser", err);
    return { state: "failed", what: "catalog" };
  }
  let allow: Map<string, AllowEntry> | null = null;
  let rev: string | null = null;
  if (writable) {
    try {
      const a = await invoke<{ entries: AllowEntry[]; rev?: string }>("qsys:allowlist");
      allow = new Map(a.entries.map((e) => [keyOf(e.component, e.control), e]));
      rev = a.rev ?? null;
    } catch (err) {
      logReadFailure("qsys", "the allowlist for the control browser", err);
      return { state: "failed", what: "allowlist" };
    }
  }
  let groups: ComponentGroup[] | null = null;
  try {
    groups = (await invoke<{ groups: ComponentGroup[] }>("qsys:groups")).groups;
  } catch (err) {
    logReadFailure("qsys", "the component groups for the control browser", err);
  }
  return { state: "ready", components: catalog.components, allow, rev, groups };
}

export function QsysCoreBrowser({
  kind,
  writable,
  value,
  onChange,
  label = "Control",
  placeholder = "Choose control",
  clearable = true,
  disabled = false,
  exclude,
  onAllowComponent,
}: {
  kind: QsysBrowseKind;
  /** The object WRITES this control: only allowlisted, writable ones are offered. */
  writable: boolean;
  value: QsysBinding | null;
  /** `legend`: the name the Core draws on the chosen control, when it reported one. */
  onChange: (b: QsysBinding | null, legend?: string, control?: CatalogControl, siblings?: CatalogControl[]) => void;
  /** What this binding is called in the inspector ("Fader control", "On trigger"). */
  label?: string;
  /** What the button says while nothing is bound. */
  placeholder?: string;
  /** False where the binding is required (a preset's control): choose another instead. */
  clearable?: boolean;
  /** The button does nothing (a reason is the caller's to give). */
  disabled?: boolean;
  /** Controls not offered, by allowKey(component, control): ones already taken. */
  exclude?: ReadonlySet<string>;
  /**
   * When set, a component that has controls the writer would accept (and not yet
   * taken) offers "Allow all", which calls this with its Code Name and
   * closes the browser. The allowlist page's Add a control passes it.
   */
  onAllowComponent?: (component: string) => void;
}) {
  const [open, setOpen] = useState(false);
  /** Bumped on each open: a fresh read each time, since the design may have been redeployed. */
  const [opened, setOpened] = useState(0);
  const load = useQsysCoreLoad(open ? opened : null, writable);
  const [component, setComponent] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /** The control being allowed (keyOf), and why the last Allow it was refused. */
  const [allowing, setAllowing] = useState<string | null>(null);
  const [allowError, setAllowError] = useState<string | null>(null);
  const groups = load.state === "ready" ? (load.groups ?? []) : [];
  const [filter, setFilter] = useGroupFilter(BROWSER_GROUP_KEY, groups);

  // A binding filled from elsewhere (the strip's Bind a channel) leaves no picker open over it.
  // Watched by identity, not by the control's address: filling the same channel again hands
  // this field a new binding that names the same control, and it closes then too.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setOpen(false);
  }

  /**
   * What the browser lists of a component, each control with whether it can be picked
   * now. An object that writes also sees the controls the writer would accept once
   * allowed (allowableEntry, the rule the server's Allow routes use), marked, with an
   * Allow it action instead of a pick.
   */
  const offered = (comp: CatalogComponent): { c: CatalogControl; needsAllow: boolean }[] =>
    load.state !== "ready"
      ? []
      : comp.controls
          .flatMap((c) => {
            if (!fitsKind(kind, comp.type, c)) return [];
            if (exclude?.has(keyOf(comp.name, c.Name))) return [];
            if (!writable) return [{ c, needsAllow: false }];
            const entry = load.allow?.get(keyOf(comp.name, c.Name));
            // A choice list is written with one of its choices, which bound it in place of a range.
            if (entry) return isWritable(c, entry, kind === "choice") ? [{ c, needsAllow: false }] : [];
            return allowableEntry(comp.type, comp.name, c) ? [{ c, needsAllow: true }] : [];
          })
          .sort((a, b) => naturalCompare(a.c.Name, b.c.Name));

  /** Allow one control the writer would accept, then bind it. A failure leaves the list as it was and says why. */
  const allowAndPick = async (comp: CatalogComponent, c: CatalogControl) => {
    if (load.state !== "ready") return;
    const at = `${comp.name} ${c.Name}`;
    setAllowing(keyOf(comp.name, c.Name));
    setAllowError(null);
    try {
      await invoke("qsys:allowControls", { scope: "control", component: comp.name, control: c.Name, ...(load.rev ? { rev: load.rev } : {}) });
      pick(comp, c);
    } catch (err) {
      logToServer("qsys", `allowing ${at} from the control browser was refused: ${errorMessage(err)}`);
      if ((err as { code?: string }).code === "rev-changed") {
        // Read the Core and the list again, so the next Allow it names the revision that stands.
        setOpened((n) => n + 1);
        setAllowError(`The allowlist changed since this list was read, so ${at} was not allowed. The list is read again; try once more.`);
      } else setAllowError(`${at} was not allowed: ${errorMessage(err)}`);
    } finally {
      setAllowing(null);
    }
  };

  const pick = (comp: CatalogComponent, c: CatalogControl) => {
    onChange({ component: comp.name, control: c.Name }, legendOf(c) ?? undefined, c, comp.controls);
    setOpen(false);
    setQuery("");
    setComponent(null);
  };

  const q = query.trim().toLowerCase();
  const withControls = load.state === "ready" ? load.components.map((c) => ({ comp: c, list: offered(c) })).filter((x) => x.list.length > 0) : [];
  // The chosen group first; the search then looks inside it.
  const listed = withControls.filter((x) => inFilter(x.comp.name, filter, groups));
  const matches = q
    ? listed.flatMap(({ comp, list }) =>
        list.filter((o) => comp.name.toLowerCase().includes(q) || o.c.Name.toLowerCase().includes(q)).map((o) => ({ comp, ...o })),
      )
    : [];
  const chosen = component ? withControls.find((x) => x.comp.name === component) : undefined;

  const row = "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-footnote hover:bg-fill-hover min-h-9";

  const controlRow = (comp: CatalogComponent, c: CatalogControl, showComponent: boolean, needsAllow: boolean) => {
    const name = (
      <span className="min-w-0 truncate">
        <span className="font-mono">{c.Name}</span>
        {legendOf(c) && (
          <>
            {" "}
            <span data-qsys-legend>{legendOf(c)}</span>
          </>
        )}
        {showComponent && (
          <span className="text-fg-muted">
            {" "}
            in {comp.name} <span data-qsys-component-type>{componentTypeText(comp.type)}</span>
          </span>
        )}
      </span>
    );
    if (needsAllow) {
      return (
        <li key={`${comp.name}/${c.Name}`}>
          <div data-qsys-control-blocked={c.Name} className={cn(row, "hover:bg-transparent")}>
            {name}
            <span className="flex shrink-0 items-center gap-2">
              <span className="text-caption2 text-fg-muted">Not allowed</span>
              <Button size="small" variant="transparent" disabled={allowing !== null} aria-label={`Allow ${comp.name} ${c.Name}`} onClick={() => void allowAndPick(comp, c)}>
                Allow it
              </Button>
            </span>
          </div>
        </li>
      );
    }
    return (
      <li key={`${comp.name}/${c.Name}`}>
        <button type="button" data-qsys-control={c.Name} className={row} onClick={() => pick(comp, c)}>
          {name}
          {/* A space for the accessible name; a flex container draws none. */}{" "}
          {kind === "gain" && hasRange(c) && (
            <span className="shrink-0 font-mono text-caption2 text-fg-muted">
              {c.ValueMin} to {c.ValueMax}
            </span>
          )}
        </button>
      </li>
    );
  };

  return (
    <div className="flex w-full min-w-0 flex-col gap-1">
      <div className="flex items-center gap-1">
        <Button
          variant="filled"
          aria-label={label}
          aria-expanded={open}
          disabled={disabled}
          className="min-w-0 flex-1 justify-start"
          onClick={() => {
            setOpened((n) => n + 1);
            setOpen((o) => !o);
            setComponent(null);
            setQuery("");
            setAllowError(null);
          }}
        >
          <span className="truncate font-mono">{value ? `${value.component} / ${value.control}` : placeholder}</span>
        </Button>
        {value && clearable && (
          <Button variant="transparent" iconOnly aria-label={`Clear ${label}`} onClick={() => onChange(null)}>
            <XIcon className="size-3.5" />
          </Button>
        )}
      </div>

      {open && (
        <div className="flex flex-col gap-1 rounded-md border border-line bg-surface p-1.5" data-qsys-browser>
          <CoreLoadNotice load={load} className="px-1" />
          {load.state === "ready" && (
            <>
              <Input aria-label="Search controls" placeholder="Search components and controls" value={query} onChange={(e) => setQuery(e.target.value)} />
              {(!chosen || q) && <GroupChips compact names={withControls.map((x) => x.comp.name)} groups={groups} value={filter} onChange={setFilter} />}
              {load.groups === null && <p className="px-1 text-caption2 text-fg-muted">The component groups could not be read, so every component is listed. See /log.</p>}
              {chosen && !q && (
                <button type="button" className={cn(row, "text-fg-muted")} onClick={() => setComponent(null)}>
                  <span className="flex items-center gap-1">
                    <ChevronLeftIcon className="size-3.5" />
                    Components
                  </span>
                </button>
              )}
              <ul className="flex max-h-64 flex-col overflow-y-auto">
                {q ? (
                  matches.length === 0 ? (
                    <li className="px-2 py-1.5 text-caption2 text-fg-muted">Nothing matches.</li>
                  ) : (
                    matches.slice(0, 200).map(({ comp, c, needsAllow }) => controlRow(comp, c, true, needsAllow))
                  )
                ) : chosen ? (
                  <>
                    {chosen.comp.legendError && chosen.list.some(({ c }) => isSelectorButton(c.Name)) && (
                      <li role="status" className="px-2 py-1.5 text-caption2 text-fg-muted">
                        The Core did not say these buttons&apos; names, so they are listed by number. See /log.
                      </li>
                    )}
                    {chosen.list.map(({ c, needsAllow }) => controlRow(chosen.comp, c, false, needsAllow))}
                  </>
                ) : withControls.length === 0 ? (
                  <li className="px-2 py-1.5 text-caption2 text-fg-muted">
                    No control on this Core fits.
                    {writable && " A read-only control, a meter, or a number the Core gives no range is never offered."}
                  </li>
                ) : listed.length === 0 ? (
                  <li className="px-2 py-1.5 text-caption2 text-fg-muted">Nothing matches.</li>
                ) : (
                  listed.map(({ comp, list }) => (
                    <li key={comp.name} className="flex items-center gap-1">
                      <button type="button" data-qsys-component={comp.name} className={row} onClick={() => setComponent(comp.name)}>
                        <span className="min-w-0 truncate">
                          <span className="font-mono">{comp.name}</span>{" "}
                          <span className="text-caption2 text-fg-muted" data-qsys-component-type>
                            {componentTypeText(comp.type)}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-caption2 text-fg-muted">{list.length}</span>
                      </button>
                      {onAllowComponent && comp.controls.some((c) => !exclude?.has(keyOf(comp.name, c.Name)) && allowableEntry(comp.type, comp.name, c)) && (
                        <Button
                          size="small"
                          variant="transparent"
                          className="shrink-0"
                          aria-label={`Allow all writable controls of ${comp.name}`}
                          onClick={() => {
                            setOpen(false);
                            onAllowComponent(comp.name);
                          }}
                        >
                          Allow all
                        </Button>
                      )}
                    </li>
                  ))
                )}
              </ul>
              {allowError && (
                <p role="alert" className="px-1 text-caption2 text-danger-11">
                  {allowError}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
