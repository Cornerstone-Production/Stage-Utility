// The Component groups card on /qsys/manage: each group's name, its prefix and the
// components on the Core it takes, with Remove, and a form that adds one, previewing
// live what its prefix would take. The rule is main/types/qsys-groups.ts. Each add
// and remove saves the whole list at once, over the revision the page read.
//
// NOT unit-tested, and checked in a browser instead: the layout. jsdom loads no
// stylesheet, so the four columns folding to two at a phone's width (a container
// query) are invisible to a test.

import { useEffect, useState } from "react";

import { DUPLICATE_TEXT, QSYS_GROUPS_CHANNEL, duplicateOf, groupOf, previewGroup, type ComponentGroup, type GroupsState } from "@main/types/qsys-groups";
import { errorMessage } from "@main/services/errors";
import { Button } from "../../components/ui";
import { applyReplyUnlessPushed, invoke, onNotification } from "../../lib/api";
import { logReadFailure, logToServer } from "../../lib/client-log";
import { useRead, type ReadState } from "../../lib/use-read";


/** The component groups as read, followed on `qsys:groups`, and a way to put a save's answer in their place. */
export function useComponentGroups(): [ReadState<GroupsState>, (g: GroupsState) => void] {
  const [read, put] = useRead<GroupsState>("qsys:groups", "qsys", "the component groups for /qsys/manage");
  useEffect(() => onNotification(QSYS_GROUPS_CHANNEL, (p) => put(p as GroupsState)), [put]);
  return [read, put];
}

const Pill = ({ children, mono = true }: { children: React.ReactNode; mono?: boolean }) => (
  <span className={`inline-block rounded-full bg-fill px-2 text-caption1 leading-[18px] text-fg-muted ${mono ? "font-mono" : ""}`}>{children}</span>
);

// One grid for the rows and the form, so the columns line up; two columns once the card is narrow.
const GRID =
  "grid grid-cols-[minmax(140px,1fr)_minmax(160px,1fr)_minmax(0,2fr)_auto] items-center gap-x-4 border-t border-line px-3 py-2.5 @max-[640px]/groups:grid-cols-[1fr_auto]";
const WIDE = "@max-[640px]/groups:col-span-full";
const FIELD = "flex h-8 min-w-0 items-center gap-1.5 rounded-md border border-line-strong bg-field px-2 focus-within:ring-2 focus-within:ring-focus";

/** The Code Names on the Core, or why they are not known: not connected, being read, or the read failed. */
export type CoreNames = readonly string[] | "offline" | "loading" | "failed";

/** What a group's members and the preview say while the Core's Code Names are not known. */
const UNKNOWN_TEXT = {
  offline: "Connect a Core to see which components it takes",
  loading: "Reading the Core…",
  failed: "The Core's components could not be read; see /log",
} as const;

