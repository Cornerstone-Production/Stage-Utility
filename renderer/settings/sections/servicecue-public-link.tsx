// servicecue-public-link.tsx — the "Public link" card, on Settings > Advanced > Public link.
//
// ServiceCue on the web: the server sends what ServiceCue shows out to a page the
// operator deployed, and volunteers open that page instead of the app. This card is
// the switch, the address it publishes to, the link to hand out, and how it is going.
//
// Four states, drawn from the approved mockups: OFF (setup fields; the switch waits
// for both), PUBLISHING (the link, QR code and what was last sent), PROBLEM (the
// same, and why the page is not being reached) and SOURCE (the page is reached, but
// Planning Center can't be read, so it gets no new rundowns). Every word of the card
// is the mockups', and the problem text says what really went wrong.
//
// One react-query read, polled while the page is open (the Automation page's own pattern
// for a live status). The answer to every write goes into the same cache entry: it is
// newer than anything read, and a poll in flight when a write starts is cancelled.

import { errorMessage } from "@main/services/errors";
import { FORM_MASK, isMask } from "@main/services/mask";
import { plural } from "@main/services/plural";
import { parsePublishUrl } from "@main/services/servicecue-publish-rules";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircleIcon } from "lucide-react";
import { useEffect, useState, type FocusEvent, type ReactNode } from "react";

import { AppLink } from "../../app/app-link";
import { appZoneOf } from "../../lib/app-zone";
import { pcoConnected, useStageState } from "../../main/use-stage-state";
import { useUpdateStatus } from "../../app/queries";
import { QrHint } from "../../components/qr-hint";
import { Button, ErrorNote, Input, Switch, confirm } from "../../components/ui";
import { SkeletonRows } from "../../components/ui/skeleton";
import { invoke } from "../../lib/api";
import { useCopyFeedback } from "../../lib/use-copy-feedback";
import { useInAppLink } from "../../lib/use-search-param";
import { docsPageUrl } from "@main/services/docs-url";
import { cn } from "../../lib/cn";
import { useFailedReads, type FailedReads } from "../../lib/use-failed-reads";
import { useNow } from "../../lib/use-now";
import { ConnectionField } from "./connection-field";
import { PUBLISH_QUERY_KEY, usePublishQuery } from "./servicecue-publish-query";
import { secretInputProps } from "@renderer/lib/mask-field";
import { tokenReason, typedTokenOf } from "./servicecue-token";
import { KeepPageUpToDate, Note, RAISED_BUTTON } from "./servicecue-deploy-section";
import { GenerateToken, MakeTokenHere, useGenerateToken, type SetupCredentials } from "./servicecue-generate-token";
import { useResyncOn } from "../../lib/use-resync-on";
import { advancedTabPath } from "./advanced-settings";
import { goneTypes } from "./pco-options";
import { byOrder } from "./servicecue-layouts-model";
import { formatAge } from "../../lib/age-label";
import { joinWithAnd } from "../../lib/join-with-and";
import type { ServiceCueConfig, ServiceCueLayout, ServiceTypeDTO } from "../../../main/types/pco.js";
import type {
  PublishProblem,
  PublishSettingsDTO,
  PublishTestResult,
} from "../../../main/types/servicecue-publish-status.js";

/** How often the card asks how it is going while the page is open. */
const POLL_MS = 5_000;

/** Where Planning Center's credentials are set. */
const INTEGRATIONS_ROUTE = "/settings/integrations";

/** The line under the setup fields that says why the switch is off; the switch is described by it. */
const TOKEN_LINE_ID = "pl-tokline";

const ADDRESS_PLACEHOLDER = "https://servicecue.your-account.workers.dev";


/** How long ago, as the card's facts say it: "8 s", "6 min", "2 h". */
export function sentAgo(ms: number): string {
  return formatAge(ms / 1000, { seconds: true });
}

/** The origin an address names, for telling an edit from a re-typing: null when it names none. */
function originOf(address: string): string | null {
  // Only to tell two addresses apart: the server decides which are allowed.
  const parsed = parsePublishUrl(address, true);
  return parsed.ok ? parsed.origin : null;
}

const KEEPS_SHOWING = " Until then the public page keeps showing the rundown it last got, with a note saying how old it is.";

/** A sentence ends in a full stop, whatever the server's own words did. */
function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/** The problems whose fix is in the connection fields, which the card opens for them. */
const FIXED_BELOW: ReadonlySet<PublishProblem["kind"]> = new Set(["auth", "config", "redirect", "rejected", "unreachable"]);

/**
 * Why the page is not being reached, in the card's voice.
 *
 * The token text is the mockup's, word for word. The others say the same kind of
 * thing about their own cause: who answered, what it means, what to do.
 */
