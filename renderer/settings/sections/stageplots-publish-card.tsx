// stageplots-publish-card.tsx — the editor's Publish card: the selected venue on the
// ServiceCue public page behind a secret link, or not.
//
// Off: what publishing does, and Publish <venue>. Published: when it was last published,
// the link with Copy, Show on the landing page (the page's own address lists the venue;
// its line says who sees it, or that the page needs updating), Regenerate… and Unpublish…
// behind their confirms, the backgrounds not yet published with Publish now, and the last
// error. What each action does, and
// what it says when the page refuses, is the server's (stageplots-publish.ts); the card
// shows the venue as the server saved it, followed live on stageplots:updated.
//
// Old links still live (pending removals, the server's queue of secrets it keeps trying to take
// down) are counted by page under the venue's state, with Remove now; with no venue selected the
// editor shows them alone (PendingLinksCard).
//
// The link itself is read on its own (usePublishedLink): the document every page follows, the
// crew's chromeless /stageplots included, carries no secret.
//
// The page's host is the venue's own once published, and the Public link card's address
// before that. Copy uses the clipboard where the browser has one; over plain HTTP, where
// it has none and the older copy command does not work, the link is put in a field and
// selected, to be copied by hand.

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CircleXIcon, CopyIcon, GlobeIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";

import type { PublishSettingsDTO } from "@main/types/servicecue-publish-status";
import type { PendingRemovalView, VenueView } from "@main/types/stageplots";
import { STAGEPLOTS_PATH } from "@main/types/servicecue-publish";
import { plural } from "@main/services/plural";

import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { confirm } from "../../components/ui/confirm-dialog";
import { invoke, type ApiError } from "../../lib/api";
import { logReadFailure } from "../../lib/client-log";
import { useCopyFeedback } from "../../lib/use-copy-feedback";
import { formatClock } from "../../lib/clock-format";
import { cn } from "../../lib/cn";
import { useResyncOn } from "../../lib/use-resync-on";
import { Mono } from "../../main/stageplots/mono";
import { stageplotsApi } from "../../main/stageplots/stageplots-api";
import { SettingsInAdvancedLink } from "./servicecue-public-link";
import { zonedDayLabel } from "./plan-date-label";
import { CardHeader, iconButton, type Save } from "./stageplots-shared";

type Action = "publish" | "regenerate" | "unpublish" | "publishNow" | "listing";

/** "q7Hk2v…Rb4w": enough of a secret to tell two links apart, short enough for the card. */
export function shortSecret(secret: string): string {
  return `${secret.slice(0, 6)}…${secret.slice(-4)}`;
}

/** "Thu 12 Nov, 14:32", in the app's zone and hour cycle. */
export function whenLabel(iso: string, timeZone: string): string {
  const ms = Date.parse(iso);
  return `${zonedDayLabel(ms, timeZone)}, ${formatClock(ms, { timeZone })}`;
}

/** Said beside every publishing failure: publishing is never in the way of editing or of /stageplots. */
const SAVED_HERE = "Your plots save and show on this network as usual; only the public link waits.";

const pill = "inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-[11px] leading-[13px] font-medium";
const statusLine = "flex items-start gap-[7px] text-caption1 [&>svg]:mt-px [&>svg]:size-3.5 [&>svg]:shrink-0";

/** The Public link card's address and whether a token is saved for it: the page this server publishes to. */
function usePublishTarget() {
  return useQuery({
    queryKey: ["stageplots", "publish-target"],
    queryFn: () => invoke<PublishSettingsDTO>("servicecue:getPublish"),
    staleTime: 60_000,
  });
}

/** What names the venue's link without carrying it: changed by a publish, regenerate or move, never by a republish. */
function linkKey(venue: VenueView): string | null {
  const pub = venue.publish;
  return pub ? `${venue.id} ${pub.origin} ${pub.linkAt ?? pub.publishedAt}` : null;
}

/**
 * The venue's public link, read on its own (GET /api/stageplots/venues/:id/link): the document
 * the crew's /stageplots reads carries no secret. Read again when the link may have changed
 * (linkAt: a publish, regenerate or move, here or from another desk), never on a republish, which
 * every edit sets off. Until the read for a new link answers, no link is offered, never the one
 * before it; Try again keeps the link it has while it reads. A read that fails is said on the
 * client log and on the card; a refusal (403: this page was opened by a host name the server
 * does not answer, see SECURITY.md) carries the server's sentence, since trying again cannot help.
 */
