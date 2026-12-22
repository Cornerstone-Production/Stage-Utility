// servicecue-deploy-section.tsx — "Keep the page up to date", inside the Public link card's
// "Cloudflare connection".
//
// The server can put its own copy of the public page on Cloudflare after each update. This is
// where it is given the account and a token, shown how that is going, and asked to do it now.
// There is no switch: a token turns updating on and clearing it turns it off, as the route does.
//
// Drawn from the approved mockup. The status line is where the mockup puts it, a coloured dot and
// its words, then the button, then a detail line. The mockup's five states are the card's own
// wording, in the same voice; the states it did not draw (no copy of the page, other build, not
// yet read) are written the same way from what the server reports.
//
// The status comes down with the card's own read of the publish settings, which the card polls:
// nothing here asks for it again, so "updating" becomes "current" without a reload.

import { errorMessage } from "@main/services/errors";
import { dayUnlessToday, isValidTimeZone } from "@main/services/app-timezone";
import { FORM_MASK, isMask } from "@main/services/mask";
import { plural } from "@main/services/plural";
import { useState, type FocusEvent, type ReactNode } from "react";

import { ErrorNote, Input, confirm } from "../../components/ui";
import { ConnectionField } from "./connection-field";
import { GuardedButton } from "./guarded-button";
import { secretInputProps } from "@renderer/lib/mask-field";
import { typedTokenOf } from "./servicecue-token";
import { useResyncOn } from "../../lib/use-resync-on";
import { invoke, isTimeoutError, type ApiError } from "../../lib/api";
import { cn } from "../../lib/cn";
import { displayTimeZone, formatClock } from "../../lib/clock-format";
import type { DeployStatus, PublishSettingsDTO } from "../../../main/types/servicecue-publish-status.js";

type Tone = "ok" | "busy" | "warn" | "bad" | "quiet";

/** The two credential fields, which are saved together. */
const ACCOUNT_FIELD = "pl-cf-acct";
const TOKEN_FIELD = "pl-cf-tok";

const TONE: Record<Tone, { text: string; dot: string }> = {
  ok: { text: "text-ok-11", dot: "bg-ok-9" },
  busy: { text: "text-accent", dot: "bg-accent" },
  warn: { text: "text-warn-11", dot: "bg-warn-9" },
  bad: { text: "text-danger-11", dot: "bg-danger-9" },
  quiet: { text: "text-fg-muted", dot: "bg-fg-subtle" },
};

