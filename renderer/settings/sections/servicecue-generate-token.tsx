// servicecue-generate-token.tsx — "Generate new token" on the Public link card, under the Publishing
// token field in "Cloudflare connection".
//
// The server makes the token, sets it on the page's Worker with the Cloudflare credentials, asks the
// page whether it takes it, and saves it (servicecue-publish-routes.ts generate-token). The browser
// never sees it. Every word and state is the approved mockup's (2026-11-29): the button and the line
// under it, the confirm, three steps while it works, the done line, and a note for each failure with
// its own button. The "cloudflare" failure, which the mockup does not draw, is written in the voice of
// its "refused" one.
//
// The steps come from the settings the card polls (`generating`), read every second while this runs.
//
// In setup there is no token yet, so publishing cannot be switched on to reach the Cloudflare fields:
// "Or make one here" opens them in a block of their own (MakeTokenHere), the same fields Keep the page
// up to date draws, and Generate token saves the address and the credentials before it makes one.

import { errorMessage } from "@main/services/errors";
import { FORM_MASK, isMask } from "@main/services/mask";
import { TOKEN_CHECK_TRIES, type DeployStatus, type GenerateOutcome, type PublishSettingsDTO, type TokenProgress } from "@main/types/servicecue-publish-status";
import { AlertCircleIcon, CheckIcon, Loader2Icon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button, confirm } from "../../components/ui";
import { invoke, isTimeoutError, type ApiError } from "../../lib/api";
import { cn } from "../../lib/cn";
import { formatClock } from "../../lib/clock-format";
import { useResyncOn } from "../../lib/use-resync-on";
import { CloudflareCredentialFields } from "./servicecue-deploy-section";
import { typedTokenOf } from "./servicecue-token";

/** How often the card reads the settings while a token is being made: often enough to follow its steps. */
export const GENERATING_POLL_MS = 1_000;

/** The failures the mockup draws with a note and a button of their own. */
type NotedFailure = Extract<GenerateOutcome, { kind: "refused" | "cloudflare" | "not-accepted" | "save-failed" }>;

export type GenerateState =
  | { phase: "idle" }
  | { phase: "working" }
  | { phase: "done"; at: number }
  | { phase: "failed"; outcome: NotedFailure }
  /** Refused before anything was sent, or no answer: said in a note, and the button stays. */
  | { phase: "said"; message: string };

const NOTED: ReadonlySet<GenerateOutcome["kind"]> = new Set(["refused", "cloudflare", "not-accepted", "save-failed"]);
const isNoted = (o: GenerateOutcome): o is NotedFailure => NOTED.has(o.kind);

/** After this, the page holds a token this server does not: publishing has stopped, and the pill says so. */
export function stoppedPublishing(state: GenerateState): boolean {
  return state.phase === "failed" && (state.outcome.kind === "not-accepted" || state.outcome.kind === "save-failed");
}

/** What the answer to generate-token carries: the settings, with the outcome beside them. */
type GenerateAnswer = PublishSettingsDTO & { generate: GenerateOutcome };

/**
 * A press of Generate, as the card runs it. `before` is setup's: it saves the address and the Cloudflare
 * credentials first, and a refusal of either is said here like any other.
 */
export function useGenerateToken({ quiet, adopt }: { quiet: () => Promise<void>; adopt: (next: PublishSettingsDTO) => void }) {
  const [state, setState] = useState<GenerateState>({ phase: "idle" });

  async function run({ confirmFirst, before }: { confirmFirst: boolean; before?: () => Promise<void> }): Promise<void> {
    if (
      confirmFirst &&
      !(await confirm({
        title: "Replace the publishing token?",
        message:
          "The current token stops working as soon as the page has the new one. Anything else publishing to this page with it, such as another server, stops too. The new token is never shown, so another server needs its own Cloudflare connection to publish again.",
        confirmLabel: "Replace the token",
        cancelLabel: "Keep the current token",
        destructive: true,
      }))
    ) {
      return;
    }
    setState({ phase: "working" });
    await quiet();
    try {
      await before?.();
      // A 200 is the one outcome that is not a refusal.
      const answer = await invoke<PublishSettingsDTO & { generate: Extract<GenerateOutcome, { kind: "ok" }> }>("servicecue:generateToken");
      await quiet();
      adopt(answer);
      setState({ phase: "done", at: answer.generate.at });
    } catch (err) {
      const body = (err as Partial<ApiError>).body as (Partial<GenerateAnswer> & { error?: string }) | undefined;
      const outcome = body?.generate;
      if (outcome) {
        // The settings as the refusal left them: a poll in flight must not put back an older copy.
        await quiet();
        adopt(body as GenerateAnswer);
      }
      if (outcome && isNoted(outcome)) setState({ phase: "failed", outcome });
      else if (isTimeoutError(err)) setState({ phase: "said", message: "The server did not answer in time. Whether the token changed is on the log page." });
      else setState({ phase: "said", message: errorMessage(err) });
    }
  }

  return { state, run, reset: () => setState({ phase: "idle" }) };
}