export function usePublishedLink(venue: VenueView): { url: string | null; failed: boolean; refused: string | null; retry: () => void } {
  const key = linkKey(venue);
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ key: string; url: string | null; failed: boolean; refused: string | null } | null>(null);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    stageplotsApi.link(venue.id).then(
      (r) => live && setRead({ key, url: r.url, failed: false, refused: null }),
      (err: unknown) => {
        logReadFailure("stageplots", `the public link of ${venue.name}`, err);
        const refused = (err as ApiError).status === 403 ? (err as ApiError).message : null;
        if (live) setRead((was) => ({ key, url: was?.key === key ? was.url : null, failed: true, refused }));
      },
    );
    return () => {
      live = false;
    };
    // The name is only for the log line: a rename is no reason to read the link again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt, venue.id]);
  const retry = () => setAttempt((n) => n + 1);
  return read && read.key === key
    ? { url: read.url, failed: read.failed, refused: read.refused, retry }
    : { url: null, failed: false, refused: null, retry };
}

/**
 * Old links still live: secrets the server keeps trying to remove from a page (an old link after
 * a regenerate, a venue unpublished or deleted while its page could not be reached). Counted by
 * page; Remove now drains those on the page set up, and one on another page says to set that
 * page up again. Never a secret: the server does not send them.
 */
function PendingLinks({ pending, save }: { pending: readonly PendingRemovalView[]; save: Save }) {
  const target = usePublishTarget();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (pending.length === 0) return null;
  const setUp = target.data?.url && target.data.token ? new URL(target.data.url).origin : null;
  const byOrigin = new Map<string, number>();
  for (const e of pending) byOrigin.set(e.origin, (byOrigin.get(e.origin) ?? 0) + 1);
  const remove = async () => {
    setWorking(true);
    const r = await save(() => stageplotsApi.removePending());
    setWorking(false);
    setError(r.ok ? (r.value.left > 0 ? `${plural(r.value.left, "link")} could not be removed yet; they are tried again on every change.` : null) : r.error);
  };
  return (
    <>
      {[...byOrigin].map(([origin, n]) => (
        <p key={origin} className={cn(statusLine, "text-warn-11")} data-testid="pending-links">
          <TriangleAlertIcon aria-hidden />
          <span>
            <Mono text={`${plural(n, "old link")} still live on ${new URL(origin).host}.`} />{" "}
            {origin === setUp ? (
              <button type="button" className="underline underline-offset-2" disabled={working} onClick={() => void remove()}>
                {working ? "Removing…" : "Remove now"}
              </button>
            ) : (
              "Set that page up again to remove it."
            )}
          </span>
        </p>
      ))}
      {error && (
        <p className={cn(statusLine, "text-danger-11")} role="alert">
          <CircleXIcon aria-hidden />
          <span>{error}</span>
        </p>
      )}
    </>
  );
}

/** What following the last Public link save could not do (the server keeps it until the next save). */
type FollowNoticeView = { at: string; message: string };

function FollowNotice({ notice, timeZone }: { notice: FollowNoticeView | undefined; timeZone: string }) {
  if (!notice) return null;
  return (
    <p className={cn(statusLine, "text-danger-11")} role="alert" data-testid="follow-notice">
      <CircleXIcon aria-hidden />
      <span>
        <Mono text={`Page address saved ${formatClock(Date.parse(notice.at), { timeZone })}: ${notice.message}`} />
      </span>
    </p>
  );
}

/** The Publish card with no venue selected: only the old links still live, so a deleted venue's are never out of sight, and what following a page address could not do. */
export function PendingLinksCard({ pending, save, notice, timeZone }: { pending: readonly PendingRemovalView[]; save: Save; notice?: FollowNoticeView | undefined; timeZone: string }) {
  if (pending.length === 0 && !notice) return null;
  return (
    <section className="su-card flex flex-col gap-2.5 px-3.5 py-3" aria-label="Publish">
      <CardHeader title="Publish" />
      <FollowNotice notice={notice} timeZone={timeZone} />
      <PendingLinks pending={pending} save={save} />
    </section>
  );
}