/** How long from now, as the card's facts say it: "20 s", "6 min", "2 h". Rounded up: it is never "0 s" while it is still to come. */
function inHowLong(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.ceil(m / 60)} h`;
}

/** Three letters each, fixed: a locale's own short month is "Sept" in some and "Sep." in others. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * A time in the app's zone, as the mockup writes it: "21 Oct, 8:14 AM". The one place the zone is
 * resolved: a zone that is missing or that Intl does not know is the app's.
 */
function deployedAt(at: number, zone: string | undefined): string {
  const timeZone = zone && isValidTimeZone(zone) ? zone : displayTimeZone();
  const parts = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "numeric", timeZone }).formatToParts(at);
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return `${num("day")} ${MONTHS[num("month") - 1]}, ${formatClock(at, { timeZone })}`;
}

/** What Cloudflare said, without the stop it ended with, so it can sit inside a sentence of ours. */
export function bare(text: string): string {
  return text.trim().replace(/[.!?]+$/, "");
}

/** Where a Cloudflare failure was, as the cards name it: "(set the secret, Cloudflare code 10000)". */
export function stepAndCode(e: { step: string; code: number | null }): string {
  return `(${e.step}${e.code != null ? `, Cloudflare code ${e.code}` : ""})`;
}

/** The mockups' bordered button on the raised surface, which `filled` alone does not draw. */
export const RAISED_BUTTON = "border border-line-strong bg-surface-raised hover:bg-fill-hover";

/** The cards' one note: a problem, a refusal, a write that failed. `danger` for one that stopped publishing. */
export function Note({ children, tone = "warn" }: { children: ReactNode; tone?: "warn" | "danger" }) {
  return (
    <ErrorNote
      className={cn("rounded-[9px] border-transparent px-3 py-[9px] text-caption1", tone === "danger" ? "bg-danger-9/12 text-danger-11" : "bg-warn-9/12 text-warn-11")}
    >
      {children}
    </ErrorNote>
  );
}

/**
 * The Cloudflare account ID and API token as typed over what is stored: null follows the server, and a save
 * (anything that changes what is stored) lets go of what was typed, so a token is pasted again on purpose.
 */
export function useCredentialDrafts(deploy: DeployStatus | undefined) {
  const [acctDraft, setAcctDraft] = useState<string | null>(null);
  const [tokDraft, setTokDraft] = useState<string | null>(null);
  const forget = () => {
    setAcctDraft(null);
    setTokDraft(null);
  };
  useResyncOn([deploy?.accountId, deploy?.token], forget);
  const stored = isMask(deploy?.token);
  const savedAccount = deploy?.accountId ?? "";
  return {
    acctDraft,
    tokDraft,
    setAcctDraft,
    setTokDraft,
    forget,
    stored,
    savedAccount,
    acct: acctDraft ?? savedAccount,
    tok: tokDraft ?? (stored ? FORM_MASK : ""),
    typedToken: typedTokenOf(tokDraft),
  };
}

const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-caption2">{children}</code>;

interface DeployLine {
  tone: Tone;
  text: ReactNode;
  detail: ReactNode;
}

/**
 * What the status line and its detail say, for a state. `elapsedMs` is how long ago the answer was
 * read, so a retry time the server stamped is counted from its own clock and not the browser's.
 */
/** When the service window closes, in the operator's clock format and the app's zone, with its day when that is not today: "1:15 PM Sunday". */
function closesAt(at: number, nowMs: number, timeZone: string | undefined): string {
  const day = dayUnlessToday(at, nowMs, timeZone);
  return `${formatClock(at, { timeZone })}${day ? ` ${day}` : ""}`;
}

function deployLine(d: DeployStatus, zone: string | undefined, elapsedMs: number): DeployLine {
  const build = d.page?.build ?? d.bundle?.build ?? "unknown";
  switch (d.state) {
    case "off":
      return {
        tone: "quiet",
        text: (
          <>
            Not updating: with no API token, the page stays on the build it has until someone runs <Code>npm run servicecue:deploy</Code>{" "}
            from a computer.
          </>
        ),
        detail: null,
      };
    case "unchecked":
      return {
        tone: "quiet",
        text: "Updating is on. The page's build has not been read yet.",
        detail: "It is read once publishing reaches the page, and again every few minutes.",
      };
    case "current": {
      const version = d.page?.version ?? d.bundle?.version;
      return {
        tone: "ok",
        text: (
          <>
            Up to date: build {build}
            {version ? ` (${version})` : ""}
            {d.page?.at != null ? `, deployed ${deployedAt(d.page.at, zone)}` : ""}
          </>
        ),
        detail: null,
      };
    }
    case "updating":
      return {
        tone: "busy",
        text: d.files ? `Updating the page… ${plural(d.files.uploaded, "file")} to upload, ${d.files.held} already on Cloudflare` : "Updating the page…",
        detail: null,
      };
    case "waiting":
      // The status says which: a live service is waited out, and the window around one, and a live state not yet known, are waited on its own account.
      if (d.waitingFor === "window") {
        const timeZone = zone && isValidTimeZone(zone) ? zone : displayTimeZone();
        return {
          tone: "warn",
          text: `Waiting for the service window to close${d.waitingUntil != null ? ` at ${closesAt(d.waitingUntil, d.now + elapsedMs, timeZone)}` : ""}, then updating${d.bundle ? ` to build ${d.bundle.build} (${d.bundle.version})` : ""}`,
          detail: "Updating reloads every open page, so it waits out the time around a service, as the app's own updates do. Update the page now goes ahead.",
        };
      }
      return d.waitingFor === "unknown"
        ? {
            tone: "warn",
            text: "Waiting to hear whether a service is live, then updating",
            detail:
              "This server has just started, or Planning Center cannot be reached. Update the page now goes ahead when the state is merely unknown.",
          }
        : {
            tone: "warn",
            text: `Waiting for the service to end, then updating${d.bundle ? ` to build ${d.bundle.build} (${d.bundle.version})` : ""}`,
            detail: `Updating the page now would interrupt: ${(d.liveReasons ?? ["a service"]).join(", ")}. It is left alone until the service ends.`,
          };
    case "failed": {
      const e = d.error;
      if (!e) return { tone: "bad", text: "Couldn't update the page. The page is unchanged.", detail: null };
      const reason = e.refused ? "Cloudflare refused the API token" : `${bare(e.message)} ${stepAndCode(e)}`;
      const wait = e.retryAt != null ? e.retryAt - d.now - elapsedMs : null;
      return {
        tone: "bad",
        text: `Couldn't update the page: ${reason}. ${e.unsure ? "Whether the page took it is not known." : "The page is unchanged."}`,
        detail: e.refused
          ? "The token may have been deleted or its role changed. Make a new one and paste it above."
          : wait == null
            ? "It is not tried again on its own. Update the page now tries once more."
            : wait <= 0
              ? "Tries again shortly."
              : `Tries again in about ${inHowLong(wait)}.`,
      };
    }
    case "newer":
      return {
        tone: "warn",
        text: `The page runs build ${build}${d.page?.version ? ` (${d.page.version})` : ""}, newer than this server's ${d.runningVersion}`,
        detail: "This server never rolls the page back by itself. Update the page now asks first, then puts this server's build back.",
      };
    case "other-build":
      return {
        tone: "warn",
        text: `The page runs build ${build} of this server's own version (${d.runningVersion}), deployed by another server`,
        detail:
          "This server leaves it alone, so two servers do not keep taking the page from each other. Update the page now asks first, then puts this server's build on it.",
      };
    case "no-bundle":
      return {
        tone: "warn",
        text: "This server's build has no copy of the page",
        detail: (
          <>
            {d.noBundle ? `${bare(d.noBundle)}. ` : ""}
            The reason is in the{" "}
            <a href="/log" target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
              log
            </a>
            .
          </>
        ),
      };
  }
}

