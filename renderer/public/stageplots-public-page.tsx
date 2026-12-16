// stageplots-public-page.tsx — a venue's published stage plots, for anyone with the link.
//
// Served by the ServiceCue Worker at /stageplots/<secret> while the venue is published
// (publish/servicecue/; see docs/features/stageplots.md#publishing). It reads the venue's
// index and each plot from under the same secret and draws them with the read-only
// component /stageplots uses (venue-plots.tsx): no venue list, no editor, no print.
//
// A connection point linked to the patch arrives resolved: its device's name and colour, and
// the channels a tap lists (`patch`), never the link itself.
//
// It reads nothing else and writes nothing. It reads again when the tab comes back into
// view, so a phone left on the page picks up a republish without a timer.

import { useEffect, useState } from "react";

import { isRecord } from "@main/types/is-record";
import { STAGEPLOTS_PATH, stagePlotsImageKey, stagePlotsPath } from "@main/types/servicecue-publish";
import type { Plot, PlotBackground, PublishedPlot, PublishedVenue } from "@main/types/stageplots";

import { ErrorBoundary } from "../components/ui/error-boundary-view";
import { useTheme } from "../lib/use-theme";
import { VenuePlots } from "../main/stageplots/venue-plots";
import { planDateLabel } from "../settings/sections/plan-date-label";

/** The secret in a /stageplots/<secret> address, or null when the address carries none. */
export function secretFromPath(path: string): string | null {
  const at = stagePlotsPath(path);
  return at && at.key === null ? at.secret : null;
}

/** One plot as last read: its doc, kept from an earlier read (stale) when the latest failed, or failed with none to show. */
type PlotRead = { doc: PublishedPlot; stale: boolean } | { doc: null };

type Loaded =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "ready"; index: PublishedVenue; plots: Map<string, PlotRead>; read: number };

const isText = (v: unknown): v is string => typeof v === "string";
const isTextOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

function isTimeZone(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/**
 * Is this an index the page can draw. What a publisher of another version, or a hand-made
 * doc, sends is checked here, before render reads it: an index that does not fit is a read
 * that failed, never a page that throws.
 */
function isVenue(v: unknown): v is PublishedVenue {
  return (
    isRecord(v) &&
    isText(v.name) &&
    isText(v.notes) &&
    Array.isArray(v.plots) &&
    v.plots.every((p) => isRecord(p) && isText(p.id) && isText(p.name)) &&
    isTextOrNull(v.defaultPlotId) &&
    isRecord(v.shown) &&
    isTextOrNull(v.shown.plotId) &&
    (v.shown.reason === "plan" || v.shown.reason === "default") &&
    (v.plan === null || (isRecord(v.plan) && isTextOrNull(v.plan.date) && isTextOrNull(v.plan.dates))) &&
    isTimeZone(v.timeZone)
  );
}

/** Is this a plot the page can hand the drawing: its items a list of items with an id and a type. Their other fields are the drawing's to read. */
function isPlot(v: unknown): v is PublishedPlot {
  return (
    isRecord(v) &&
    typeof v.bgFade === "number" &&
    Array.isArray(v.items) &&
    v.items.every((it) => isRecord(it) && isText(it.id) && isText(it.type)) &&
    (v.background === null ||
      (isRecord(v.background) && isTextOrNull(v.background.hash) && typeof v.background.width === "number" && typeof v.background.height === "number"))
  );
}

/** Read a doc. One that is not JSON, or not the shape `fits` wants, is a failed read (status 0). */
async function read<T>(url: string, fits: (v: unknown) => v is T): Promise<{ ok: true; value: T } | { ok: false; status: number }> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) return { ok: false, status: res.status };
  const value: unknown = await res.json().catch(() => undefined);
  return fits(value) ? { ok: true, value } : { ok: false, status: 0 };
}

/** Reads that have answered: the drawing below is mounted afresh for each, so one that could not be drawn does not outlive a good read. */
let reads = 0;

/**
 * Read the venue again. A plot whose read fails keeps the copy `before` had of it, marked stale:
 * a phone at load-in must not lose the plot it is reading because one read failed. A 404 on the
 * index is the venue unpublished, and blanks the page whatever was there.
 */