export function ProblemText({ problem }: { problem: PublishProblem }): ReactNode {
  const status = <b className="font-semibold">{problem.status}</b>;
  switch (problem.kind) {
    case "auth":
      return (
        <>
          Cloudflare answered {status}: the publishing token doesn't match the one set on the page. Enter it again below.
          {KEEPS_SHOWING}
        </>
      );
    case "blocked":
      return (
        <>
          Cloudflare answered {status}: a rule on the account blocked this server. Check the firewall and access rules for the page's
          address, then save the connection again.{KEEPS_SHOWING}
        </>
      );
    case "limited":
      return (
        <>
          Cloudflare answered {status}: the page is being asked too often. This server keeps trying, a little less often each time.
          {KEEPS_SHOWING}
        </>
      );
    case "no-token":
      // The page answers 503 to EVERY request, a correct token included, while its own token is
      // missing or under 32 characters: the commonest 503 there is, and the operator's to fix.
      return (
        <>
          The page answered {status}: it has no token set, or one under 32 characters. Set it on the page, as the setup guide shows.
          This server keeps trying, a little less often each time.{KEEPS_SHOWING}
        </>
      );
    case "server":
      return (
        <>
          Cloudflare answered {status}: the page had a problem of its own. This server keeps trying, a little less often each
          time.{KEEPS_SHOWING}
        </>
      );
    case "rejected":
      return (
        <>
          The address answered {status}, which isn't what the ServiceCue page says. Check the address below.{KEEPS_SHOWING}
        </>
      );
    case "redirect":
      return (
        <>
          The address answered with a redirect, and a redirect is never followed. Use the address the page was deployed at,
          below.{KEEPS_SHOWING}
        </>
      );
    case "unreachable":
      return (
        <>
          This server couldn't reach the page: {sentence(problem.message)} Check the address below, and that this server can get to
          the internet.{KEEPS_SHOWING}
        </>
      );
    case "intercepted":
      // The server's sentence names the host and who can fix it; Node's own words are only in the log.
      return (
        <>
          {sentence(problem.message)}
          {KEEPS_SHOWING}
        </>
      );
    case "protocol":
    case "config":
      // Said by the server in full, and nothing has been sent for it to keep showing.
      return <>{problem.message}</>;
  }
}

/** A failed connection test as the problem it names, for the same sentence. */
function problemOfTest(t: Extract<PublishTestResult, { ok: false }>): PublishProblem {
  return { kind: t.kind, ...(t.status !== undefined ? { status: t.status } : {}), message: t.message };
}

const pill = {
  off: { word: "Off", tone: "bg-fill text-fg-muted" },
  publishing: { word: "Publishing", tone: "bg-ok-9/12 text-ok-11" },
  problem: { word: "Not reaching the page", tone: "bg-warn-9/12 text-warn-11" },
  source: { word: "Can't read Planning Center", tone: "bg-warn-9/12 text-warn-11" },
} as const;

const DIFFERENT_ADDRESS_NEEDS_TOKEN = "A different address needs its token: paste it again.";

type PillKey = keyof typeof pill;

function viewOf(dto: PublishSettingsDTO | undefined): PillKey {
  if (!dto?.enabled) return "off";
  if (dto.status.state === "problem" && dto.status.lastError) return "problem";
  return dto.status.sourceProblem ? "source" : "publishing";
}

/**
 * The card's state in its pill's word, for a summary drawn while the card is shut.
 * Polled like the card, so a shut row still says when publishing stops reaching the page.
 */
export function usePublishSummary(pollMs = POLL_MS): string {
  const { data, error } = usePublishQuery(pollMs);
  // Said on /log as the card says it (one line per streak), not only as "Couldn't load".
  useReadFailure(useFailedReads<"publish">("servicecue"), "publish", "the ServiceCue public link status", error);
  if (data) return pill[viewOf(data)].word;
  return error ? "Couldn't load" : "Loading…";
}

/** Where the card lives. */
export const PUBLIC_LINK_PATH = advancedTabPath("public-link");

function useReadFailure<K extends string>({ fail, clear }: FailedReads<K>, which: K, what: string, error: unknown): void {
  useEffect(() => {
    if (error) fail(which, what, error);
    else clear(which);
  }, [error, fail, clear, which, what]);
}

/**
 * What the card says the public sees, read where the ServiceCue layouts page keeps it: the
 * landing page's service types (named by Planning Center, so only once it is connected), the
 * layouts, and the app's zone for the page's deploy time. A read that fails is logged under
 * the card's tag and reported in `failed`, so the card says so instead of drawing an empty list.
 */