const STEPS = ["Set on the Worker", "The page takes it", "Saved here"] as const;
const STEP_OF: Record<TokenProgress["step"], number> = { secret: 0, check: 1, save: 2 };
const FAILED_AT: Record<NotedFailure["kind"], number> = { refused: 0, cloudflare: 0, "not-accepted": 1, "save-failed": 2 };

function Steps({ state, progress }: { state: GenerateState; progress: TokenProgress | null }) {
  const failAt = state.phase === "failed" ? FAILED_AT[state.outcome.kind] : -1;
  const at = progress ? STEP_OF[progress.step] : 0;
  return (
    <ol aria-label="Progress" className="flex flex-col gap-1 text-caption1">
      {STEPS.map((name, i) => {
        const bad = i === failAt;
        const done = !bad && (state.phase === "done" || (state.phase === "failed" && i < failAt) || (state.phase === "working" && i < at));
        const now = state.phase === "working" && i === at;
        const tries = now && i === 1 && progress && progress.tries > 1 ? progress.tries : null;
        return (
          <li key={name} className={cn("flex items-center gap-2", bad ? "text-danger-11" : done || now ? "text-fg" : "text-fg-muted")}>
            <span aria-hidden="true" className="inline-flex size-3.5 shrink-0 items-center justify-center">
              {bad ? (
                <XIcon className="size-3.5" />
              ) : done ? (
                <CheckIcon className="size-3.5 text-ok-11" />
              ) : now ? (
                <Loader2Icon className="size-3 animate-spin text-accent" />
              ) : (
                <span className="size-1.5 rounded-full bg-fg-subtle" />
              )}
            </span>
            <span>
              {name}
              {tries !== null && (
                <span className="font-mono text-fg-muted">
                  {" "}
                  (try {tries} of {TOKEN_CHECK_TRIES})
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono">{children}</span>;

/** What Cloudflare said, without the stop it ended with, so it can sit inside a sentence. */
const bare = (text: string) => text.trim().replace(/[.!?]+$/, "");

/** "(set the secret, Cloudflare code 10000)", as the deploy status names a Cloudflare failure. */
const where = (o: { step: string; code: number | null }) => `(${o.step}${o.code != null ? `, Cloudflare code ${o.code}` : ""})`;

function FailureNote({ outcome, onAgain }: { outcome: NotedFailure; onAgain: () => void }) {
  let bad = true;
  let again = "Generate again";
  let words: ReactNode;
  switch (outcome.kind) {
    case "refused":
      bad = false;
      again = "Try again";
      words = (
        <>
          Cloudflare refused the API token, so nothing changed: the current token still works and publishing carries on. Check the token has the
          Workers <b className="font-semibold">Editor</b> role on the servicecue Worker. <Mono>{where(outcome)}</Mono>
        </>
      );
      break;
    case "cloudflare":
      bad = outcome.unsure;
      again = outcome.unsure ? "Generate again" : "Try again";
      words = outcome.unsure ? (
        <>
          Cloudflare gave no clear answer, so whether the page has the new token is not known. If it does, publishing is stopped until a token
          is saved. {bare(outcome.message)}. <Mono>{where(outcome)}</Mono>
        </>
      ) : (
        <>
          Cloudflare couldn't set the new token, so nothing changed: the current token still works and publishing carries on.{" "}
          {bare(outcome.message)}. <Mono>{where(outcome)}</Mono>
        </>
      );
      break;
    case "not-accepted":
      words = (
        <>
          Cloudflare set the new token, but the page {outcome.reached ? "still refused it after" : "could not be reached in"} <Mono>{outcome.afterSec} s</Mono>, so it was not saved here. Publishing
          is stopped: the page no longer takes the old token. Generate again to set and check a fresh one.
        </>
      );
      break;
    case "save-failed":
      words = (
        <>
          The page took the new token, but saving it here failed twice: {bare(outcome.reason)}. Publishing is stopped until a token is saved.{" "}
          Generate again once it can be saved.
        </>
      );
      break;
  }
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 rounded-[9px] px-3 py-[9px] text-caption1 leading-[17px]",
        bad ? "bg-danger-9/12 text-danger-11" : "bg-warn-9/12 text-warn-11",
      )}
    >
      <AlertCircleIcon aria-hidden="true" className="mt-px size-4 shrink-0" />
      <div className="flex flex-col gap-1.5">
        <span>{words}</span>
        <div>
          <Button variant="filled" size="small" className={RAISED_BUTTON} onClick={onAgain}>
            {again}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** The mockup's button: a hairline border on the raised surface. */
const RAISED_BUTTON = "border border-line-strong bg-surface-raised text-fg hover:bg-fill-hover";

const WHY_ID = "pl-gen-why";

/**
 * The button, the line under it, and whatever the last press came to. `connected` is whether a Cloudflare
 * connection is saved (setup's block has its fields right above it, so it always is).
 */
export function GenerateToken({
  setup,
  connected,
  state,
  progress,
  timeZone,
  onGenerate,
}: {
  setup: boolean;
  connected: boolean;
  state: GenerateState;
  /** The server's word on where it is, from the polled settings. */
  progress: TokenProgress | null;
  timeZone: string | undefined;
  onGenerate: () => void;
}) {
  const working = state.phase === "working";
  const why = connected ? (
    setup ? (
      "Makes a token, sets it on the page with the Cloudflare token below and saves it here. You never copy it."
    ) : (
      "Makes a new token, sets it on the page with your Cloudflare token and saves it here. You never copy it."
    )
  ) : (
    <>
      Needs the Cloudflare connection: enter the account ID and API token under <b className="font-semibold">Keep the page up to date</b> below.
    </>
  );
  const at = state.phase === "done" ? formatClock(state.at, { timeZone }) : "";
  return (
    <div aria-live="polite" className="flex flex-col gap-1.5 rounded-lg bg-fill px-2.5 py-2">
      {state.phase !== "failed" && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Button
            variant="filled"
            size="small"
            className={RAISED_BUTTON}
            disabled={!connected || working}
            aria-describedby={connected ? undefined : WHY_ID}
            onClick={onGenerate}
          >
            {working && <Loader2Icon aria-hidden="true" className="size-3 animate-spin" />}
            {working ? "Generating" : setup ? "Generate token" : "Generate new token"}
          </Button>
        </div>
      )}
      <p id={WHY_ID} className="max-w-[60ch] text-[11.5px] leading-[15px] text-fg-muted">
        {why}
      </p>
      {(working || state.phase === "failed" || state.phase === "done") && <Steps state={state} progress={progress} />}
      {state.phase === "done" && (
        <div role="status" className="flex items-start gap-2 text-[12.5px] text-ok-11">
          <span aria-hidden="true" className="mt-[5px] size-2 shrink-0 rounded-full bg-ok-9" />
          {setup ? (
            <span>
              Token made, set on the page and saved here at <Mono>{at}</Mono>. Turn publishing on above.
            </span>
          ) : (
            <span>
              New token set at <Mono>{at}</Mono>. The old one stopped working; ServiceCue and StagePlots publish with the new one.
            </span>
          )}
        </div>
      )}
      {state.phase === "failed" && <FailureNote outcome={state.outcome} onAgain={onGenerate} />}
      {state.phase === "said" && (
        <p role="alert" className="rounded-[9px] bg-warn-9/12 px-3 py-[9px] text-caption1 text-warn-11">
          {state.message}
        </p>
      )}
    </div>
  );
}

/** What setup saves before it generates: the account and a typed token, the account alone, or nothing new. */
export type SetupCredentials = { accountId: string; token?: string } | null;

/**
 * Setup's "Make the token from this server": the Cloudflare fields, and Generate token. Nothing is saved
 * until Generate token, which saves the address and these, then makes the token, asking first only when
 * a token is already saved (publishing switched off keeps it).
 */
export function MakeTokenHere({
  deploy,
  guideHref,
  state,
  progress,
  timeZone,
  onGenerate,
  onClose,
}: {
  deploy: DeployStatus | undefined;
  guideHref: string;
  state: GenerateState;
  progress: TokenProgress | null;
  timeZone: string | undefined;
  onGenerate: (credentials: SetupCredentials) => void;
  /** "Paste a token instead". */
  onClose: () => void;
}) {
  const [acctDraft, setAcctDraft] = useState<string | null>(null);
  const [tokDraft, setTokDraft] = useState<string | null>(null);
  // Saved, the fields show what is stored (the token as dots), as Keep the page up to date's do.
  useResyncOn([deploy?.accountId, deploy?.token], () => {
    setAcctDraft(null);
    setTokDraft(null);
  });
  const savedAccount = deploy?.accountId ?? "";
  const acct = acctDraft ?? savedAccount;
  const tok = tokDraft ?? (isMask(deploy?.token) ? FORM_MASK : "");
  const typed = typedTokenOf(tokDraft);
  const credentials: SetupCredentials = typed !== null ? { accountId: acct.trim(), token: typed } : acct.trim() !== savedAccount ? { accountId: acct.trim() } : null;
  return (
    <div className="flex flex-col gap-3 rounded-[10px] border border-line bg-surface-raised p-3.5">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-footnote font-semibold text-fg">Make the token from this server</h3>
        <p className="max-w-[72ch] text-caption1 text-fg-muted">
          Connect the page's Cloudflare Worker and this server makes the publishing token, sets it on the page and saves it. The same connection keeps
          the page up to date after each update. Clear the API token to stop.
        </p>
      </div>
      <CloudflareCredentialFields acct={acct} tok={tok} disabled={state.phase === "working"} guideHref={guideHref} onAcct={setAcctDraft} onTok={setTokDraft} />
      <GenerateToken setup connected state={state} progress={progress} timeZone={timeZone} onGenerate={() => onGenerate(credentials)} />
      {state.phase === "idle" && (
        <div>
          <Button variant="transparent" size="small" className="text-fg-muted hover:bg-fill hover:text-fg" onClick={onClose}>
            Paste a token instead
          </Button>
        </div>
      )}
    </div>
  );
}