export function PublishCard({
  venue,
  pending,
  save,
  timeZone,
  follow,
  landing,
}: {
  venue: VenueView;
  pending: readonly PendingRemovalView[];
  save: Save;
  timeZone: string;
  follow?: FollowNoticeView | undefined;
  /** Why the page's landing page does not show what is listed on it (StagePlotsView.landing). */
  landing?: FollowNoticeView | undefined;
}) {
  const pub = venue.publish ?? null;
  // The Public link card's address, for the host and whether there is a page to publish to.
  const target = usePublishTarget();
  const [working, setWorking] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** What the server said beside a success: a copy left on a page this server cannot reach. Kept until another venue. */
  const [notice, setNotice] = useState<string | null>(null);
  // No timer: the status stays until another venue or link, and a failed copy selects the field.
  const { state: copyState, copy: copyLink, reset: resetCopy } = useCopyFeedback(null);
  const copy = copyState === "failed" ? "select" : copyState;
  const fieldRef = useRef<HTMLInputElement>(null);

  const published = usePublishedLink(venue);
  const link = published.url ?? "";
  // A new venue, or the same one published, unpublished or moved to a new link, starts clean.
  useResyncOn([venue.id, linkKey(venue) ?? ""], () => {
    setError(null);
    resetCopy();
  });
  useResyncOn([venue.id], () => setNotice(null));

  useEffect(() => {
    if (copy !== "select") return;
    const field = fieldRef.current;
    field?.focus();
    field?.select();
  }, [copy]);

  const savedUrl = target.data?.url ?? "";
  const pageSetUp = savedUrl !== "" && target.data?.token !== "";
  const host = pub ? new URL(pub.origin).host : savedUrl ? new URL(savedUrl).host : "the public page";

  const run = async (action: Exclude<Action, "listing">) => {
    setWorking(action);
    const r = await save(() => stageplotsApi[action](venue.id));
    setWorking(null);
    setError(r.ok ? null : r.error);
    setNotice(r.ok ? (r.value.notice ?? null) : null);
  };

  /** Show on the landing page, or take off: saved at once, and sent to the page. */
  const setListed = async (listed: boolean) => {
    setWorking("listing");
    const r = await save(() => stageplotsApi.setListed(venue.id, listed));
    setWorking(null);
    setError(r.ok ? null : r.error);
  };

  // A failed copy (no clipboard on plain HTTP and the older copy command did nothing) selects the field for the operator.
  const onCopy = () => copyLink(link);

  const onRegenerate = async () => {
    const ok = await confirm({
      title: "Regenerate the link?",
      message: `${venue.name} is published under a new secret link. The old link stops working as soon as the new one is up, so anyone using it will need the new one.`,
      confirmLabel: "Regenerate link",
      destructive: true,
    });
    if (ok) await run("regenerate");
  };

  const onUnpublish = async () => {
    const ok = await confirm({
      title: `Unpublish ${venue.name}?`,
      message: `Its page and backgrounds are removed from ${host} and the link stops working. The plots stay here. Publishing again makes a new link.`,
      confirmLabel: "Unpublish",
      destructive: true,
    });
    if (ok) await run("unpublish");
  };

  const lastError = pub?.lastError ?? null;
  const notYet = pub?.unpublishedImages.length ?? 0;
  // One button, one rule: anything left to send or to take down. It sits in the backgrounds line
  // when there is one (the mockup's place for it), else under the error.
  const needsPublishNow = !!pub && (notYet > 0 || lastError !== null);
  const publishNow = (
    <button type="button" className="underline underline-offset-2" disabled={working !== null} onClick={() => void run("publishNow")}>
      {working === "publishNow" ? "Publishing…" : "Publish now"}
    </button>
  );

  return (
    <section className="su-card flex flex-col gap-2.5 px-3.5 py-3" aria-label="Publish">
      <CardHeader title="Publish">
        {pub ? (
          <span className={cn(pill, "bg-ok-9/15 text-ok-11")} data-testid="publish-pill">
            <span className="size-1.5 rounded-full bg-current" aria-hidden />
            Published
          </span>
        ) : (
          <span className={cn(pill, "bg-fill text-fg-muted")} data-testid="publish-pill">
            Off
          </span>
        )}
      </CardHeader>

      {!pub ? (
        <>
          <p className="text-caption1 text-fg-muted">
            Put {venue.name} on {host} behind a secret link. Anyone with the link can view its plots, read-only. Nothing lists it.
          </p>
          {target.data && !pageSetUp && (
            <p className="text-caption1 text-fg-subtle">
              Set up the public link first, in{" "}
              <SettingsInAdvancedLink>Settings &gt; Advanced &gt; Public link</SettingsInAdvancedLink>.
            </p>
          )}
          <Button variant="accent" className="self-start" disabled={working !== null || (target.data !== undefined && !pageSetUp)} onClick={() => void run("publish")}>
            <GlobeIcon className="size-4" aria-hidden />
            {working === "publish" ? "Publishing…" : `Publish ${venue.name}`}
          </Button>
        </>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-[3px] text-caption1">
            <dt className="text-fg-subtle">Last published</dt>
            <dd className="text-right text-fg-soft">
              <Mono text={whenLabel(pub.publishedAt, timeZone)} />
            </dd>
          </dl>
          <div
            className="flex h-[30px] min-w-0 items-center gap-1 rounded-md border border-line-strong bg-field pr-[3px] pl-[9px] text-caption1"
            title={link.replace(/^https?:\/\//, "")}
          >
            {copy === "select" ? (
              <input
                ref={fieldRef}
                readOnly
                value={link}
                aria-label="Link"
                onFocus={(e) => e.currentTarget.select()}
                className="min-w-0 flex-1 bg-transparent font-mono text-fg outline-none"
              />
            ) : (
              // The host gives way and the secret's ends never do: a workers.dev host is long, and the
              // short secret is what tells this link from the last one.
              <span className="flex min-w-0 flex-1 font-mono text-fg" data-testid="publish-link">
                <span className="min-w-0 truncate">{host}</span>
                <span className="shrink-0">{`${STAGEPLOTS_PATH}/${link ? shortSecret(link.slice(link.lastIndexOf("/") + 1)) : "…"}`}</span>
              </span>
            )}
            <button type="button" className={cn(iconButton, "size-6")} title="Copy link" aria-label="Copy link" disabled={!link} onClick={() => void onCopy()}>
              <CopyIcon className="size-3.5" />
            </button>
          </div>
          {published.failed && (
            <p role="alert" className={cn(statusLine, "-mt-1.5 text-danger-11")}>
              <CircleXIcon aria-hidden />
              {published.refused ? (
                <span>{published.refused}</span>
              ) : (
                <span>
                  The link could not be read from the server.{" "}
                  <button type="button" className="underline underline-offset-2" onClick={published.retry}>
                    Try again
                  </button>
                </span>
              )}
            </p>
          )}
          {copy === "copied" && (
            <p role="status" className="-mt-1.5 text-caption1 text-fg-subtle">
              Copied.
            </p>
          )}
          {copy === "select" && (
            <p role="status" className="-mt-1.5 text-caption1 text-fg-subtle">
              Selected: press Ctrl+C (⌘C on a Mac) to copy it.
            </p>
          )}
          <div className="flex items-center gap-2.5">
            <span className="min-w-0 flex-1">
              <b className="block text-footnote font-medium">Show on the landing page</b>
              {landing ? (
                <small className="block text-[11px] leading-[14px] text-warn-11" role="status" data-testid="landing-note">
                  {landing.message}
                </small>
              ) : (
                <small className="block text-[11px] leading-[14px] text-fg-subtle">
                  Anyone who opens {host} sees {venue.name} and can open its plots.
                </small>
              )}
            </span>
            <Switch aria-label="Show on the landing page" checked={pub.listed} disabled={working !== null} onCheckedChange={(on) => void setListed(on)} />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="small" variant="filled" disabled={working !== null} onClick={() => void onRegenerate()}>
              <RefreshCwIcon className="size-3.5" aria-hidden />
              {working === "regenerate" ? "Regenerating…" : "Regenerate…"}
            </Button>
            <Button size="small" className="text-danger-11 hover:text-danger-11" disabled={working !== null} onClick={() => void onUnpublish()}>
              {working === "unpublish" ? "Unpublishing…" : "Unpublish…"}
            </Button>
          </div>
          {notYet > 0 && (
            <p className={cn(statusLine, "text-warn-11")}>
              <TriangleAlertIcon aria-hidden />
              <span>
                <Mono text={`${plural(notYet, "background")} not yet published.`} /> {publishNow}
              </span>
            </p>
          )}
          {lastError && (
            <p className={cn(statusLine, "text-danger-11")} role="alert">
              <CircleXIcon aria-hidden />
              <span>
                <Mono text={`Last error ${formatClock(Date.parse(lastError.at), { timeZone })}: ${lastError.message} ${SAVED_HERE}`} />
              </span>
            </p>
          )}
          {needsPublishNow && notYet === 0 && <p className="text-caption1 text-accent">{publishNow}</p>}
        </>
      )}
      <FollowNotice notice={follow} timeZone={timeZone} />
      <PendingLinks pending={pending} save={save} />
      {notice && (
        <p className={cn(statusLine, "text-warn-11")} role="status">
          <TriangleAlertIcon aria-hidden />
          <span>{notice}</span>
        </p>
      )}
      {error && pub && lastError?.message !== error && (
        <p className={cn(statusLine, "text-danger-11")} role="alert">
          <CircleXIcon aria-hidden />
          <span>{error}</span>
        </p>
      )}
      {/* A publish that did not go through is a warning about the public link, never about the plots:
          nothing here is gated on publishing, so it must not read like a failed save. */}
      {error && !pub && (
        <p className={cn(statusLine, "text-warn-11")} role="alert">
          <TriangleAlertIcon aria-hidden />
          <span>{`Not published: ${error} ${SAVED_HERE}`}</span>
        </p>
      )}
    </section>
  );
}
