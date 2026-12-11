// The allowlist drawn as one collapsible group per component. The pure grouping and search are
// allowlist-groups.ts; what an edit or a removal does stays with AllowlistSection, which owns the list.
//
// NOT unit-tested, and checked in a browser instead (qsys-routes.test.tsx says the same of the
// page): the layout. jsdom loads no stylesheet and measures nothing, so the sideways scroll at
// a phone's width, the steppers hidden in a narrow table, the column header and Remove /
// Remove all staying put while it scrolls, the opaque backing under them, the Save bar
// sticking to the window and the chevron's turn are all invisible to a test. So is the
// deferred search: act() flushes the deferred render with the keystroke's own.

import { memo, useCallback, useDeferredValue, useEffect, useState } from "react";
import { ChevronRightIcon, SearchIcon, XIcon } from "lucide-react";

import type { AllowEntry } from "@main/types/qsys";
import { ALL_GROUPS, groupOf, inFilter, type ComponentGroup, type GroupFilter } from "@main/types/qsys-groups";
import { Button, NumberInput, Switch } from "../../components/ui";
import { cn } from "../../lib/cn";
import { readStored, writeStored } from "../../lib/safe-storage";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useResyncOn } from "../../lib/use-resync-on";
import { ALLOWLIST_GROUP_KEY, GROUPS_UNREAD_TEXT, GroupChips, useGroupFilter } from "../../editor/qsys-group-chips";
import { OPEN_KEY, matchRuns, needleOf, parseOpen, viewOf, type AllowGroup } from "./allowlist-groups";

/** The translucent surface laid over the page's own, so a sticky cell hides what scrolls under it. */
export const OPAQUE_SURFACE = "[background:linear-gradient(var(--su-surface),var(--su-surface)),var(--su-bg)]";
export const OPAQUE_RAISED = "[background:linear-gradient(var(--su-surface-raised),var(--su-surface-raised)),var(--su-bg)]";

// One grid for the header and every row, so the columns line up; narrower once the scroller is.
const ROW = cn(
  "grid min-h-10 min-w-[720px] grid-cols-[minmax(240px,1fr)_148px_148px_72px_100px] items-center border-t border-line pr-3 pl-10",
  "@max-[560px]/tbl:w-max @max-[560px]/tbl:min-w-0 @max-[560px]/tbl:grid-cols-[110px_84px_84px_56px_76px] @max-[560px]/tbl:pl-8",
  "*:min-w-0 *:py-1 *:pr-3 @max-[560px]/tbl:*:pr-2",
);
// A narrow column has no room for the steppers: the number itself is the field.
const NARROW_NUMBER = "w-36 @max-[560px]/tbl:w-19 @max-[560px]/tbl:[&_[data-number-steppers]]:hidden";
const STICKY_END = cn("sticky right-0 pl-2! pr-0! text-right", OPAQUE_SURFACE);

/** Where a name may wrap: after a dot, underscore or slash. */
function Breakable({ text }: { text: string }) {
  return text.split(/([._/])/).map((part, i) => (i % 2 === 1 ? <span key={i}>{part}<wbr /></span> : part));
}

/** A name with what the search matched marked. */
function Hl({ text, needle }: { text: string; needle: string }) {
  return matchRuns(text, needle).map((run, i) =>
    run.hit ? (
      <mark key={i} className="rounded-[2px] bg-accent-soft text-inherit ring-1 ring-accent-soft-line">
        <Breakable text={run.text} />
      </mark>
    ) : (
      <Breakable key={i} text={run.text} />
    ),
  );
}

// ── Open state and search ────────────────────────────────────────────────────

/** Which groups are open, the search over them, and the component group chosen; `needle` is the search as matched, deferred so typing stays quick. */
export interface AllowView {
  query: string;
  needle: string;
  setQuery: (query: string) => void;
  /** The operator's component groups, and the one the chips show (main/types/qsys-groups.ts). */
  codeGroups: readonly ComponentGroup[];
  filter: GroupFilter;
  setFilter: (f: GroupFilter) => void;
  isOpen: (component: string) => boolean;
  toggle: (component: string) => void;
  openAll: (components: readonly string[]) => void;
  closeAll: (components: readonly string[]) => void;
  reveal: (component: string) => void;
}