/** The pieces of a refused request the card acts on. */
export function refusal(err: unknown): { status: number | undefined; code: string | undefined; body: Record<string, unknown> } {
  const e = err as Partial<ApiError>;
  return { status: e.status, code: e.code, body: e.body ?? {} };
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** What the operator is asked before a page that was left alone is replaced. */
function downgradeQuestion(code: "newer" | "other-build", body: Record<string, unknown>, d: DeployStatus) {
  const running = str(body.runningVersion) ?? d.runningVersion;
  const ours = d.bundle ? `build ${d.bundle.build} (${d.bundle.version})` : `version ${running}`;
  if (code === "newer") {
    const page = str(body.pageVersion) ?? d.page?.version ?? "a newer version";
    return {
      title: "Put an older build on the page?",
      message: `The page was deployed from version ${page}, which is newer than this server's version ${running}. Replacing it puts this server's ${ours} on the public page, in place of the newer one.`,
    };
  }
  const page = str(body.pageBuild) ?? d.page?.build ?? "another build";
  const version = str(body.pageVersion) ?? d.runningVersion;
  return {
    title: "Replace another server's build?",
    message: `The page runs build ${page} of version ${version}, deployed by another server. Replacing it puts this server's ${ours} on the public page.`,
  };
}

/**
 * The Cloudflare account ID and API token. Keep the page up to date saves them when focus leaves the pair;
 * setup's "Make the token from this server" saves them with Generate token. One of the two is drawn at a time.
 */
export function CloudflareCredentialFields({
  acct,
  tok,
  disabled,
  guideHref,
  onAcct,
  onTok,
  onBlur,
  autoFocus,
}: {
  /** The account ID takes focus as the fields appear: setup's block, opened on purpose. */
  autoFocus?: boolean;
  acct: string;
  tok: string;
  disabled: boolean;
  guideHref: string;
  onAcct: (v: string) => void;
  onTok: (v: string) => void;
  onBlur?: (e: FocusEvent<HTMLInputElement>) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <ConnectionField label="Cloudflare account ID" id={ACCOUNT_FIELD}>
        <Input
          id={ACCOUNT_FIELD}
          className="font-mono"
          value={acct}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onAcct(e.target.value)}
          onBlur={onBlur}
          autoFocus={autoFocus}
        />
      </ConnectionField>
      <ConnectionField label="API token" id={TOKEN_FIELD}>
        <div className="flex min-w-0 flex-col gap-1">
          <Input
            id={TOKEN_FIELD}
            className="font-mono"
            type="password"
            // A stored token is the mask: shown as the placeholder of an empty field.
            {...secretInputProps(tok, "Paste a token to turn updating on", onTok)}
            disabled={disabled}
            autoComplete="new-password"
            onChange={(e) => onTok(e.target.value)}
            onBlur={onBlur}
          />
          <p className="text-caption2 text-fg-muted">
            A token with the Workers <b className="font-semibold">Editor</b> role on the servicecue Worker only. It cannot touch DNS, domains or
            anything else.{" "}
            <a href={guideHref} target="_blank" rel="noreferrer" className="text-accent underline underline-offset-2">
              How to make one
            </a>
          </p>
        </div>
      </ConnectionField>
    </div>
  );
}

/** What the section does to the card's one copy of the settings. */
export interface DeployCache {
  /** Called before a write, so a poll in flight does not put back what it is changing. */
  quiet: () => Promise<void>;
  /** A write's answer is the newest settings there are: it is kept in place of what had been read, once a poll begun during the write is cancelled. */
  setSettings: (next: PublishSettingsDTO) => Promise<void>;
  /** A refusal's own copy of the status, newer than the read, kept the same way. */
  setDeploy: (next: DeployStatus) => Promise<void>;
}