export function usePublishScope(): {
  typeNames: string[];
  goneTypeNames: string[];
  /** The landing page's types, or their names, have not been answered yet. */
  typesLoading: boolean;
  layoutNames: string[];
  timeZone: string | undefined;
  failed: ScopeFailed;
} {
  const stage = useStageState();
  const pcoConfigured = pcoConnected(stage.state, stage.error);
  const reads = useFailedReads<"layouts" | "config" | "types">("servicecue");
  const layouts = useQuery({ queryKey: ["servicecue:listLayouts"], queryFn: () => invoke<ServiceCueLayout[]>("servicecue:listLayouts") });
  const config = useQuery({ queryKey: ["servicecue:getConfig"], queryFn: () => invoke<ServiceCueConfig>("servicecue:getConfig") });
  const types = useQuery({
    queryKey: ["stage:listServiceTypes"],
    queryFn: () => invoke<ServiceTypeDTO[]>("stage:listServiceTypes"),
    enabled: pcoConfigured === true,
  });
  useReadFailure(reads, "layouts", "the layouts the public link lists", layouts.error);
  useReadFailure(reads, "config", "the service types the public link lists", config.error);
  useReadFailure(reads, "types", "the service type names the public link lists", types.error);
  const shown = new Set(config.data?.serviceTypeIds ?? []);
  return {
    typeNames: (types.data ?? []).filter((t) => shown.has(t.id)).map((t) => t.name),
    goneTypeNames: goneTypes([...shown], types.error ? null : (types.data ?? null)).map((t) => t.name),
    // A switched-off query stays pending, so it is waited for only while Planning Center is or may be connected.
    typesLoading: (config.isPending && !config.error) || (pcoConfigured !== false && types.isPending && !types.error),
    layoutNames: byOrder(layouts.data ?? []).map((l) => l.name),
    timeZone: appZoneOf(stage.state),
    failed: { layouts: !!layouts.error, types: !!config.error || !!types.error },
  };
}

/** Which of the lists "what the public sees" draws could not be read. */
export interface ScopeFailed {
  layouts: boolean;
  types: boolean;
}

/** The card as Settings > Advanced draws it, with what it publishes loaded alongside. */
export function PublicLinkPanel() {
  return <PublicLinkCard {...usePublishScope()} embedded />;
}

/**
 * One line on the ServiceCue layouts page: the card's state, and the way to the card. A real
 * link that opens in a new tab like any other; inside the app's router a plain click navigates
 * without a reload (null outside a router, where the tests render the page bare).
 */
export function PublicLinkStatusRow() {
  const word = usePublishSummary();
  return (
    <div className="flex min-h-11 items-center gap-2 rounded-[10px] border border-line bg-surface px-3 py-2 text-footnote">
      <span className="whitespace-nowrap font-semibold text-fg">Public link</span>
      <span className="min-w-0 flex-1 truncate text-fg-muted">· {word}</span>
      <SettingsInAdvancedLink />
    </div>
  );
}

/** "Settings in Advanced": the way to the Public link tab, for whoever sends the operator there. */
export function SettingsInAdvancedLink({ children = "Settings in Advanced" }: { children?: ReactNode }) {
  const go = useInAppLink();
  return (
    <a
      href={PUBLIC_LINK_PATH}
      onClick={(e) => go(e, { to: PUBLIC_LINK_PATH })}
      className="whitespace-nowrap rounded-sm text-accent underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
    >
      {children}
    </a>
  );
}

/** The card on a page of its own, and inside a row that already frames and titles it. */
const CARD_LOOK = {
  failed: "mb-5",
  card: "mb-5 flex flex-col gap-3 rounded-xl border border-line-strong bg-surface px-[18px] py-4",
  title: "text-subheadline font-semibold text-fg",
};
const EMBEDDED_LOOK = { failed: undefined, card: "flex flex-col gap-3", title: "sr-only" };