/**
 * Open groups are the operator's own choice and are kept in this browser (OPEN_KEY). A
 * search opens what it finds and, while it runs, its own opening and closing are kept apart
 * from that, so clearing it puts the groups back as they were. The page works without
 * storage: a choice that cannot be kept still holds for the visit.
 *
 * `read` is the saved list as last read, and `groups` the list as shown: each time the list
 * is read, a kept name that is no longer a group on it goes, so a component removed and
 * allowed again later does not open on its own.
 *
 * Open all and Close all touch only the groups shown, with or without a search, so under a
 * chip they leave the groups outside it as they were.
 */
export function useAllowView(read: object | null, groups: readonly AllowGroup[], codeGroups: readonly ComponentGroup[]): AllowView {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set(readStored(OPEN_KEY, (raw) => parseOpen(raw), [])));
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useGroupFilter(ALLOWLIST_GROUP_KEY, codeGroups);
  const needle = useDeferredValue(needleOf(query));
  /** Groups the operator closed during the current search. A new search starts with none. */
  const [shut, setShut] = useState<ReadonlySet<string>>(new Set());

  useResyncOn([needle], () => setShut(new Set()));
  useResyncOn([read], () => {
    if (!read) return;
    const listed = new Set(groups.map((g) => g.component));
    setOpened((was) => ([...was].every((name) => listed.has(name)) ? was : new Set([...was].filter((name) => listed.has(name)))));
  });
  useEffect(() => {
    writeStored(OPEN_KEY, JSON.stringify([...opened]));
  }, [opened]);

  const without = (set: ReadonlySet<string>, names: readonly string[]) => new Set([...set].filter((n) => !names.includes(n)));
  const flip = (set: ReadonlySet<string>, name: string) => {
    const next = new Set(set);
    if (!next.delete(name)) next.add(name);
    return next;
  };

  return {
    query,
    needle,
    setQuery,
    codeGroups,
    filter,
    setFilter,
    isOpen: (name) => (needle ? !shut.has(name) : opened.has(name)),
    toggle: (name) => (needle ? setShut(flip(shut, name)) : setOpened(flip(opened, name))),
    openAll: (names) => (needle ? setShut((was) => without(was, names)) : setOpened((was) => new Set([...was, ...names]))),
    closeAll: (names) => (needle ? setShut((was) => new Set([...was, ...names])) : setOpened((was) => without(was, names))),
    // Called after an await (allowComponent), so it adds to the open set as it is then, not as this render saw it.
    // A search or a chip that would hide the group goes.
    reveal: (name) => {
      setOpened((was) => new Set(was).add(name));
      setQuery("");
      if (!inFilter(name, filter, codeGroups)) setFilter(ALL_GROUPS);
    },
  };
}

// ── The table ────────────────────────────────────────────────────────────────

const Num = ({ n }: { n: number }) => <span className="font-mono">{n.toLocaleString("en-US")}</span>;

interface RowProps {
  entry: AllowEntry;
  /** addressKey of the entry. */
  rowKey: string;
  /** What the Core says the control is when it is not a number: a limit means nothing on it. */
  kind: string | undefined;
  needle: string;
  /** Saved entries cannot be removed over unsaved edits, and nothing can while a change is in flight. */
  removeOff: boolean;
  onEdit: (key: string, change: Partial<AllowEntry>) => void;
  onRemove: (key: string) => void;
}

/** One control: name, limits, Hold, Remove. Memoised on the entry itself, which an edit replaces only for the control it changed, so once the list is dirty one edit draws one row. */
const AllowRow = memo(function AllowRow({ entry: e, rowKey: key, kind, needle, removeOff, onEdit, onRemove }: RowProps) {
  const at = `${e.component} ${e.control}`;
  return (
    <div className={ROW} data-qsys-allow-row={key}>
      <div className="font-mono text-fg wrap-anywhere">
        <Hl text={e.control} needle={needle} />
      </div>
      {kind !== undefined ? (
        <div className="col-span-2 text-footnote text-fg-muted" data-qsys-allow-kind>
          {kind} control, no limits
        </div>
      ) : (
        <>
          <div>
            <NumberInput aria-label={`Min for ${at}`} value={e.min} onChange={(min) => onEdit(key, { min })} onUnset={() => onEdit(key, { min: null })} className={NARROW_NUMBER} />
          </div>
          <div>
            <NumberInput aria-label={`Max for ${at}`} value={e.max} onChange={(max) => onEdit(key, { max })} onUnset={() => onEdit(key, { max: null })} className={NARROW_NUMBER} />
          </div>
        </>
      )}
      <div>
        <Switch aria-label={`Hold to confirm ${at}`} checked={e.confirm === "hold"} onCheckedChange={(on) => onEdit(key, { confirm: on ? "hold" : "none" })} />
      </div>
      {/* Sticky: on a narrow window the table scrolls sideways and Remove must not scroll out of reach. */}
      <div className={STICKY_END}>
        <Button size="small" variant="transparent" disabled={removeOff} onClick={() => onRemove(key)} aria-label={`Remove ${at}`}>
          Remove
        </Button>
      </div>
    </div>
  );
});