export function KeepPageUpToDate({
  deploy,
  zone,
  clock,
  readAt,
  guideHref,
  cache,
}: {
  deploy: DeployStatus;
  /** The app's time zone, which the times are written in. Undefined: the host's. */
  zone: string | undefined;
  /** The browser's clock now, ticking: what a retry countdown is read from. */
  clock: number;
  /** When `deploy` was read, by the same clock: how long ago it is, is what a retry time is counted from. */
  readAt: number;
  guideHref: string;
  /** The card's one copy of the settings, which this keeps true. */
  cache: DeployCache;
}) {
  const { quiet, setSettings: onAnswer, setDeploy: onDeploy } = cache;
  const elapsedMs = Math.max(0, clock - readAt);
  // What the operator has typed. null follows the server.
  const { acctDraft, tokDraft, setAcctDraft, setTokDraft, forget, stored, acct, tok, typedToken } = useCredentialDrafts(deploy);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** What the last "Update the page now" said, apart from an error: "Already up to date". */
  const [said, setSaid] = useState<string | null>(null);
  /** When a request the page refused as too soon may be made again: the browser's epoch ms, and the seconds the server said. */
  const [tooSoon, setTooSoon] = useState<{ until: number; sec: number } | null>(null);

  const line = deployLine(deploy, zone, elapsedMs);
  const updating = deploy.state === "updating";
  /**
   * What updating the page now would interrupt, as the server read it with this status: null when no service is under way. A page
   * already on this build is answered "Already up to date" whatever is under way, so it is not guarded; if it turns out not to be,
   * the server refuses with the reasons and the same question is asked then.
   */
  const guard = deploy.state === "current" ? null : deploy.liveReasons;
  // The tick can be up to a second old, so it never reads more than the server said.
  const wait = tooSoon === null ? 0 : Math.min(tooSoon.sec, Math.ceil((tooSoon.until - clock) / 1000));

  /** Runs a write; a failure is shown as the notice. */
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setNotice(null);
    setSaid(null);
    await quiet();
    try {
      await action();
    } catch (err) {
      setNotice(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  /** The app's own Update now asks the same, in the same words, before it overrides the update lock. */
  function confirmOverride(reasons: string[]): Promise<boolean> {
    return confirm({
      title: "Service in progress",
      message: `Updating the page reloads every open copy of it and would interrupt: ${reasons.join(", ")}. It's safest to wait until the service is over.`,
      confirmLabel: "Override & update anyway",
      destructive: true,
    });
  }

  /** Deleting the token cannot be undone from here: it has to be made again in Cloudflare. */
  async function confirmStop(): Promise<boolean> {
    setBusy(true);
    const yes = await confirm({
      title: "Stop keeping the page up to date?",
      message: "The token is deleted from this server; to turn updating on again you will need a new token from Cloudflare.",
      confirmLabel: "Delete the token",
      destructive: true,
    });
    setBusy(false);
    return yes;
  }

  /**
   * Leaving one credential field for the other saves nothing: the save would disable both before focus lands, and Tab
   * from the account ID would never reach the token. The pair is saved when focus leaves them both.
   */
  function leaveCredentials(e: FocusEvent<HTMLInputElement>) {
    const next = e.relatedTarget;
    if (next instanceof HTMLElement && (next.id === ACCOUNT_FIELD || next.id === TOKEN_FIELD)) return;
    void saveCredentials();
  }

  /** Saved when the operator leaves a field. A token with no account (or the reverse) waits for the other; the route needs both. */
  async function saveCredentials() {
    if (busy) return;
    // Emptying either field clears BOTH credentials on the server: updating stops.
    const tokenCleared = stored && tokDraft !== null && tokDraft.trim() === "";
    const accountCleared = stored && acctDraft !== null && acctDraft.trim() === "" && deploy.accountId !== "";
    const body: Record<string, string> = {};
    if (tokenCleared || accountCleared) {
      if (!(await confirmStop())) {
        // Both fields go back to what is stored.
        setTokDraft(null);
        setAcctDraft(null);
        return;
      }
      body.token = "";
    } else if (typedToken !== null) {
      if (acct.trim() === "") {
        setNotice("Enter the Cloudflare account ID with the token.");
        return;
      }
      body.accountId = acct.trim();
      body.token = typedToken;
    } else if (acctDraft !== null && acctDraft.trim() !== "" && acctDraft.trim() !== deploy.accountId && stored) {
      body.accountId = acctDraft.trim();
    } else return;
    await run(async () => {
      await onAnswer(await invoke<PublishSettingsDTO>("servicecue:setDeployCredentials", body));
    });
    // Whatever was typed is let go either way: a refused save is shown with the stored values back, so a token is pasted again on purpose and never re-sent by the next blur.
    forget();
  }

  /**
   * "Update the page now". A page that was left alone is replaced only once the operator has said so, in a dialog that names both
   * versions; while a service is under way, only once they have overridden it in a dialog that names what it would interrupt, as
   * the app's own Update now asks. Either question is asked when the status says so, or when the server refuses for it.
   */
  async function updateNow() {
    await run(async () => {
      let confirmDowngrade = false;
      let override = false;
      if (guard) {
        if (!(await confirmOverride(guard))) return;
        override = true;
      }
      for (;;) {
        try {
          const flags = { ...(confirmDowngrade ? { confirmDowngrade } : {}), ...(override ? { override } : {}) };
          const answer = await invoke<PublishSettingsDTO & { already?: "current"; serviceState?: "unknown" }>(
            "servicecue:deployNow",
            confirmDowngrade || override ? flags : undefined,
          );
          await onAnswer(answer);
          if (answer.already === "current") setSaid("Already up to date.");
          else if (answer.serviceState === "unknown")
            setSaid("Updated the page. Planning Center had not said whether a service is live, so this went ahead without knowing.");
          return;
        } catch (err) {
          // The deploy outlasted the request, not failed: what it comes to is the status line's, which the card polls.
          if (isTimeoutError(err)) {
            setSaid("Still updating. The status above says when it is done.");
            return;
          }
          const { status, code, body } = refusal(err);
          const refused = body.deploy as DeployStatus | undefined;
          if (refused) await onDeploy(refused);
          if (status === 409 && code === "service-live") {
            if (override) throw err;
            const reasons = Array.isArray(body.reasons) ? body.reasons.map(String) : (refused?.liveReasons ?? ["a service"]);
            if (!(await confirmOverride(reasons))) return;
            override = true;
            continue;
          }
          if (status === 409 && (code === "newer" || code === "other-build")) {
            if (confirmDowngrade) throw err;
            const q = downgradeQuestion(code, body, refused ?? deploy);
            if (!(await confirm({ ...q, confirmLabel: "Replace the page", cancelLabel: "Leave it" }))) return;
            confirmDowngrade = true;
            continue;
          }
          const sec = Number(body.retryAfterSec);
          if (status === 429 && Number.isFinite(sec) && sec > 0) {
            setTooSoon({ until: Date.now() + sec * 1000, sec });
            return;
          }
          throw err;
        }
      }
    });
  }

  return (
    <div className="mt-1 flex flex-col gap-3 rounded-[10px] border border-line bg-surface-raised p-3.5">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-footnote font-semibold text-fg">Keep the page up to date</h3>
        <p className="max-w-[72ch] text-caption1 text-fg-muted">
          This server is linked to the page, so after each update it puts its own copy of the page on Cloudflare, and the public page always
          matches what is here. Never while a service is under way, unless you override it. Clear the API token to stop.
        </p>
      </div>

      <CloudflareCredentialFields
        acct={acct}
        tok={tok}
        disabled={busy}
        guideHref={guideHref}
        onAcct={setAcctDraft}
        onTok={setTokDraft}
        onBlur={leaveCredentials}
      />

      {notice && <Note>{notice}</Note>}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 pt-0.5">
        <div role="status" className={cn("inline-flex items-start gap-2 text-footnote", TONE[line.tone].text)}>
          <span aria-hidden="true" className={cn("mt-[5px] size-2 shrink-0 rounded-full", TONE[line.tone].dot)} />
          <span data-deploy-state={deploy.state}>{line.text}</span>
        </div>
        {deploy.state !== "off" && (
          <GuardedButton
            guard={guard}
            variant="filled"
            size="small"
            className={cn("ml-auto", RAISED_BUTTON)}
            disabled={busy || updating || wait > 0 || deploy.state === "no-bundle"}
            onClick={() => void updateNow()}
            label="Update the page now"
            lockedLabel="Update anyway"
          />
        )}
      </div>
      {deploy.state !== "off" && (wait > 0 || said || line.detail) && (
        <div className="flex flex-col gap-0.5 text-caption1 text-fg-muted">
          {wait > 0 && <span>Try again in {wait} s.</span>}
          {said && <span>{said}</span>}
          {line.detail && <span>{line.detail}</span>}
        </div>
      )}
    </div>
  );
}
