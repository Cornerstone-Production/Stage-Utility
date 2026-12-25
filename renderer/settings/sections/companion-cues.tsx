// The Companion half of the automation page: picking a button, importing the
// ON/OFF pairs as cues, and the tokens that may call one.
//
// Kept out of automation-section.tsx, which is already the longest section in
// settings and is about rules in general. Everything here is about one action
// and one trigger.
//
// Mostly NOT unit-tested, deliberately, and this is the honest reason: these are
// dialogs whose failure modes are visual — a picker whose list does not scroll, a
// dialog that opens behind the overlay. jsdom loads no stylesheet and reports
// every offsetHeight as 0, so a test for those would assert that a <button>
// exists, which is exactly the assurance this repo has been burned by. They were
// driven in a browser instead; the server side they call is covered in
// main/services/routes/cue-routes.test.ts.
//
// FOUR things here ARE unit-tested, because what each decides is not visual but
// a string, a patch or an attribute — and each is a silent failure otherwise:
//
//   companion-import.test.tsx        which boxes are ticked before anybody
//                                    touches one, and whether the second
//                                    section's picks reach the request at all
//   companion-press-fields.test.tsx  that picking a button and typing a
//                                    coordinate both write the stored identity
//   companion-button-status.test.tsx that the reconcile pill is absent for a
//                                    rule never reconciled, and names the status
//   cue-access-download.test.tsx     that the Download YAML anchor carries an
//                                    href and a `download` attribute at all

import { errorMessage } from "@main/services/errors";
import { defaultStateVariable } from "@main/services/cue-pairs";
import { togglePairSlug } from "@main/services/companion-export";
import type { InferredStateSource } from "@main/services/companion-state-source";
import {
  type ButtonFingerprint,
  fingerprintParams,
  missingSentence,
  readFingerprint,
  shortLocation,
} from "@main/services/companion-fingerprint";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyIcon, DownloadIcon, KeyIcon, RefreshCwIcon, SearchIcon, Trash2Icon } from "lucide-react";

import { listLoadState, useLogLoadFailure } from "../../components/integration-row-list";
import { invoke } from "../../lib/api";
import { serverClock } from "../../lib/server-clock";
import {
  Button,
  Checkbox,
  confirm,
  DialogContent,
  DialogRoot,
  Input,
  NumberInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Status,
  toast,
} from "../../components/ui";
import { SETTINGS_CARD } from "../../lib/card-classes";
import { copyWithToast } from "../../lib/clipboard";
import { logToServer } from "../../lib/client-log";
import { logFailure } from "../../lib/report-failure";
import { companionButtonsQuery, type ButtonsReply } from "../../lib/companion-buttons";
import { CompanionPageBody, CompanionPageSelect, listedPages, type CompanionPick } from "../../components/companion-pages";
import { Segmented } from "../../editor/inspector-rows";
import { plural } from "@main/services/plural";
import { formatAge } from "../../lib/age-label";
import { formatDateTime } from "../../lib/clock-format";

// ── Shapes the server sends ───────────────────────────────────────────────────

export interface CompanionButton {
  page: number;
  /** The page's opaque id, which survives a renumber. See companion-export.ts. */
  pageId: string;
  pageName: string;
  row: number;
  col: number;
  label: string;
  drives: string[];
  /** The button's sorted action ids — its identity when somebody moves it. */
  actionIds: string[];
  /**
   * Where this button's own device already reports its state, or null.
   *
   * Inferred from what it drives (companion-state-source.ts). Optional on the
   * wire so an older server's answer still renders.
   */
  stateSource?: InferredStateSource | null;
}

/** A copy of `s` with `k` added or removed. */
const withKey = (s: ReadonlySet<string>, k: string, on: boolean): Set<string> => {
  const next = new Set(s);
  if (on) next.add(k);
  else next.delete(k);
  return next;
};

/**
 * The press action's params for a picked button, with the identity the reconcile
 * compares. The fingerprint is written HERE, not left for the next reconcile:
 * re-picking is what an operator does about a `button missing` cue, and it has to
 * clear that status in the same save. See companion-fingerprint.ts. Stamped with
 * the SERVER's clock, as every other time on these pages is.
 */
export function fingerprintFor(b: CompanionButton): Record<string, string | number> {
  return fingerprintParams(
    {
      page: b.page,
      row: b.row,
      col: b.col,
      pageId: b.pageId,
      label: b.label || `p${b.page} r${b.row} c${b.col}`,
      actionIds: b.actionIds,
    },
    "in-place",
    new Date(serverClock.now()).toISOString(),
  );
}

/**
 * What `POST /api/companion/buttons/refresh` answers.
 *
 * `ok: false` with a `reason` means Companion could not be read at all;
 * `ok: false` with `reconcile.failed` means it was read and the statuses could
 * not be written. Two different sentences for the operator.
 */
interface RefreshReply extends ButtonsReply {
  reconcile?: { applied: number; failed: { ruleId: string; label: string; detail: string }[] };
}

interface Pair {
  base: string;
  slug: string;
  page: number;
  pageName: string;
  on: CompanionButton;
  off: CompanionButton;
  suggested: boolean;
  /** Where this pair's device already reports its state, off its `_on` button. */
  stateSource?: InferredStateSource | null;
  /**
   * The verified table has no row for what this pair drives, so its state
   * source will be LEARNED after it is pressed on and off once.
   *
   * Optional on the wire so an older server's answer still renders.
   */
  learnable?: boolean;
  exists: boolean;
}

/** A labelled button that is not half of a pair, as the import offers it. */
interface Single extends CompanionButton {
  slug: string;
  exists: boolean;
}

interface PairsReply {
  ok: boolean;
  reason?: string;
  pairs: Pair[];
  buttons: Single[];
  /** Companion's custom variable names — what a pair's state can be bound to. */
  customVariables?: string[];
}