export interface AllowlistTableProps {
  groups: readonly AllowGroup[];
  view: AllowView;
  /** The component groups could not be read: no chips, and the table says why. */
  groupsUnread: boolean;
  /** Control address key -> what the Core says it is, for the controls that are not numbers. */
  nonNumeric: ReadonlyMap<string, string>;
  /** Keys of the entries the unsaved edits changed. */
  edited: ReadonlySet<string>;
  /** Keys of the entries the server holds. */
  savedKeys: ReadonlySet<string>;
  busy: boolean;
  dirty: boolean;
  onEdit: (key: string, change: Partial<AllowEntry>) => void;
  onRemove: (key: string) => void;
  onRemoveAll: (group: AllowGroup) => void;
}

export function AllowlistTable({ groups, view, groupsUnread, nonNumeric, edited, savedKeys, busy, dirty, onEdit, onRemove, onRemoveAll }: AllowlistTableProps) {
  const { needle, query, filter, codeGroups } = view;
  // Rows are memoised on their props, so the handlers they get must not change with every edit.
  const latest = useLatestRef({ onEdit, onRemove });
  const edit = useCallback((key: string, change: Partial<AllowEntry>) => latest.current.onEdit(key, change), [latest]);
  const remove = useCallback((key: string) => latest.current.onRemove(key), [latest]);

  const total = groups.reduce((n, g) => n + g.items.length, 0);
  // The chosen group first, then the search inside it.
  const shown = groups.filter((g) => inFilter(g.component, filter, codeGroups)).flatMap((g) => {
    const v = viewOf(g, needle);
    return v ? [{ g, ...v }] : [];
  });
  const shownNames = shown.map((s) => s.g.component);

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-qsys-allowlist-toolbar>
        <label className="flex h-8 min-w-[220px] max-w-[340px] flex-1 items-center gap-1.5 rounded-md border border-line-strong bg-field pr-1 pl-2 focus-within:ring-2 focus-within:ring-focus">
          <SearchIcon className="size-3.5 shrink-0 text-fg-subtle" aria-hidden />
          <input
            type="text"
            value={query}
            onChange={(e) => view.setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) view.setQuery("");
            }}
            placeholder="Find a component or control"
            aria-label="Find a component or control"
            autoComplete="off"
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent text-footnote text-fg outline-none placeholder:text-fg-subtle"
          />
          {query && (
            <button type="button" aria-label="Clear search" onClick={() => view.setQuery("")} className="grid size-6 shrink-0 place-items-center rounded-md text-fg-muted hover:bg-fill focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none">
              <XIcon className="size-3.5" />
            </button>
          )}
        </label>
        <span className="text-footnote text-fg-muted" data-qsys-allowlist-summary>
          <Num n={total} /> {total === 1 ? "control" : "controls"} on <Num n={groups.length} /> {groups.length === 1 ? "component" : "components"}
        </span>
        <span className="flex">
          <Button size="small" variant="transparent" onClick={() => view.openAll(shownNames)}>
            Open all
          </Button>
          <Button size="small" variant="transparent" onClick={() => view.closeAll(shownNames)}>
            Close all
          </Button>
        </span>
      </div>
      {groupsUnread ? (
        <p className="text-caption1 text-fg-muted" data-qsys-groups-unread>
          {GROUPS_UNREAD_TEXT}
        </p>
      ) : (
        <GroupChips names={groups.map((g) => g.component)} groups={codeGroups} value={filter} onChange={view.setFilter} />
      )}
      <div className="@container/tbl overflow-x-auto rounded-xl border border-line bg-surface" data-qsys-allowlist-scroller>
        <div className="w-max min-w-full text-footnote" data-qsys-allowlist>
          <div className={cn(ROW, "min-h-8 border-t-0 text-caption1 font-medium text-fg-muted")} data-qsys-allowlist-head>
            <div>Control</div>
            <div>Min</div>
            <div>Max</div>
            <div>Hold</div>
            <div className={STICKY_END} />
          </div>
          {shown.length === 0 && (
            <p className="px-3 py-4 text-footnote text-fg-muted" data-qsys-allowlist-none>
              {needle ? <>Nothing on the list matches “{query.trim()}”.</> : "No allowed control is in this group."}
            </p>
          )}
          {shown.map(({ g, items, partial }) => {
            const open = view.isOpen(g.component);
            const holds = g.items.filter((i) => i.entry.confirm === "hold").length;
            const hasEdits = g.items.some((i) => edited.has(i.key));
            // Under All, a grouped component says which group it is in.
            const inGroup = filter.kind === "all" ? groupOf(g.component, codeGroups)?.name : undefined;
            return (
              <div key={g.component} data-qsys-allow-group={g.component}>
                {/* Sticky and as wide as the scroller, so the group's name and Remove all stay in view while the rows beyond scroll. */}
                <div className="sticky left-0 flex w-[100cqw] items-stretch border-t border-line pr-2">
                  {/* The {" "} between its spans keep the button's accessible name in separate words. */}
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => view.toggle(g.component)}
                    className="group flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 py-2 pr-2 pl-3 text-left text-footnote text-fg hover:bg-fill focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none focus-visible:ring-inset"
                  >
                    <ChevronRightIcon className="size-4 shrink-0 text-fg-muted transition-transform duration-(--motion-quick) group-aria-expanded:rotate-90" aria-hidden />
                    <span className="flex min-w-0 flex-[1_1_200px] flex-wrap items-baseline gap-x-3 gap-y-0 @max-[560px]/tbl:flex-col @max-[560px]/tbl:items-start">
                      <span className="font-mono wrap-anywhere" data-qsys-group-name>
                        <Hl text={g.component} needle={needle} />
                      </span>{" "}
                      {g.type !== null && (
                        <span className="text-fg-muted" data-qsys-group-type>
                          <Hl text={g.type} needle={needle} />
                        </span>
                      )}{" "}
                      {inGroup !== undefined && (
                        <span className="text-caption1 text-accent-soft-fg" data-qsys-in-group>
                          {inGroup}
                        </span>
                      )}
                    </span>{" "}
                    <span className="ml-auto flex flex-wrap items-center justify-end gap-2 text-fg-muted @max-[560px]/tbl:ml-0 @max-[560px]/tbl:flex-[1_0_100%] @max-[560px]/tbl:justify-start @max-[560px]/tbl:pl-7">
                      {hasEdits && (
                        <span className="inline-flex items-center gap-[5px] text-caption1 text-accent-soft-fg" data-qsys-group-edited>
                          <i className="size-1.5 rounded-full bg-accent" />
                          edited
                        </span>
                      )}{" "}
                      <span data-qsys-group-count>
                        {partial ? (
                          <>
                            <Num n={items.length} /> of <Num n={g.items.length} /> controls
                          </>
                        ) : (
                          <>
                            <Num n={g.items.length} /> {g.items.length === 1 ? "control" : "controls"}
                          </>
                        )}
                      </span>{" "}
                      {holds > 0 && (
                        <span className="inline-block rounded-full bg-fill px-2 text-caption1 leading-[18px] text-fg-muted" data-qsys-group-holds>
                          <Num n={holds} /> hold
                        </span>
                      )}
                    </span>
                  </button>{" "}
                  <Button size="small" variant="transparent" className="ml-1 self-center" disabled={busy || dirty} onClick={() => onRemoveAll(g)} aria-label={`Remove all controls on ${g.component}`}>
                    Remove all
                  </Button>
                </div>
                {open &&
                  items.map((item) => (
                    <AllowRow
                      key={item.key}
                      entry={item.entry}
                      rowKey={item.key}
                      kind={nonNumeric.get(item.key)}
                      needle={needle}
                      removeOff={busy || (dirty && savedKeys.has(item.key))}
                      onEdit={edit}
                      onRemove={remove}
                    />
                  ))}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