export function PublicLinkCard({
  typeNames,
  goneTypeNames = [],
  typesLoading = false,
  layoutNames,
  timeZone,
  failed: scopeFailed,
  pollMs = POLL_MS,
  embedded = false,
}: {
  typeNames: string[];
  /** Ticked landing page types Planning Center no longer lists, marked as such (goneTypes). */
  goneTypeNames?: string[];
  /** The types are still being read: "No service types yet" is not true of a list that has not answered. */
  typesLoading?: boolean;
  layoutNames: string[];
  /** The app's zone, which the page's deploy time is written in. The browser's own when the app's is not known yet. */
  timeZone?: string;
  /** Lists that could not be read: the summary says so where it would have drawn them. */
  failed?: ScopeFailed;
  /** How often it asks how it is going. A seam for the test that watches it change. */
  pollMs?: number;
  /** Inside a row that already says "Public link" and draws the border: no card frame
   *  and no visible title of its own. */
  embedded?: boolean;
}) {
  const queryClient = useQueryClient();
  const generation = useGenerateToken({
    quiet: () => queryClient.cancelQueries({ queryKey: PUBLISH_QUERY_KEY }),
    adopt,
    // Read at the press, from this render's settings: a token saved for the address in the field would be replaced.
    confirmFirst: () => tokenStored && sameAddress,
  });
  // While a token is being made, every second: often enough to follow its steps.
  const { data: dto, error: readError, dataUpdatedAt } = usePublishQuery(generation.state.phase === "working" ? 1_000 : pollMs);
  const look = embedded ? EMBEDDED_LOOK : CARD_LOOK;
  const branch = useUpdateStatus().data?.branch ?? null;
  // The clock now. The age is read off the SERVER's stamps and the browser's own time
  // since the answer arrived, so a browser whose clock is wrong still says how long ago.
  const clock = useNow(1_000, Date.now);
  // What the operator has typed. null follows the server, so a value read back is
  // what shows until something is typed over it.
  const [addrDraft, setAddrDraft] = useState<string | null>(null);
  const [tokDraft, setTokDraft] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<ReactNode>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [dropped, setDropped] = useState<string | null>(null);
  /** The last write moved the page and took the Cloudflare credentials with it. */
  const [deployRemoved, setDeployRemoved] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  // null follows the problem: open when the fix is in these fields, shut otherwise.
  const [connOpen, setConnOpen] = useState<boolean | null>(null);
  // Once the update has needed the operator the section stays in view: fixing it must not make the answer disappear.
  const [deployShown, setDeployShown] = useState(false);
  /** Setup's "Or make one here" is open. */
  const [makeOpen, setMakeOpen] = useState(false);
  const reads = useFailedReads<"publish">("servicecue");
  const { failed } = reads;
  useReadFailure(reads, "publish", "the ServiceCue public link settings", readError);

  // What the last press came to belongs to the card it was made on (setup's, or publishing's) and, once publishing,
  // to the Cloudflare connection it was made with. Setup saves its connection as part of the press.
  const publishing = dto?.enabled === true;
  useResyncOn([publishing, publishing && isMask(dto?.deploy?.token)], generation.reset);

  // The label says it landed; a copy that did not is said out loud and on /log.
  const { state: copyState, copy: copyLink } = useCopyFeedback({ fail: "Couldn't copy the link — select it and copy it by hand", tag: "servicecue" });
  const copied = copyState === "copied";

  if (failed.has("publish") && !dto) {
    return (
      <section aria-labelledby="pub-title" className={look.failed}>
        <h2 id="pub-title" className="sr-only">Public link</h2>
        <ErrorNote>Couldn't load the public link settings.</ErrorNote>
      </section>
    );
  }

  const status = dto?.status ?? null;
  // A new token the page holds and this server does not stops publishing at once, before any send finds out.
  const stopped = generation.stopped;
  const view = dto?.enabled && stopped ? "problem" : viewOf(dto);
  const tokenStored = isMask(dto?.token);
  const addr = addrDraft ?? dto?.url ?? "";
  const tok = tokDraft ?? (tokenStored ? FORM_MASK : "");
  const typedToken = typedTokenOf(tokDraft);
  // A token typed here is checked as it is typed, by the rule the server holds it to, so the switch
  // never turns on for one the server refuses; a stored token (the mask) was checked when it was saved.
  const reason = typedToken !== null ? tokenReason(typedToken) : null;
  /** The address typed is the one saved: what is stored for it (token, Cloudflare connection) is its own. */
  const sameAddress = originOf(addr) === originOf(dto?.url ?? "");
  // The server keeps a saved token for the address it was saved for only, so a stored one counts when the address is unchanged.
  const canEnable = addr.trim() !== "" && ((typedToken !== null && reason === null) || (tokDraft === null && tokenStored && sameAddress));
  const needsTokenAgain = tokDraft === null && tokenStored && !sameAddress && addr.trim() !== "";
  const link = dto?.url ? `${dto.url}/servicecue` : "";
  // `now` and `lastSentAt` are the server's; what has passed since the answer came is the browser's own.
  const ageMs = status?.lastSentAt != null ? status.now - status.lastSentAt + Math.max(0, clock - dataUpdatedAt) : null;
  // A failed update, or a build with no page to deploy, is fixed (or at least explained) in the section that is in here.
  const deployNeedsYou = dto?.deploy?.state === "failed" || dto?.deploy?.state === "no-bundle";
  if (deployNeedsYou && !deployShown) setDeployShown(true);
  const connShown = connOpen ?? ((view === "problem" && !!status?.lastError && FIXED_BELOW.has(status.lastError.kind)) || deployShown);

  /**
   * An answer from a write: newer than any read, so it replaces what was read, and the drafts it settled are dropped.
   * A poll that began during the write carries the copy from before it, so it is cancelled first, and awaited:
   * a cancel that comes after the set puts the old copy back.
   */
  async function adopt(next: PublishSettingsDTO) {
    await queryClient.cancelQueries({ queryKey: PUBLISH_QUERY_KEY });
    queryClient.setQueryData(PUBLISH_QUERY_KEY, next);
    setAddrDraft(null);
    setTokDraft(null);
    setDropped(next.dropped && !next.dropped.ok ? next.dropped.message : null);
    setDeployRemoved(next.deployRemoved === true);
  }

  /**
   * The Cloudflare credentials are saved for the page's address and go when it changes, and only Cloudflare can make
   * the token again: asked first. False leaves the address as it was.
   */
  async function movingIsOk(url: string): Promise<boolean> {
    if (!dto || !isMask(dto.deploy?.token) || originOf(url) === originOf(dto.url)) return true;
    setWorking(true);
    const yes = await confirm({
      title: "Remove the Cloudflare connection?",
      message: `The Cloudflare account ID and API token are saved for ${dto.url}, and are removed from this server when the address changes. To keep the new page up to date from here you will need a new token from Cloudflare.`,
      confirmLabel: "Change the address",
      cancelLabel: "Keep the address",
      destructive: true,
    });
    setWorking(false);
    if (!yes) setAddrDraft(null);
    return yes;
  }

  async function write(action: () => Promise<void>) {
    setWorking(true);
    setHint(null);
    setNotice(null);
    setDropped(null);
    setDeployRemoved(false);
    // A poll that lands in the middle of a write would put back what the write is changing.
    await queryClient.cancelQueries({ queryKey: PUBLISH_QUERY_KEY });
    try {
      await action();
    } catch (err) {
      // Shown to the operator, in the place the problem text goes: a write that
      // failed is not a switch that quietly stayed where it was.
      setNotice(errorMessage(err));
    } finally {
      setWorking(false);
    }
  }

  async function turnOn() {
    if (!(await movingIsOk(addr.trim()))) return;
    return write(async () => {
      const url = addr.trim();
      const credentials = { url, ...(typedToken !== null ? { token: typedToken } : {}) };
      // The page is asked first, so a wrong address or token is said at the switch and
      // the card never claims to be publishing to nothing.
      const test = await invoke<PublishTestResult>("servicecue:testPublish", credentials);
      if (!test.ok) {
        setNotice(<ProblemText problem={problemOfTest(test)} />);
        return;
      }
      await adopt(await invoke<PublishSettingsDTO>("servicecue:setPublish", { ...credentials, enabled: true }));
    });
  }

  function turnOff() {
    return write(async () => adopt(await invoke<PublishSettingsDTO>("servicecue:setPublish", { enabled: false })));
  }

  /** The two fields in "Cloudflare connection", saved when the operator leaves one. */
  async function saveConnection() {
    if (!dto || working) return;
    const changed = originOf(addr) !== originOf(dto.url);
    if (!changed && typedToken === null) return;
    // An address that was set and is now emptied needs no token: the server takes it as it is, and removes the saved
    // token and switches publishing off with it.
    const empty = addr.trim() === "";
    const cleared = changed && empty;
    if (changed && typedToken === null && !cleared) {
      // The server would refuse it, and says so; this says it before anything is sent.
      setHint(DIFFERENT_ADDRESS_NEEDS_TOKEN);
      return;
    }
    if (empty && !changed) {
      // A token with no address to be saved for: the server would refuse it. Kept in its field for the address to join,
      // and said here rather than sent.
      setHint("Enter the page address with the token: a token is saved for one address.");
      return;
    }
    if (changed && !(await movingIsOk(addr))) return;
    await write(async () =>
      await adopt(await invoke<PublishSettingsDTO>("servicecue:setPublish", { ...(changed ? { url: addr.trim() } : {}), ...(typedToken !== null && !cleared ? { token: typedToken } : {}) })),
    );
  }

  /**
   * Setup's Generate token: the address, then the Cloudflare credentials, are saved first, each refusal said in the
   * block like the generate's own.
   */
  async function generateHere(credentials: SetupCredentials) {
    // A new address leaves the old one's token and Cloudflare connection behind: asked as any change of address is.
    if (!sameAddress && !(await movingIsOk(addr.trim()))) return;
    void generation.run(async () => {
      await adopt(await invoke<PublishSettingsDTO>("servicecue:setPublish", { url: addr.trim() }));
      if (credentials) await adopt(await invoke<PublishSettingsDTO>("servicecue:setDeployCredentials", credentials));
    });
  }

  const madeHere = view === "off" && generation.state.phase === "done";
  /** Setup's "Make the token from this server": opened, or kept after the token it made. */
  const makeShown = makeOpen || madeHere;

  // Under the token field, where the eye is while typing; the switch points at it. Until both
  // fields are filled it is the hint; then the token's own state, said before the flip. The
  // setup guide stays beside it whichever is showing.
  const tokenLine =
    view === "off" ? (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {madeHere ? (
          <span id={TOKEN_LINE_ID} className="text-caption1 text-ok-11">
            Saved. The page takes it.
          </span>
        ) : needsTokenAgain ? (
          <span id={TOKEN_LINE_ID} className="text-caption1 text-warn-11">
            {DIFFERENT_ADDRESS_NEEDS_TOKEN}
          </span>
        ) : addr.trim() !== "" && typedToken !== null ? (
          <span id={TOKEN_LINE_ID} className={cn("text-caption1", reason ? "text-warn-11" : "text-ok-11")}>
            {reason ?? "The token is long enough."}
          </span>
        ) : (
          <span id={TOKEN_LINE_ID} className="text-caption1 text-fg-muted">
            The switch turns on once both are filled in. Setting up the page takes one command; the guide walks through it.
          </span>
        )}
        <Button asChild variant="transparent" size="small" className="px-1 text-accent">
          <a href={docsPageUrl("ops/servicecue-on-the-web", branch)} target="_blank" rel="noreferrer">
            Setup guide
          </a>
        </Button>
        {!makeShown && (
          <Button variant="transparent" size="small" className="px-1 text-accent" aria-expanded={false} onClick={() => setMakeOpen(true)}>
            Or make one here
          </Button>
        )}
      </div>
    ) : null;

  const generate = (
    <GenerateToken
      setup={false}
      ready={isMask(dto?.deploy?.token)}
      state={generation.state}
      progress={dto?.generating ?? null}
      timeZone={timeZone}
      onGenerate={() => void generation.run()}
    />
  );

  const fields = (
    <ConnectionFields
      setup={view === "off"}
      below={tokenLine ?? generate}
      addr={addr}
      tok={tok}
      disabled={working || generation.state.phase === "working"}
      hint={hint}
      onAddr={setAddrDraft}
      onTok={setTokDraft}
      // Emptied and left: the stored token is still there, so the field shows it again. Clearing the address is what removes it.
      onTokBlank={() => setTokDraft(null)}
      onLeave={() => void saveConnection()}
    />
  );

  return (
    <section
      aria-labelledby="pub-title"
      data-state={dto ? view : "loading"}
      className={look.card}
    >
      <h2 id="pub-title" className={look.title}>Public link</h2>

      {/* Said before the switch, in every state: the risk does not end when it is on. The
          docs carried it alone until now, and it is the one fact a church needs before a
          pastoral note is in a plan. */}
      <div className="flex items-start gap-2 rounded-lg border border-warn-11/35 bg-warn-11/10 px-3 py-[9px] text-[12.5px] leading-[17px] text-fg">
        <AlertCircleIcon className="mt-px size-4 shrink-0 text-warn-11" aria-hidden="true" />
        <span>Every note on these plans is public to anyone with the link.</span>
      </div>

      <div className="flex items-center justify-between gap-2.5">
        {dto ? (
          <span className={cn("inline-flex items-center gap-1.5 rounded-full px-[9px] py-0.5 text-caption1 font-medium", pill[view].tone)}>
            <span aria-hidden="true" className="size-[7px] rounded-full bg-current" />
            {pill[view].word}
          </span>
        ) : (
          <span />
        )}
        <Switch
          aria-label="Publish ServiceCue to the web"
          aria-describedby={view === "off" ? TOKEN_LINE_ID : undefined}
          checked={view !== "off"}
          disabled={!dto || working || (view === "off" && !canEnable)}
          onCheckedChange={(on) => void (on ? turnOn() : turnOff())}
        />
      </div>

      <p className="max-w-[72ch] text-footnote text-fg-muted">
        Anyone with the link sees ServiceCue as it is here: every service type on the landing page, every layout, the live item and
        countdown. No login. Editing stays in the building.
      </p>

      {!dto && <SkeletonRows rows={2} />}

      {dto && view !== "off" && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-[1_1_320px] rounded-lg border border-line bg-field px-2.5 py-1.5 font-mono text-caption1 text-fg [overflow-wrap:anywhere]">
              {link}
            </span>
            <Button
              variant="filled"
              size="small"
              className={RAISED_BUTTON}
              onClick={() => void copyLink(link)}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
            <Button variant="filled" size="small" className={RAISED_BUTTON} aria-expanded={qrOpen} onClick={() => setQrOpen((o) => !o)}>
              QR code
            </Button>
          </div>
          {qrOpen && (
            <div className="flex items-center gap-3.5 rounded-[10px] border border-line bg-surface-raised p-3">
              <QrHint url={link} solid sizeCss="120px" />
              <small className="max-w-[40ch] text-caption1 text-fg-muted">
                Print it for the green room or the band area. Volunteers scan once and keep the bookmark. The links work exactly
                like they do here: <code>/servicecue/weekend/audio</code>, <code>?plan=</code>, text size.
              </small>
            </div>
          )}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption1 text-fg-muted">
            {ageMs === null ? (
              <span>Sending the first copy</span>
            ) : (
              <span>
                Last sent <Fact>{sentAgo(ageMs)}</Fact> ago
              </span>
            )}
            <Count n={status?.counts.types ?? 0} one="service type" />
            <Count n={status?.counts.plans ?? 0} one="plan" after=" in the next 60 days" />
            <Count n={status?.counts.layouts ?? 0} one="layout" />
          </div>
        </div>
      )}

      {/* Not beside a stopped generate, whose own note under the token field says more. */}
      {dto && view === "problem" && status?.lastError && !stopped && (
        <Note>
          <ProblemText problem={status.lastError} />
        </Note>
      )}

      {/* After the page problem, which keeps the pill: fixing that alone would still leave the rundowns missing. */}
      {dto && status?.sourceProblem && (
        <Note>
          Publishing, but Planning Center can't be read: {sentence(status.sourceProblem.message)} The public page keeps what it
          last received.{" "}
          <AppLink to={INTEGRATIONS_ROUTE} className="font-semibold underline underline-offset-2">
            Open Integrations
          </AppLink>
        </Note>
      )}

      {/* Only the operator unticks one: it is their saved choice. */}
      {dto && view !== "off" && goneTypeNames.length > 0 && (
        <Note>
          Ticked on the landing page: {joinWithAnd(goneTypeNames)}. The public page doesn't list {goneTypeNames.length === 1 ? "it" : "them"}.{" "}
          <AppLink to="/servicecue/presets" hash="landing" className="font-semibold underline underline-offset-2">
            Untick under Landing page
          </AppLink>
        </Note>
      )}

      {dto && deployRemoved && (
        <Note>
          The Cloudflare account ID and API token went with the old address, so the page is no longer kept up to date from here. To
          turn that on again, make a new token in Cloudflare and enter it under Keep the page up to date.
        </Note>
      )}

      {dto && dropped && (
        <Note>
          {view === "off" ? "Publishing is off" : "The address changed"}, but the page didn't answer, so it may still show the last
          rundown it was sent. {dropped}
        </Note>
      )}

      {dto && view === "off" && (
        <div className="flex flex-col gap-2.5">
          {notice && <Note>{notice}</Note>}
          {fields}
          {makeShown && (
            <MakeTokenHere
              // The Cloudflare connection saved is the saved address's: a new address needs its own typed.
              deploy={sameAddress ? dto.deploy : undefined}
              guideHref={`${docsPageUrl("ops/servicecue-on-the-web", branch)}#keeping-it-up-to-date`}
              state={generation.state}
              progress={dto.generating ?? null}
              timeZone={timeZone}
              onGenerate={(credentials) => void generateHere(credentials)}
              onClose={() => setMakeOpen(false)}
            />
          )}
        </div>
      )}

      {dto && view !== "off" && (
        <div className="flex flex-col gap-1.5 border-t border-line pt-2.5">
          {notice && <Note>{notice}</Note>}
          <div className="text-caption2 font-semibold uppercase tracking-wider text-fg-subtle">What the public sees</div>
          <ul className="flex list-disc flex-col gap-[3px] pl-[18px] text-footnote">
            {scopeFailed?.types ? (
              <li className="list-none"><ErrorNote>Couldn't load the service types, so this list is incomplete.</ErrorNote></li>
            ) : (
              <li>
                {typeNames.length > 0 ? typeNames.join(", ") : typesLoading ? "Loading service types…" : "No service types yet"}{" "}
                <span className="text-fg-muted">· follows Landing page</span>
              </li>
            )}
            {scopeFailed?.layouts ? (
              <li className="list-none"><ErrorNote>Couldn't load the layouts, so this list is incomplete.</ErrorNote></li>
            ) : (
              <li>
                {[...layoutNames, "All columns"].join(", ")} <span className="text-fg-muted">· every ServiceCue layout</span>
              </li>
            )}
            <li>
              The live item, countdown and clock <span className="text-fg-muted">· as they change</span>
            </li>
          </ul>
          <div className="flex items-center gap-1.5">
            <Button
              variant="transparent"
              size="small"
              className="px-1 text-accent"
              aria-expanded={connShown}
              onClick={() => setConnOpen(!connShown)}
            >
              Cloudflare connection
            </Button>
          </div>
          {/* Not drawn at all while closed, so a closed disclosure holds nothing to tab to or to find. */}
          {connShown && fields}
          {connShown && dto.deploy && (
            <KeepPageUpToDate
              deploy={dto.deploy}
              zone={timeZone}
              clock={clock}
              readAt={dataUpdatedAt}
              guideHref={`${docsPageUrl("ops/servicecue-on-the-web", branch)}#keeping-it-up-to-date`}
              cache={{
                quiet: () => queryClient.cancelQueries({ queryKey: PUBLISH_QUERY_KEY }),
                setSettings: async (next) => {
                  await queryClient.cancelQueries({ queryKey: PUBLISH_QUERY_KEY });
                  queryClient.setQueryData(PUBLISH_QUERY_KEY, next);
                },
                setDeploy: async (deploy) => {
                  await queryClient.cancelQueries({ queryKey: PUBLISH_QUERY_KEY });
                  queryClient.setQueryData<PublishSettingsDTO>(PUBLISH_QUERY_KEY, (old) => (old ? { ...old, deploy } : old));
                },
              }}
            />
          )}
        </div>
      )}
    </section>
  );
}