interface TokenSummary {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const rowCls = "flex items-center gap-3 py-1";
const labelCls = "w-36 shrink-0 text-caption1 text-fg-muted";

// ── The button's status ───────────────────────────────────────────────────────

/**
 * "just now" / "14 minutes ago" / "3 hours ago" / "2 days ago". PURE.
 *
 * Deliberately coarse: this reads under an amber pill saying a button moved, and
 * the useful fact is "since Thursday", never the second it happened.
 */
export function relativeSince(iso: string | null, nowMs: number): string {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  return formatAge((nowMs - at) / 1000, { now: { under: 90, text: "just now" }, long: true, days: true, ago: true });
}

/** The pill's words, PURE — one place, so the row and the editor cannot disagree. */
export function buttonStatusText(
  f: ButtonFingerprint,
  nowMs: number,
): { variant: "neutral" | "warning" | "error"; pill: string; detail: string } | null {
  // Never reconciled (a rule from before this existed, or one written by hand)
  // and a rule with no button chosen both show nothing. A grey "unknown" pill on
  // every old rule would be noise, and the first reconcile adopts them.
  if (f.status === null || f.page < 1) return null;
  if (f.status === "in-place") {
    return { variant: "neutral", pill: "in place", detail: "" };
  }
  if (f.status === "moved") {
    const from = f.movedFrom ? `${shortLocation(f.movedFrom)} \u2192 ${shortLocation(f)}` : shortLocation(f);
    const when = relativeSince(f.lastSeenAt, nowMs);
    return { variant: "warning", pill: "moved", detail: when ? `${from} \u00b7 updated ${when}` : from };
  }
  return {
    variant: "error",
    pill: "button missing",
    detail: `${missingSentence(f)}. Open this rule and pick the button again.`,
  };
}

/**
 * What the last reconcile found about this rule's button.
 *
 * Rendered on the rules list row, where an operator is looking at the cue rather
 * than at Companion. A `missing` cue refuses to press rather than guessing, so
 * this pill is the only warning there is.
 */
export function CueButtonStatus({ params }: { params: Record<string, string | number> }) {
  // A lazy state initializer, not a bare read in the body: reading the clock
  // during render is impure and the lint rule refuses it. The wording is coarse
  // enough ("3 hours ago") that a value fixed at mount is right for as long as
  // the page is open — one per row, so a ticking hook here would re-render the
  // whole list once a second for a reading that changes hourly.
  //
  // The SERVER's clock: `lastSeenAt` is stamped by companion-reconcile, so a
  // console an hour out would say "4 hours ago" about something seen three hours
  // ago.
  //
  // Read ONCE MORE when the clock is first set, which is the one moment reading
  // it at mount cannot survive: on a cold page load the clock has not been set
  // yet, `serverClock.now()` is the host's clock by design, and a value fixed
  // there would keep the drift for the life of the page — the exact bug, on the
  // exact path a settings page takes. `subscribe` fires on the first reading and
  // on a step, and on nothing else, so a settled clock costs this row nothing.
  const [nowMs, setNowMs] = useState(() => serverClock.now());
  useEffect(() => serverClock.subscribe(() => setNowMs(serverClock.now())), []);
  const said = buttonStatusText(readFingerprint(params), nowMs);
  if (!said) return null;
  return (
    <span
      className="flex min-w-0 items-center gap-1.5"
      data-cue-button-status={said.pill}
      title={said.detail || undefined}
    >
      <Status variant={said.variant}>{said.pill}</Status>
      {said.detail && (
        <span className="min-w-0 truncate text-caption2 text-fg-subtle">{said.detail}</span>
      )}
    </span>
  );
}

// ── The button picker ─────────────────────────────────────────────────────────

/**
 * The params to merge when somebody TYPES a coordinate, PURE.
 *
 * The coordinate they typed, and "" for every field that described the button
 * the cue used to point at. All five have to go, and each one is a way the
 * escape hatch was not one:
 *
 *  - `status`, because `"missing"` makes the action refuse the press outright,
 *    so a cue rescued by hand went on failing (automation-actions.ts).
 *  - `pageId` and `actionIds`, because the next reconcile matches on them and
 *    would answer `missing` again — or, worse, follow the OLD button to
 *    wherever it now is and overwrite what was just typed.
 *  - `movedFrom`, because "moved from r2c6" under a hand-typed coordinate is a
 *    move nobody made.
 *  - `label`, because the old label is no longer known to be the right one, and
 *    a wrong name on the row is what the operator would act on next.
 *
 * Written as "" rather than left out: these are MERGED over the stored params,
 * so an omitted key keeps yesterday's value. Same reason fingerprintParams
 * writes an empty `movedFrom`.
 */
export function typedCoordinate(
  coordinate: { page: number } | { row: number } | { col: number },
): Record<string, string | number> {
  return { ...coordinate, pageId: "", actionIds: "", status: "", movedFrom: "", label: "" };
}

/**
 * The `companion.press` action's params, as a picker rather than three numbers.
 *
 * The three numbers stay: they are what is stored, they are what shows when
 * Companion is unreachable, and they are how an operator rescues a cue whose
 * button is not in the export. Picking fills them in — it does not replace them.
 *
 * TYPING A COORDINATE CLEARS THE IDENTITY. The stored `pageId`, `actionIds`,
 * `label` and `status` all describe a button the operator has just said is
 * somewhere else, and a `status: "missing"` left beside a hand-typed coordinate
 * makes the action go on REFUSING to press (automation-actions.ts) with nothing
 * on screen saying why — so the numbers looked like an escape hatch and were
 * not one. Cleared, the next reconcile adopts whatever is at the coordinates
 * through its legacy branch, exactly as it adopts a rule written by hand.
 */
export function CompanionPressFields({
  params,
  onChange,
}: {
  params: Record<string, string | number>;
  onChange: (patch: Record<string, string | number>) => void;
}) {
  const [open, setOpen] = useState(false);
  const chosen = String(params.label ?? "").trim();
  const page = Number(params.page ?? 0);
  const row = Number(params.row ?? 0);
  const col = Number(params.col ?? 0);
  const placed = Number.isFinite(page) && page > 0;

  return (
    <div className="flex flex-col gap-1 py-1">
      <div className={rowCls}>
        <span className={labelCls}>Button</span>
        <span className="min-w-0 flex-1">
          <Button variant="filled" size="small" onClick={() => setOpen(true)}>
            <SearchIcon className="size-3.5" />
            {chosen || (placed ? `p${page} r${row} c${col}` : "Choose Companion button…")}
          </Button>
        </span>
      </div>
      {placed && (
        <p className="pl-[9.75rem] text-caption2 text-fg-subtle">
          page {page}, row {row}, column {col}
        </p>
      )}

      <div className={rowCls}>
        <span className={labelCls}>Page</span>
        <span className="min-w-0 flex-1">
          <NumberInput
            aria-label="Page"
            value={page}
            min={1}
            max={999}
            onChange={(n) => onChange(typedCoordinate({ page: n }))}
            className="h-7 text-footnote"
          />
        </span>
      </div>
      <div className={rowCls}>
        <span className={labelCls}>Row</span>
        <span className="min-w-0 flex-1">
          <NumberInput
            aria-label="Row"
            value={row}
            min={0}
            max={99}
            onChange={(n) => onChange(typedCoordinate({ row: n }))}
            className="h-7 text-footnote"
          />
        </span>
      </div>
      <div className={rowCls}>
        <span className={labelCls}>Column</span>
        <span className="min-w-0 flex-1">
          <NumberInput
            aria-label="Column"
            value={col}
            min={0}
            max={99}
            onChange={(n) => onChange(typedCoordinate({ col: n }))}
            className="h-7 text-footnote"
          />
        </span>
      </div>

      <ButtonPickerDialog
        open={open}
        onOpenChange={setOpen}
        onPick={(b) => {
          onChange(fingerprintFor(b));
          setOpen(false);
        }}
      />
    </div>
  );
}

/** Why there is no list to draw, or null. A list already read stays up when a later read
 *  fails: these dialogs read again each time they open, over what the operator ticked. */
function notReadBecause(data: { ok: boolean; reason?: string } | undefined, error: unknown): string | null {
  if (data) return data.ok ? null : (data.reason ?? "it did not answer");
  return error ? errorMessage(error) : null;
}

function ButtonPickerDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onPick: (b: CompanionButton) => void;
}) {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const { data, error, isFetching } = useQuery({ ...companionButtonsQuery, enabled: open });
  const unreadReason = notReadBecause(data, error);

  const groups = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const out = new Map<string, CompanionButton[]>();
    for (const b of data?.buttons ?? []) {
      if (needle && !`${b.pageName} ${b.label}`.toLowerCase().includes(needle)) continue;
      const key = `${b.page} · ${b.pageName}`;
      out.set(key, [...(out.get(key) ?? []), b]);
    }
    return [...out.entries()];
  }, [data, search]);

  async function refresh() {
    try {
      // The refresh answers `ok: false` when it read Companion but could not
      // SAVE what it found — a read-only rules file, most likely. Surfaced
      // rather than dropped: the statuses on screen would still be the last
      // good pass's, so nothing here would look wrong.
      const r = await invoke<RefreshReply>("companion:refreshButtons");
      await qc.invalidateQueries({ queryKey: ["companion:buttons"] });
      const failed = r.reconcile?.failed ?? [];
      if (failed.length > 0) {
        toast.error(
          `Read Companion, but could not save ${failed.length} command status(es): ` +
            `${failed.map((f) => f.label).join(", ")}`,
        );
        logToServer("companion", `read Companion, but could not save ${failed.length} command status(es)`);
      }
    } catch (e) {
      toast.error(errorMessage(e));
      logFailure("companion", "refresh the Companion buttons", e);
    }
  }

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <div className="mb-2 flex items-center gap-2">
          <h2 className="flex-1 text-subheadline font-semibold text-fg">Companion buttons</h2>
          <Button variant="transparent" size="small" onClick={() => void refresh()} disabled={isFetching}>
            <RefreshCwIcon className="size-3.5" /> Refresh
          </Button>
        </div>

        {unreadReason !== null ? (
          // A picker that showed an empty list here would look identical to a
          // Companion with no buttons on it. A read that threw is the same as one that
          // answered not-ok; Refresh above asks again.
          <p className="text-caption1 text-fg-muted">
            Could not read Companion&rsquo;s configuration: {unreadReason}. Set the host under
            Integrations &rarr; Bitfocus Companion, or type the page, row and column below.
          </p>
        ) : (
          <>
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search buttons and pages…"
              className="h-8 text-footnote"
            />
            <div className="mt-2 max-h-[50vh] overflow-y-auto">
              {groups.length === 0 && (
                <p className="py-4 text-caption1 text-fg-muted">
                  {isFetching ? "Reading Companion…" : "Nothing matches."}
                </p>
              )}
              {groups.map(([page, buttons]) => (
                <div key={page} className="py-1">
                  <div className="sticky top-0 bg-bg py-1 text-caption2 font-semibold uppercase tracking-wider text-fg-muted">
                    {page}
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {buttons.map((b) => (
                      <button
                        key={`${b.page}-${b.row}-${b.col}`}
                        type="button"
                        onClick={() => onPick(b)}
                        className="flex min-w-0 items-baseline gap-2 rounded-md border border-line px-2 py-1 text-left hover:border-line-strong hover:bg-surface"
                      >
                        <span className="min-w-0 flex-1 truncate text-caption1 text-fg">
                          {b.label || <span className="text-fg-subtle">(no label)</span>}
                        </span>
                        <span className="shrink-0 font-mono text-caption2 text-fg-subtle">
                          r{b.row} c{b.col}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </DialogContent>
    </DialogRoot>
  );
}

// ── Importing pairs and single buttons ────────────────────────────────────────

/**
 * The footer's label. PURE, and tested — the grammar is the part that reads
 * wrong on a real install.
 *
 * A zero side is omitted rather than written out: "Import 0 pairs and 1 button"
 * is a sentence nobody would type, and the dialog's footer is the last thing
 * read before something presses real buttons.
 */
export function importFooterLabel(pairs: number, buttons: number): string {
  const parts: string[] = [];
  if (pairs > 0) parts.push(plural(pairs, "pair"));
  if (buttons > 0) parts.push(plural(buttons, "button"));
  return parts.length === 0 ? "Import" : `Import ${parts.join(" and ")}`;
}

/**
 * Does this single button match what was typed? PURE.
 *
 * The cue NAME is searched as well as the label and the page, because the name is
 * what an operator will say out loud and is often the only part they remember —
 * `take_screens` for a button labelled "Take Screens".
 */
export function matchesButtonSearch(b: Single, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return `${b.pageName} ${b.label} ${b.slug}`.toLowerCase().includes(needle);
}

/**
 * Does this pair match what was typed? PURE.
 *
 * Every word the ROW shows: the base, the page, and both cue names it would
 * create. A search that read only the base would miss `projectors_off`, which
 * is what somebody looking for the pair is most likely to have in front of them
 * — it is the name in their Home Assistant config.
 */
export function matchesPairSearch(p: Pair, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return `${p.pageName} ${p.base} ${p.slug} ${p.slug}_on ${p.slug}_off`
    .toLowerCase()
    .includes(needle);
}

/** `switch` / `script` — which Home Assistant object this offer becomes. */
function KindTag({ kind }: { kind: "switch" | "script" }) {
  return (
    <span
      className="shrink-0 rounded bg-field px-1 font-mono text-caption2 text-fg-subtle"
      data-cue-kind={kind}
    >
      {kind}
    </span>
  );
}

/**
 * A section's heading, with an optional Select all / Clear pair.
 *
 * Both act on the rows CURRENTLY VISIBLE in this section only — the caller
 * decides what that means (every pair, or the single buttons a search has
 * filtered to) and passes it in as `selectAllLabel`, which is also the
 * accessible name: the singles section has a search field, and "Select all"
 * alone would not say whether that means every button on Companion or just
 * the seven the search has narrowed to.
 */
function SectionHeading({
  title,
  count,
  onSelectAll,
  onClear,
  selectAllLabel,
  clearLabel,
}: {
  title: string;
  count: number;
  onSelectAll?: () => void;
  onClear?: () => void;
  selectAllLabel?: string;
  clearLabel?: string;
}) {
  return (
    // `top-9`, not `top-0`: the dialog's search field is pinned above this and
    // is `h-9`. See the field.
    <div className="sticky top-9 z-10 flex items-baseline gap-2 bg-bg py-1">
      <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">{title}</span>
      <span className="text-caption2 text-fg-subtle">{count}</span>
      {onSelectAll && onClear && (
        <span className="ml-auto flex items-center gap-1">
          <Button variant="transparent" size="small" aria-label={selectAllLabel} onClick={onSelectAll}>
            Select all
          </Button>
          <Button variant="transparent" size="small" aria-label={clearLabel} onClick={onClear}>
            Clear
          </Button>
        </span>
      )}
    </div>
  );
}

/**
 * Import's page view: a page dropdown over the page as Companion draws it, where a click
 * ticks a key, then everything ticked so far (across pages) with its own State or toggle
 * choice. `picked` are the rows the All buttons list draws, so a choice made here is the
 * same control and the same state as there.
 */
function PickByPage({
  pick,
  picked,
  chosenPage,
  onPage,
}: {
  pick: CompanionPick;
  picked: ReactNode[];
  /** The page showing, kept by the dialog so it is the same page when the view is switched back to. */
  chosenPage: number | null;
  onPage: (page: number) => void;
}) {
  const buttonsQ = useQuery(companionButtonsQuery);
  const pages = useMemo(() => listedPages(buttonsQ.data?.pages), [buttonsQ.data]);
  const page = chosenPage ?? pages[0]?.page ?? null;
  const reason = notReadBecause(buttonsQ.data, buttonsQ.error);
  return (
    <div className="flex flex-col gap-2" data-import-by-page="">
      {reason !== null ? (
        <p className="py-2 text-caption1 text-fg-muted">Could not read Companion&rsquo;s pages: {reason}. All buttons still lists what it found.</p>
      ) : (
        <>
          <CompanionPageSelect pages={pages} page={page} onPage={onPage} />
          <CompanionPageBody reading={buttonsQ.isPending} page={page} pick={pick} />
        </>
      )}
      <div className="flex items-baseline gap-2 pt-1">
        <span className="text-caption2 font-semibold uppercase tracking-wider text-fg-muted">Picked</span>
        <span className="font-mono text-caption2 tabular-nums text-fg-subtle" data-picked-count="">
          {picked.length}
        </span>
      </div>
      {picked.length === 0 ? <p className="py-1 text-caption1 text-fg-muted">Nothing picked yet. Click a key above.</p> : picked}
    </div>
  );
}

/** A state variable the State or toggle select offers: Companion's own, or the button's inferred one. */
interface StateOption {
  value: string;
  text: string;
}

/** One pair in the import dialog. Both views draw it; the dialog owns what is ticked and chosen. */
function PairRow({
  pair: p,
  checked,
  onCheckedChange,
  hasCustomVariables,
  stateVariable,
  options,
  onStateVariable,
}: {
  pair: Pair;
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  hasCustomVariables: boolean;
  stateVariable: string;
  options: readonly StateOption[];
  onStateVariable: (v: string) => void;
}) {
  return (
    // A DIV with the label around the checkbox and the words only.
    // With the whole row as one <label>, every click on the State
    // select also toggled the checkbox — choosing a variable
    // unticked the pair it was for.
    <div className="flex items-center gap-2 border-b border-line py-1.5">
      <label className="flex min-w-0 flex-1 items-center gap-2">
        <Checkbox
          checked={checked}
          disabled={p.exists}
          aria-label={`${p.base} · ${p.pageName}`}
          onCheckedChange={(v) => onCheckedChange(!!v)}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-footnote text-fg">{p.base}</span>
          <span className="block truncate text-caption2 text-fg-subtle">
            {p.pageName} · {p.slug}_on / {p.slug}_off
            {p.exists ? " · already imported" : ""}
          </span>
        </span>
      </label>
      {/* Offered only when Companion HAS custom variables, and never
          for a pair that is already imported — its cues exist, and
          the binding is an edit to the rule from here on. */}
      {/* Nothing to offer and nothing to build: this pair's state
          source is learned from a press. Said here rather than left
          blank, because a blank State column reads as "this pair
          cannot report its state" — which is the opposite of what is
          about to happen. See companion-state-learn.ts. */}
      {p.learnable && !p.exists && !hasCustomVariables && (
        <span className="w-40 shrink-0 text-caption2 text-fg-subtle">will learn</span>
      )}
      {(hasCustomVariables || p.stateSource) && !p.exists && (
        <Select value={stateVariable} onValueChange={onStateVariable}>
          {/* The PAGE is in the accessible name, exactly as the
              checkbox's is: the fixture Companion has "Projectors" on
              two pages, and two selects called "State variable for
              Projectors" are indistinguishable to a screen reader and
              to anything driving the page. */}
          <SelectTrigger className="w-40 shrink-0" aria-label={`State variable for ${p.base} · ${p.pageName}`}>
            <SelectValue placeholder="No state" />
          </SelectTrigger>
          <SelectContent>
            {/* "will learn" is the EMPTY option's own text for a
                learnable pair, not a placeholder beside it: Select
                drops a placeholder whenever the caller supplies an
                empty item, and an operator who leaves this alone
                gets learning — "No state" would say the opposite. */}
            <SelectItem value="">{p.learnable ? "will learn" : "No state"}</SelectItem>
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value}>{o.text}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <KindTag kind="switch" />
    </div>
  );
}

/** One single button in the import dialog, drawn as PairRow is. `slug` is the toggle's name, or null for a plain script. */
function SingleRow({
  button: b,
  checked,
  onCheckedChange,
  hasCustomVariables,
  toggleVariable,
  slug,
  options,
  onToggleVariable,
}: {
  button: Single;
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  hasCustomVariables: boolean;
  toggleVariable: string;
  slug: string | null;
  options: readonly StateOption[];
  onToggleVariable: (v: string) => void;
}) {
  return (
    // A DIV with the label around the checkbox and the words only,
    // exactly as the pairs rows are: with the whole row as one
    // <label>, every click on the select also toggled the
    // checkbox, so choosing a variable unticked the button it was
    // for.
    <div className="flex items-center gap-2 border-b border-line py-1.5">
      <label className="flex min-w-0 flex-1 items-center gap-2">
        <Checkbox
          checked={checked}
          disabled={b.exists}
          aria-label={`${b.label} · ${b.pageName}`}
          onCheckedChange={(v) => onCheckedChange(!!v)}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-footnote text-fg">{b.label}</span>
          <span className="block truncate text-caption2 text-fg-subtle">
            {b.pageName} · {slug ? `${slug}_on / ${slug}_off` : b.slug}
            {b.exists ? " · already imported" : ""}
          </span>
        </span>
      </label>
      {/* Offered only when Companion HAS custom variables, and
          never for a button that is already imported. */}
      {(hasCustomVariables || b.stateSource) && !b.exists && (
        <Select value={toggleVariable} onValueChange={onToggleVariable}>
          <SelectTrigger className="w-40 shrink-0" aria-label={`Toggle with state for ${b.label} · ${b.pageName}`}>
            <SelectValue placeholder="Not a toggle" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">Not a toggle</SelectItem>
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value}>{o.text}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <KindTag kind={toggleVariable ? "switch" : "script"} />
    </div>
  );
}

export function ImportPairsDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onImported: () => void;
}) {
  const { data, error: readError, isFetching } = useQuery({
    queryKey: ["companion:pairs"],
    queryFn: () => invoke<PairsReply>("companion:pairs"),
    enabled: open,
  });
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [pickedButtons, setPickedButtons] = useState<Set<string>>(new Set());
  /**
   * The state variable chosen per pair, by pair key.
   *
   * Only what the operator TOUCHED, like `picked`: everything else falls back to
   * the default below on every render, so a refetch cannot re-suggest a variable
   * somebody has just set to None. "" is a real entry here — it is how None is
   * remembered — which is why the lookup uses `??` and not `||`.
   */
  const [stateVars, setStateVars] = useState<Record<string, string>>({});
  /**
   * The state variable chosen for a SINGLE button, by button key.
   *
   * Nothing is suggested here, unlike a pair: a pair is plainly a thing being
   * turned on and off, and a single button is only a toggle if the operator
   * says it is. An entry appears when they pick one, and only those buttons
   * send `stateVariable` at all.
   */
  const [toggleVars, setToggleVars] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  // Which way in: the pages as Companion draws them, or the searchable list. Both show and
  // change the one selection above, so switching between them loses nothing.
  const [view, setView] = useState<"page" | "list">("page");
  const [byPage, setByPage] = useState<number | null>(null);

  const unreadReason = notReadBecause(data, readError);
  const pairs = data?.pairs ?? [];
  const singles = data?.buttons ?? [];
  // Empty on a Companion with no custom variables, which is not an error — the
  // State column is simply not offered, rather than offering a dropdown whose
  // only entry is None.
  const customVariables = data?.customVariables ?? [];

  // DERIVED, not synchronised. `picked` is null until the operator touches a
  // box, and until then the selection is computed from the server's own
  // suggestion. An effect that seeded it instead would re-tick a box the
  // operator had just unticked on the next refetch, and React now refuses that
  // shape outright.
  const chosen =
    picked ?? new Set(pairs.filter((p) => p.suggested && !p.exists).map((p) => `${p.page}:${p.slug}`));

  const key = (p: Pair) => `${p.page}:${p.slug}`;
  const buttonKey = (b: Single) => `${b.page}:${b.row}:${b.col}`;
  /** The two cue names a toggle button would get, from the module the route uses. */
  const toggleSlug = (b: Single) => togglePairSlug(b.slug, b.label);
  /**
   * The variable a single button will be bound to: what was chosen, else its
   * own inferred source.
   *
   * A button whose device reports its own state is a TOGGLE by default — one
   * key that goes both ways, which is what a switch in Home Assistant needs.
   * It stays UNTICKED like every other single button: the default is about what
   * KIND of thing it would become, never about importing it.
   */
  const toggleVarFor = (b: Single) => toggleVars[buttonKey(b)] ?? b.stateSource?.variable ?? "";
  /**
   * The variable this pair will be bound to: what was chosen, else the button's
   * own inferred source, else a custom variable named after the pair.
   *
   * The INFERENCE wins over the name match because it is evidence rather than a
   * guess — it is the connection the button drives, read out of Companion's own
   * document, where `projectors_state` merely happens to be spelled like the
   * pair.
   */
  const stateVarFor = (p: Pair) =>
    stateVars[key(p)] ?? p.stateSource?.variable ?? defaultStateVariable(p.slug, customVariables);

  /**
   * The three binding params one offer sends.
   *
   * The VALUES go with the variable, and only when the chosen variable IS the
   * inferred one: a kasa plug's `power_state` holds `On`, not `on`, and the
   * comparison is case-sensitive, so a pair imported without them reads unknown
   * forever. A custom variable an operator's own buttons set gets no values and
   * falls back to the server's on/off defaults.
   */
  const bindingFor = (variable: string, source: InferredStateSource | null | undefined) =>
    variable && source && variable === source.variable
      ? { stateVariable: variable, stateOnValue: source.onValue, stateOffValue: source.offValue }
      : { stateVariable: variable };

  /**
   * What the State select offers: Companion's custom variables, plus this
   * button's own inferred source labelled as such.
   *
   * The inferred one is FIRST and says so. An operator looking at
   * "Booth-Overhead-Light:power_state (inferred)" can tell at a glance that
   * nothing has to be built in Companion for it to work, which is the whole
   * point of it being offered.
   */
  const optionsFor = (source: InferredStateSource | null | undefined) => {
    const inferred = source && !customVariables.includes(source.variable) ? [source] : [];
    return [
      ...inferred.map((s) => ({ value: s.variable, text: `${s.variable} (inferred)` })),
      ...customVariables.map((name) => ({ value: name, text: name })),
    ];
  };

  // Single buttons are NEVER pre-ticked, and this is not an oversight. A pair is
  // plainly a thing being turned on and off; a single button is whatever
  // somebody put on a Companion page, and a ticked-by-default camera shot or
  // playback macro is a cue somebody can say by accident.
  // ONE query over both sections. Two fields — one per section — is the
  // operator typing the same thing twice to find out which half a button is in,
  // which is the question the dialog exists to answer.
  const shownPairs = pairs.filter((p) => matchesPairSearch(p, search));
  const shown = singles.filter((b) => matchesButtonSearch(b, search));
  const matches = shownPairs.length + shown.length;
  const offered = pairs.length + singles.length;

  /**
   * Every offer by where its buttons are, so a key on a page finds what it would import.
   * Both halves of a pair map to the pair: ticking either key ticks the pair, which is
   * imported as one switch.
   */
  const place = (at: { page: number; row: number; col: number }) => `${at.page}/${at.row}/${at.col}`;
  const offers = new Map<string, { pair: Pair } | { single: Single }>();
  for (const p of pairs) {
    offers.set(place(p.on), { pair: p });
    offers.set(place(p.off), { pair: p });
  }
  for (const b of singles) offers.set(place(b), { single: b });

  /** The same checks the list's checkboxes make, for a key on a page. An imported key is not a control (see isLocked), so onPick never hears of one. */
  const tickPick: CompanionPick = {
    isPicked: (at) => {
      const o = offers.get(place(at));
      return !!o && ("pair" in o ? chosen.has(key(o.pair)) : pickedButtons.has(buttonKey(o.single)));
    },
    onPick: (at) => {
      const o = offers.get(place(at));
      if (!o) return;
      if ("pair" in o) {
        setPicked(withKey(chosen, key(o.pair), !chosen.has(key(o.pair))));
      } else {
        setPickedButtons(withKey(pickedButtons, buttonKey(o.single), !pickedButtons.has(buttonKey(o.single))));
      }
    },
    tick: {
      isOffered: (at) => offers.has(place(at)),
      isLocked: (at) => {
        const o = offers.get(place(at));
        return !!o && ("pair" in o ? o.pair.exists : o.single.exists);
      },
    },
  };

  // One row per offer, drawn by both views: the list shows every row, Pick by page shows the
  // ticked ones, and the State and toggle choices are made in the same control in each.
  const pairRow = (p: Pair) => (
    <PairRow
      key={key(p)}
      pair={p}
      checked={chosen.has(key(p))}
      onCheckedChange={(v) => setPicked(withKey(chosen, key(p), v))}
      hasCustomVariables={customVariables.length > 0}
      stateVariable={stateVarFor(p)}
      options={optionsFor(p.stateSource)}
      onStateVariable={(v) => setStateVars({ ...stateVars, [key(p)]: v })}
    />
  );

  const singleRow = (b: Single) => {
    const chosenVar = toggleVarFor(b);
    return (
      <SingleRow
        key={buttonKey(b)}
        button={b}
        checked={pickedButtons.has(buttonKey(b))}
        onCheckedChange={(v) => setPickedButtons(withKey(pickedButtons, buttonKey(b), v))}
        hasCustomVariables={customVariables.length > 0}
        toggleVariable={chosenVar}
        slug={chosenVar ? toggleSlug(b) : null}
        options={optionsFor(b.stateSource)}
        onToggleVariable={(v) => {
          setToggleVars({ ...toggleVars, [buttonKey(b)]: v });
          // Choosing a variable TICKS the row. Nothing here is
          // ticked for you, but picking a variable for one
          // button is the operator saying they want that button
          // — and in a browser the choice otherwise sat there
          // with the footer still reading "Import 3 pairs" and
          // the button imported as nothing at all. Clearing it
          // does not untick: unticking is the checkbox's job.
          if (v) setPickedButtons(withKey(pickedButtons, buttonKey(b), true));
        }}
      />
    );
  };

  /** Cleared on close rather than in an effect, so re-opening starts from the
   *  suggestion again instead of last time's half-made choice. Every way out of
   *  the dialog comes through here, the import's own close included. */
  function close() {
    setPicked(null);
    setPickedButtons(new Set());
    setStateVars({});
    setToggleVars({});
    setSearch("");
    setView("page");
    setByPage(null);
    onOpenChange(false);
  }

  async function run() {
    setBusy(true);
    try {
      // The binding travels with the pair, so the `_on` rule is created with it
      // rather than needing a second edit. Blank is an optimistic pair.
      const send = pairs
        .filter((p) => chosen.has(key(p)))
        .map((p) => ({ ...p, ...bindingFor(stateVarFor(p), p.stateSource) }));
      // `stateVariable` is on a button only when one was chosen. A button
      // without it is a single cue and a Home Assistant script, as before.
      const sendButtons = singles
        .filter((b) => pickedButtons.has(buttonKey(b)))
        .map((b) => {
          const variable = toggleVarFor(b);
          return variable ? { ...b, ...bindingFor(variable, b.stateSource) } : b;
        });
      const r = await invoke<{ created: string[]; skipped: { name: string; why: string }[] }>(
        "automation:importPairs",
        { pairs: send, buttons: sendButtons },
      );
      // Both halves reported. "12 created" alone hides the four that clashed.
      if (r.created.length) toast.success(`Created ${plural(r.created.length, "command")}`);
      if (r.skipped.length) toast.error(`Skipped ${r.skipped.length}: ${r.skipped.map((s) => s.name).join(", ")}`);
      if (!r.created.length && !r.skipped.length) toast.error("Nothing was selected");
      onImported();
      close();
    } catch (e) {
      toast.error(errorMessage(e));
      logFailure("companion", "import the commands", e);
    } finally {
      setBusy(false);
    }
  }

  const total = chosen.size + pickedButtons.size;

  return (
    <DialogRoot
      open={open}
      onOpenChange={(v) => (v ? onOpenChange(true) : close())}
    >
      <DialogContent className="max-w-2xl">
        <h2 className="text-subheadline font-semibold text-fg">Import from Companion</h2>
        <p className="mb-2 mt-1 text-caption1 text-fg-muted">
          Every command is created with <span className="text-fg">no service is live</span> on it and a three
          second cooldown. Pairs that drive a projector, television, plug, lighting console or recorder
          are ticked for you; nothing else is.
        </p>

        {unreadReason !== null ? (
          // A read that threw is the same as one that answered not-ok. Closing and opening the dialog asks again.
          <p className="text-caption1 text-fg-muted">Could not read Companion&rsquo;s configuration: {unreadReason}</p>
        ) : (
          // The dialog's own scroller, NOT the page's: this list scrolls inside
          // the dialog, so the field below sticks to the top of THIS element.
          <>
            <div className="mb-2">
              <Segmented
                label="Import view"
                compact
                value={view}
                onChange={setView}
                options={[
                  { value: "page", label: "Pick by page" },
                  { value: "list", label: "All buttons" },
                ]}
              />
            </div>
            <div className="max-h-[50vh] overflow-y-auto">
              {view === "page" ? (
                <PickByPage
                  pick={tickPick}
                  chosenPage={byPage}
                  onPage={setByPage}
                  picked={[...pairs.filter((p) => chosen.has(key(p))).map(pairRow), ...singles.filter((b) => pickedButtons.has(buttonKey(b))).map(singleRow)]}
                />
              ) : (
                <>
                  {/* `z-20`, above the two section headings, which are sticky at
                      `z-10` and would otherwise slide over the field. */}
                  {/* `h-9` is not decoration: the section headings below stick at
                      `top-9`, so the two numbers are one number. Without it a heading
                      pinned at the same offset as this field and disappeared behind
                      it — the list scrolled with no heading visible at all. */}
                  <div className="sticky top-0 z-20 flex h-9 items-center gap-2 bg-bg">
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search buttons, pages and command names…"
                      className="h-7 flex-1 text-footnote"
                      aria-label="Search buttons"
                    />
                    {search.trim() !== "" && (
                      <span className="shrink-0 text-caption2 text-fg-muted" data-import-search-count="">
                        {matches} of {offered}
                      </span>
                    )}
                  </div>
                  {isFetching && pairs.length === 0 && singles.length === 0 && (
                    <p className="py-4 text-caption1 text-fg-muted">Reading Companion…</p>
                  )}

                  <SectionHeading
                    title="ON/OFF pairs"
                    count={shownPairs.length}
                    selectAllLabel={`Select all ${shownPairs.filter((p) => !p.exists).length} shown pairs`}
                    clearLabel="Clear pairs"
                    // The VISIBLE rows, both ways. Select all over every pair while a
                    // search is on screen is an import of things the operator cannot
                    // see, and Clear over all of them throws away a selection made
                    // before they typed.
                    onSelectAll={() => {
                      const next = new Set(chosen);
                      for (const p of shownPairs) if (!p.exists) next.add(key(p));
                      setPicked(next);
                    }}
                    onClear={() => {
                      const next = new Set(chosen);
                      for (const p of shownPairs) next.delete(key(p));
                      setPicked(next);
                    }}
                  />
                  <p className="pb-1 text-caption2 text-fg-subtle">
                    Buttons whose labels differ only by a trailing ON/OFF, Startup/Shutdown, START/STOP or
                    Open/Closed.
                    Each becomes two commands — <span className="text-fg">_on</span> and{" "}
                    <span className="text-fg">_off</span>, whichever words the buttons use — and one Home
                    Assistant switch. Select all and Clear act on the rows a search has left on screen.
                    {(customVariables.length > 0 || pairs.some((p) => p.stateSource)) && (
                      <>
                        {" "}
                        Pick a <span className="text-fg">state</span> variable and the switch reports what the
                        device is doing rather than what it was asked to do.
                      </>
                    )}
                  </p>
                  {/* The section stays, with a word, rather than disappearing: a
                      heading that vanishes reads as "this Companion has no pairs",
                      which is a different answer from "none of them match". */}
                  {shownPairs.length === 0 && !isFetching && (
                    <p className="py-2 text-caption1 text-fg-muted">
                      {pairs.length === 0 ? "No ON/OFF pairs on this Companion." : "No matches."}
                    </p>
                  )}
                  {shownPairs.map(pairRow)}

                  <div className="mt-3">
                    <SectionHeading
                      title="Single buttons"
                      count={shown.length}
                      selectAllLabel={`Select all ${shown.filter((b) => !b.exists).length} shown buttons`}
                      clearLabel="Clear single buttons"
                      onSelectAll={() => {
                        const next = new Set(pickedButtons);
                        for (const b of shown) if (!b.exists) next.add(buttonKey(b));
                        setPickedButtons(next);
                      }}
                      onClear={() => {
                        const next = new Set(pickedButtons);
                        for (const b of shown) next.delete(buttonKey(b));
                        setPickedButtons(next);
                      }}
                    />
                    <p className="pb-1 text-caption2 text-fg-subtle">
                      Every other labelled button. Each becomes one command and one Home Assistant script — nothing
                      here is ticked for you. Select all and Clear act on the rows a search has left on screen.
                      {(customVariables.length > 0 || singles.some((b) => b.stateSource)) && (
                        <>
                          {" "}
                          A button that is really a <span className="text-fg">toggle</span> — one key for both
                          directions — becomes an ON/OFF pair instead when you give it a state variable, so Home
                          Assistant gets a switch rather than a button that snaps back.
                        </>
                      )}
                    </p>
                    {/* The search field is at the TOP of the dialog now, over both
                        sections — a field inside one section could only ever filter
                        that one, and an operator who could not find a button had no
                        way to tell whether it was imported as half of a pair. */}
                    {shown.length === 0 && !isFetching && (
                      <p className="py-2 text-caption1 text-fg-muted">
                        {singles.length === 0 ? "Every labelled button is part of a pair." : "No matches."}
                      </p>
                    )}
                    {shown.map(singleRow)}
                  </div>
                </>
              )}
            </div>
          </>
        )}

        <div className="mt-3 flex items-center gap-2">
          <Button
            variant="accent"
            size="small"
            disabled={busy || total === 0}
            onClick={() => void run()}
          >
            {busy ? "Importing…" : importFooterLabel(chosen.size, pickedButtons.size)}
          </Button>
          <Button variant="transparent" size="small" onClick={() => close()}>
            Cancel
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}

// ── Tokens and the Home Assistant config ──────────────────────────────────────

export function CueAccessCard() {
  const qc = useQueryClient();
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ["cues:tokens"],
    queryFn: () => invoke<{ tokens: TokenSummary[] }>("cues:tokens"),
  });
  useLogLoadFailure("companion", "the access tokens", error);
  // Not read is not "0 tokens": a failed read says so, with its reason and a Retry.
  const tokensUnread = listLoadState({ loading: isFetching, error, hasRows: !!data, onRetry: () => void refetch(), noun: "the access tokens" });
  const [label, setLabel] = useState("");
  const [minted, setMinted] = useState<string | null>(null);
  // A double click would mint twice and the second secret would replace the
  // first before it was ever shown. A ref, because two clicks can land before a
  // render: state would still read false for the second.
  const mintingRef = useRef(false);
  const [minting, setMinting] = useState(false);
  const tokens = data?.tokens ?? [];

  const refresh = () => void qc.invalidateQueries({ queryKey: ["cues:tokens"] });

  async function mint() {
    if (mintingRef.current) return;
    mintingRef.current = true;
    setMinting(true);
    try {
      const r = await invoke<{ secret: string }>("cues:mintToken", { label });
      // Shown once, and only here. There is no route that can return it again.
      setMinted(r.secret);
      setLabel("");
      refresh();
    } catch (e) {
      toast.error(errorMessage(e));
      logFailure("companion", "mint a token", e);
    } finally {
      mintingRef.current = false;
      setMinting(false);
    }
  }

  async function showYaml() {
    try {
      const r = await invoke<{ yaml: string }>("cues:homeAssistantYaml");
      await copyWithToast(r.yaml, {
        tag: "companion",
        ok: "Home Assistant config copied to the clipboard",
        fail: "Could not copy the Home Assistant config — try again, or copy it by hand",
      });
    } catch (e) {
      toast.error(errorMessage(e));
      logFailure("companion", "build the Home Assistant config", e);
    }
  }

  return (
    <div className="flex flex-col gap-4" data-automation-access="">
      <section className={SETTINGS_CARD} data-access-card="tokens">
        <div className="flex items-baseline gap-2">
          <h2 className="text-footnote font-semibold text-fg">Calling commands</h2>
          {data && <span className="text-caption1 text-fg-muted">{plural(tokens.length, "token")}</span>}
        </div>
        <p className="text-caption1 text-fg-muted">
          Anything outside this app that calls a command is reachable only with a token. Mint one per caller — one for
          Home Assistant, one for a script — so you can revoke it on its own. Consoles and Home tiles on this server
          need none.
        </p>

        <div className="flex items-center gap-2">
          <Input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="What is calling? e.g. Home Assistant"
            maxLength={80}
            className="h-7 flex-1 text-footnote"
          />
          <Button variant="filled" size="small" disabled={!label.trim() || minting} onClick={() => void mint()}>
            <KeyIcon className="size-3.5" /> Mint
          </Button>
        </div>

        {minted && (
          <div className="rounded-md border border-amber-6 bg-amber-2/60 p-2">
            <p className="text-caption1 text-fg">
              Copy this now — it is not stored and cannot be shown again.
            </p>
            <div className="mt-1 flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-field px-2 py-1 font-mono text-caption2 text-fg">
                {minted}
              </code>
              <Button
                variant="transparent"
                size="small"
                onClick={async () => {
                  // The token is shown once and is not stored. A copy that did not
                  // happen must say so and leave it here, or Done loses it.
                  await copyWithToast(minted, {
                    tag: "companion",
                    ok: "Copied",
                    fail: "Could not copy — the token is still here; select it and copy it by hand",
                  });
                }}
              >
                <CopyIcon className="size-3.5" /> Copy
              </Button>
              <Button variant="transparent" size="small" onClick={() => setMinted(null)}>
                Done
              </Button>
            </div>
          </div>
        )}

        {tokensUnread}

        {tokens.length > 0 && (
          <div className="rounded-md border border-line">
            {tokens.map((t) => (
              <div key={t.id} className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 last:border-0">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-footnote text-fg">{t.label}</span>
                  <span className="block text-caption2 text-fg-subtle">
                    {t.lastUsedAt ? `last used ${formatDateTime(t.lastUsedAt)}` : "never used"}
                  </span>
                </span>
                <Button
                  variant="transparent"
                  size="small"
                  iconOnly
                  aria-label={`Revoke ${t.label}`}
                  onClick={async () => {
                    const yes = await confirm({
                      title: `Revoke ${t.label}?`,
                      message: "Anything using this token stops working, Home Assistant included, until a new token is minted and pasted in. A token cannot be shown again.",
                      confirmLabel: "Revoke",
                      destructive: true,
                    });
                    if (!yes) return;
                    try {
                      await invoke("cues:revokeToken", { id: t.id });
                      refresh();
                    } catch (e) {
                      toast.error(errorMessage(e));
                      logFailure("companion", "revoke a token", e, t.id);
                    }
                  }}
                >
                  <Trash2Icon className="size-3.5 text-red-10" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={SETTINGS_CARD} data-access-card="home-assistant">
        <h2 className="text-footnote font-semibold text-fg">Home Assistant</h2>
        <p className="text-caption1 text-fg-muted">
          The Stage Utility integration from HACS reads every command with its Home Assistant switch on. This config is
          the fallback: one <code>rest_command</code> for every command on this server, and a switch per ON/OFF pair.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="transparent" size="small" onClick={() => void showYaml()}>
            <CopyIcon className="size-3.5" /> Copy YAML
          </Button>
          {/* Clipboard writes are a secure-context API and fail on the plain-HTTP
              LAN address every real install answers on — see prod-insecure-context
              notes. A plain anchor download works there, so it stays even though
              Copy YAML does not always. */}
          <Button variant="transparent" size="small" asChild>
            <a href="/api/cues/home-assistant.yaml" download>
              <DownloadIcon className="size-3.5" /> Download YAML
            </a>
          </Button>
        </div>
      </section>
    </div>
  );
}