/** `names`: the Code Names on the Core, to show what each group takes. */
export function ComponentGroupsCard({ read, took, names: core }: { read: ReadState<GroupsState>; took: (g: GroupsState) => void; names: CoreNames }) {
  const [draft, setDraft] = useState<ComponentGroup>({ name: "", prefix: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (read.state === "loading") return <p className="text-footnote text-fg-muted">Reading the groups…</p>;
  if (read.state === "failed") return <p className="text-footnote text-warn-11">The component groups could not be read, so they are not shown. See /log.</p>;
  const { groups, rev } = read.value;
  const d = { name: draft.name.trim(), prefix: draft.prefix.trim() };
  // An empty field matches no group: every stored name and prefix has text.
  const dup = duplicateOf(groups, d);
  const problem = dup ? DUPLICATE_TEXT[dup] : null;
  const names = typeof core === "string" ? null : core;
  const preview = d.prefix && names ? previewGroup(names, groups, d) : null;

  async function save(next: ComponentGroup[], what: string, after?: () => void) {
    setBusy(true);
    setError(null);
    try {
      await applyReplyUnlessPushed(QSYS_GROUPS_CHANNEL, () => invoke<GroupsState>("qsys:setGroups", { groups: next, rev }), took);
      after?.();
    } catch (err) {
      logToServer("qsys", `${what} was refused: ${errorMessage(err)}`);
      if ((err as { code?: string }).code === "rev-changed") {
        // Changed somewhere else: show it as it is now, so the next try names the revision that stands.
        try {
          took(await invoke<GroupsState>("qsys:groups"));
        } catch (readErr) {
          logReadFailure("qsys", "the component groups for /qsys/manage", readErr);
        }
        setError("The groups were changed somewhere else, so nothing was saved. They are shown as they are now; try again.");
      } else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const members = (g: ComponentGroup) => (names ? names.filter((n) => groupOf(n, groups) === g) : null);

  return (
    <div className="@container/groups overflow-hidden rounded-xl border border-line bg-surface" data-qsys-groups>
      {groups.length === 0 ? (
        <p className="px-3 py-4 text-footnote text-fg-muted">No groups yet. Without one, the allowlist and the control browser list every component, as now.</p>
      ) : (
        groups.map((g) => {
          const m = members(g);
          return (
            <div key={g.name} className={`${GRID} gap-y-1 text-footnote first:border-t-0`} data-qsys-group={g.name}>
              <div className="font-medium text-fg wrap-anywhere">{g.name}</div>
              <div className={`text-caption1 text-fg-muted ${WIDE}`}>
                Code Names starting <span className="font-mono text-fg">{g.prefix}</span>
              </div>
              <div className={`flex flex-wrap gap-1 ${WIDE}`} data-qsys-group-members>
                {m === null ? (
                  <Pill mono={false}>{UNKNOWN_TEXT[core as keyof typeof UNKNOWN_TEXT]}</Pill>
                ) : m.length === 0 ? (
                  <Pill mono={false}>No component on this Core matches yet</Pill>
                ) : (
                  m.map((n) => <Pill key={n}>{n}</Pill>)
                )}
              </div>
              <div>
                <Button size="small" variant="transparent" disabled={busy} aria-label={`Remove group ${g.name}`} onClick={() => void save(groups.filter((x) => x !== g), `removing the component group ${g.name}`)}>
                  Remove
                </Button>
              </div>
            </div>
          );
        })
      )}
      <form
        className={`${GRID} gap-y-2 bg-fill`}
        data-qsys-group-add
        onSubmit={(e) => {
          e.preventDefault();
          if (!d.name || !d.prefix || problem || busy) return;
          void save([...groups, d], `adding the component group ${d.name}`, () => setDraft({ name: "", prefix: "" }));
        }}
      >
        <label className={FIELD}>
          <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Group name" aria-label="Group name" autoComplete="off" className="h-full min-w-0 flex-1 bg-transparent text-footnote text-fg outline-none placeholder:text-fg-subtle" />
        </label>
        <label className={`${FIELD} ${WIDE}`}>
          <span className="text-caption1 whitespace-nowrap text-fg-subtle">Code Names starting</span>
          <input value={draft.prefix} onChange={(e) => setDraft({ ...draft, prefix: e.target.value })} placeholder="MA_Dist_" aria-label="Code Name prefix" autoComplete="off" spellCheck={false} className="h-full min-w-0 flex-1 bg-transparent font-mono text-footnote text-fg outline-none placeholder:text-fg-subtle" />
        </label>
        <div className={`flex flex-wrap gap-1 text-caption1 ${WIDE}`} data-qsys-group-preview>
          {!d.prefix ? (
            <span className="text-fg-muted">Type the start of the Code Names to see which components it takes.</span>
          ) : !preview ? (
            <span className="text-fg-muted">{core === "loading" ? UNKNOWN_TEXT.loading : `${UNKNOWN_TEXT[core as "offline" | "failed"]}.`}</span>
          ) : preview.takes.length === 0 ? (
            <span className="text-fg-muted">No component on this Core starts with that.</span>
          ) : (
            preview.takes.map((n) => <Pill key={n}>{n}</Pill>)
          )}
          {" "}
          {preview && preview.stay > 0 && (
            <span className="w-full text-fg-muted">
              {preview.stay} more match but stay in a group with a longer prefix.
            </span>
          )}
        </div>
        <div>
          <Button type="submit" size="small" variant="accent" disabled={busy || !d.name || !d.prefix || problem !== null}>
            Add group
          </Button>
        </div>
        {(problem ?? error) && (
          <p role="alert" className="col-span-full text-caption1 text-danger-11">
            {problem ?? error}
          </p>
        )}
      </form>
    </div>
  );
}