/** A count with its unit as the facts line says it: the number in bold, `after` as plain text. */
function Count({ n, one, after = "" }: { n: number; one: string; after?: string }) {
  return (
    <span>
      <Fact>{n}</Fact> {plural(n, one).replace(/^\d+ /, "")}
      {after}
    </span>
  );
}

function Fact({ children }: { children: ReactNode }) {
  return <b className="font-medium tabular-nums text-fg">{children}</b>;
}

/**
 * The address and the token. In setup they carry their hints and are read when the switch is
 * thrown; behind "Cloudflare connection" they save themselves when one is left.
 */
function ConnectionFields({
  setup,
  addr,
  tok,
  disabled,
  hint,
  below,
  onAddr,
  onTok,
  onTokBlank,
  onLeave,
}: {
  setup: boolean;
  /** Under the token field, in its own column. */
  below?: ReactNode;
  addr: string;
  tok: string;
  disabled: boolean;
  hint: string | null;
  onAddr: (v: string) => void;
  onTok: (v: string) => void;
  /** The token field was left empty. */
  onTokBlank: () => void;
  onLeave: () => void;
}) {
  // Moving from one field to the other is not leaving them: a save would disable both before focus lands, and a new
  // address would be told it needs its token on the way to the token field.
  const leave = setup
    ? undefined
    : (e: FocusEvent<HTMLInputElement>) => {
        const next = e.relatedTarget;
        if (next instanceof HTMLElement && (next.id === "pl-addr2" || next.id === "pl-tok2")) return;
        onLeave();
      };
  return (
    <div className="flex flex-col gap-2.5">
      <ConnectionField label="Page address" hint={setup ? "Your Cloudflare Worker" : undefined} id={setup ? "pl-addr" : "pl-addr2"}>
        <Input
          id={setup ? "pl-addr" : "pl-addr2"}
          className="font-mono"
          placeholder={ADDRESS_PLACEHOLDER}
          value={addr}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onAddr(e.target.value)}
          onBlur={leave}
        />
      </ConnectionField>
      <ConnectionField label="Publishing token" hint={setup ? "The same one set on the page" : undefined} id={setup ? "pl-tok" : "pl-tok2"}>
        <div className="flex min-w-0 flex-col gap-1.5">
          <Input
            id={setup ? "pl-tok" : "pl-tok2"}
            className="font-mono"
            type="password"
            // A stored token is the mask: shown as the placeholder of an empty field.
            {...secretInputProps(tok, "Paste the token", onTok)}
            disabled={disabled}
            autoComplete="new-password"
            onChange={(e) => onTok(e.target.value)}
            onBlur={(e) => {
              if (tok.trim() === "") onTokBlank();
              leave?.(e);
            }}
          />
          {below}
        </div>
      </ConnectionField>
      {hint && !setup && <p className="text-caption2 text-warn-11">{hint}</p>}
    </div>
  );
}