async function load(secret: string, before: Loaded): Promise<Loaded> {
  const base = `${STAGEPLOTS_PATH}/${secret}`;
  const index = await read(`${base}/index`, isVenue);
  if (!index.ok) return index.status === 404 ? { kind: "missing" } : { kind: "failed" };
  const plots = new Map<string, PlotRead>();
  await Promise.all(
    index.value.plots.map(async ({ id }) => {
      const r = await read(`${base}/plot/${encodeURIComponent(id)}`, isPlot).catch(() => null);
      const last = before.kind === "ready" ? before.plots.get(id) : undefined;
      plots.set(id, r && r.ok ? { doc: r.value, stale: false } : last?.doc ? { doc: last.doc, stale: true } : { doc: null });
    }),
  );
  return { kind: "ready", index: index.value, plots, read: ++reads };
}

function Message({ children }: { children: string }) {
  return <p className="pt-10 text-center text-body text-fg-muted">{children}</p>;
}

export function StagePlotsPublicPage({ path }: { path: string }) {
  // The visitor's light or dark, as /stageplots follows it in the building.
  useTheme();
  const secret = secretFromPath(path);
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });

  useEffect(() => {
    if (!secret) return;
    let live = true;
    let current: Loaded = { kind: "loading" };
    /** Reads started: one answered after a newer one began is older than it, and is dropped. */
    let reads = 0;
    const show = (next: Loaded) => {
      current = next;
      if (live) setLoaded(next);
    };
    const refresh = () => {
      const mine = ++reads;
      load(secret, current).then(
        (next) => mine === reads && show(next.kind === "failed" && current.kind === "ready" ? current : next),
        () => mine === reads && show(current.kind === "ready" ? current : { kind: "failed" }),
      );
    };
    refresh();
    const onVisible = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [secret]);

  const name = loaded.kind === "ready" ? loaded.index.name : null;
  useEffect(() => {
    document.title = name ? `${name} · Stage plots` : "Stage plots";
  }, [name]);

  if (!secret || loaded.kind === "missing") return <Message>This link is not published.</Message>;
  const failed = <Message>The stage plots could not be loaded. Try again in a moment.</Message>;
  if (loaded.kind === "failed") return failed;
  if (loaded.kind === "loading") return <Message>Loading…</Message>;

  const { index } = loaded;
  const base = `${STAGEPLOTS_PATH}/${secret}`;
  const plots: Plot[] = index.plots.map(({ id, name: plotName }) => {
    const p = loaded.plots.get(id)?.doc;
    return { id, venueId: "published", name: plotName, backgroundId: null, bgFade: p?.bgFade ?? 0, items: p?.items ?? [], version: 0 };
  });
  const backgroundOf = (plot: Plot): PlotBackground | null => {
    const bg = loaded.plots.get(plot.id)?.doc?.background;
    if (!bg) return null;
    // Only a hash as the publisher names an image: anything else draws the plot with no background.
    const key = bg.hash === null ? null : stagePlotsImageKey(bg.hash);
    return { url: key ? `${base}/${key}` : "", converted: { hash: key ? bg.hash! : "", width: bg.width, height: bg.height, bytes: 0 } };
  };
  const shown = plots.find((p) => p.id === index.shown.plotId) ?? null;
  return (
    <main className="mx-auto px-3 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-[1100px] sm:px-5 sm:pt-6">
      <ErrorBoundary key={loaded.read} fallback={failed}>
        <VenuePlots
          id="published"
          name={index.name}
          notes={index.notes}
          plots={plots}
          defaultPlotId={index.defaultPlotId}
          resolved={{ plot: shown, reason: index.shown.reason }}
          planDay={index.plan ? planDateLabel(index.plan.date, index.timeZone, { dates: index.plan.dates }) : null}
          backgroundOf={backgroundOf}
          channelsOf={(plot, itemId) => loaded.plots.get(plot.id)?.doc?.items.find((it) => it.id === itemId)?.patch ?? null}
          plotState={(plot) => {
            const r = loaded.plots.get(plot.id);
            return !r?.doc ? "failed" : r.stale ? "stale" : "ok";
          }}
        />
      </ErrorBoundary>
    </main>
  );
}
