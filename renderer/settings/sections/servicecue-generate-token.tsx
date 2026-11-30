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
import { TOKEN_CHECK_TRIES, type DeployStatus, type GenerateOutcome, type PublishSettingsDTO, type TokenProgress } from "@main/types/servicecue-publish-status";
import { AlertCircleIcon, CheckIcon, Loader2Icon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button, confirm } from "../../components/ui";
import { invoke, isTimeoutError } from "../../lib/api";
import { cn } from "../../lib/cn";
import { formatClock } from "../../lib/clock-format";
import { CloudflareCredentialFields, Note, RAISED_BUTTON, bare, refusal, stepAndCode, useCredentialDrafts } from "./servicecue-deploy-section";

/** How often the card reads the settings while a token is being made: often enough to follow its steps. */
export const GENERATING_POLL_MS = 1_000;

export type GenerateState =
  | { phase: "idle" }
  | { phase: "working" }
  | { phase: "done"; at: number }
  /** `outcome`: the server's, when it gave one. A failure without a note of its own is said as `message`, and the button stays. */
  | { phase: "failed"; outcome: GenerateOutcome | null; message: string };

/** After this, the page holds a token this server does not: publishing has stopped, and the pill says so. */
export function stoppedPublishing(state: GenerateState): boolean {
  return state.phase === "failed" && (state.outcome?.kind === "not-accepted" || state.outcome?.kind === "save-failed");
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
    let answer: GenerateAnswer | null = null;
    let failure: unknown = null;
    try {
      await before?.();
      answer = await invoke<GenerateAnswer>("servicecue:generateToken");
    } catch (err) {
      failure = err;
      // A refusal carries the settings as it left them, and its outcome.
      const body = refusal(err).body as Partial<GenerateAnswer>;
      if (body.generate) answer = body as GenerateAnswer;
    }
    if (answer) {
      // Newer than any poll in flight, which must not put back an older copy.
      await quiet();
      adopt(answer);
    }
    if (answer?.generate.kind === "ok") setState({ phase: "done", at: answer.generate.at });
    else
      setState({
        phase: "failed",
        outcome: answer?.generate ?? null,
        message: isTimeoutError(failure) ? "The server did not answer in time. Whether the token changed is on the log page." : errorMessage(failure),
      });
  }

  return { state, run, reset: () => setState({ phase: "idle" }) };
}

/** The three steps, by the server's name for each. */
const STEPS: readonly { step: TokenProgress["step"]; name: string }[] = [
  { step: "secret", name: "Set on the Worker" },
  { step: "check", name: "The page takes it" },
  { step: "save", name: "Saved here" },
];

type Noted = Extract<GenerateOutcome, { kind: "refused" | "cloudflare" | "not-accepted" | "save-failed" }>;
interface FailureNote {
  /** The step it failed at. */
  at: number;
  tone: "warn" | "danger";
  again: string;
  words: ReactNode;
}

/** Each failure the mockup draws: its step, tone, button and words. Setup's drop what is not true there (nothing was publishing). */
const FAILURES: { [K in Noted["kind"]]: (o: Noted & { kind: K }, setup: boolean) => FailureNote } = {
  refused: (o, setup) => ({
    at: 0,
    tone: "warn",
    again: "Try again",
    words: (
      <>
        Cloudflare refused the API token, so nothing changed: {setup ? "no token was set." : "the current token still works and publishing carries on."} Check
        the token has the Workers <b className="font-semibold">Editor</b> role on the servicecue Worker. <Mono>{stepAndCode(o)}</Mono>
      </>
    ),
  }),
  cloudflare: (o, setup) =>
    o.unsure
      ? {
          at: 0,
          tone: "danger",
          again: "Generate again",
          words: (
            <>
              Cloudflare gave no clear answer, so whether the page has the new token is not known.
              {setup ? "" : " If it does, publishing is stopped until a token is saved."} {bare(o.message)}. <Mono>{stepAndCode(o)}</Mono>
            </>
          ),
        }
      : {
          at: 0,
          tone: "warn",
          again: "Try again",
          words: (
            <>
              Cloudflare couldn't set the new token, so nothing changed: {setup ? "no token was set." : "the current token still works and publishing carries on."}{" "}
              {bare(o.message)}. <Mono>{stepAndCode(o)}</Mono>
            </>
          ),
        },
  "not-accepted": (o, setup) => ({
    at: 1,
    tone: "danger",
    again: "Generate again",
    words: (
      <>
        Cloudflare set the new token, but the page {o.reached ? "still refused it after" : "could not be reached in"} <Mono>{o.afterSec} s</Mono>, so it
        was not saved here.{setup ? "" : " Publishing is stopped: the page no longer takes the old token."} Generate again to set and check a fresh one.
      </>
    ),
  }),
  "save-failed": (o, setup) => ({
    at: 2,
    tone: "danger",
    again: "Generate again",
    words: (
      <>
        The page took the new token, but saving it here failed twice: {bare(o.reason)}.{setup ? "" : " Publishing is stopped until a token is saved."}{" "}
        Generate again once it can be saved.
      </>
    ),
  }),
};

/** The note a failed outcome draws, or null for one the mockup gives none. */
function noteOf(outcome: GenerateOutcome | null, setup: boolean): FailureNote | null {
  if (!outcome || !(outcome.kind in FAILURES)) return null;
  return (FAILURES[outcome.kind as Noted["kind"]] as (o: Noted, setup: boolean) => FailureNote)(outcome as Noted, setup);
}

function Steps({ state, progress, failAt }: { state: GenerateState; progress: TokenProgress | null; failAt: number }) {
  const at = STEPS.findIndex((s) => s.step === (progress?.step ?? "secret"));
  return (
    <ol aria-label="Progress" className="flex flex-col gap-1 text-caption1">
      {STEPS.map(({ name }, i) => {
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

const WHY_ID = "pl-gen-why";

/**
 * The button, the line under it, and whatever the last press came to. `ready` is whether there is a Cloudflare
 * connection to make it with: saved, on the publishing card; both fields filled, in setup.
 */
export function GenerateToken({
  setup,
  ready,
  state,
  progress,
  timeZone,
  onGenerate,
}: {
  setup: boolean;
  ready: boolean;
  state: GenerateState;
  /** The server's word on where it is, from the polled settings. */
  progress: TokenProgress | null;
  timeZone: string | undefined;
  onGenerate: () => void;
}) {
  const working = state.phase === "working";
  const note = state.phase === "failed" ? noteOf(state.outcome, setup) : null;
  const why = !ready ? (
    setup ? (
      "Needs the Cloudflare account ID and API token above."
    ) : (
      <>
        Needs the Cloudflare connection: enter the account ID and API token under <b className="font-semibold">Keep the page up to date</b> below.
      </>
    )
  ) : setup ? (
    "Makes a token, sets it on the page with the Cloudflare token below and saves it here. You never copy it."
  ) : (
    "Makes a new token, sets it on the page with your Cloudflare token and saves it here. You never copy it."
  );
  return (
    <div aria-live="polite" className="flex flex-col gap-1.5 rounded-lg bg-fill px-2.5 py-2">
      {!note && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Button
            variant="filled"
            size="small"
            className={RAISED_BUTTON}
            disabled={!ready || working}
            aria-describedby={ready ? undefined : WHY_ID}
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
      {(working || note || state.phase === "done") && <Steps state={state} progress={progress} failAt={note?.at ?? -1} />}
      {state.phase === "done" && (
        <div role="status" className="flex items-start gap-2 text-[12.5px] text-ok-11">
          <span aria-hidden="true" className="mt-[5px] size-2 shrink-0 rounded-full bg-ok-9" />
          {setup ? (
            <span>
              Token made, set on the page and saved here at <Mono>{formatClock(state.at, { timeZone })}</Mono>. Turn publishing on above.
            </span>
          ) : (
            <span>
              New token set at <Mono>{formatClock(state.at, { timeZone })}</Mono>. The old one stopped working; ServiceCue and StagePlots publish with the
              new one.
            </span>
          )}
        </div>
      )}
      {note && (
        <Note tone={note.tone}>
          <span className="flex items-start gap-2 leading-[17px]">
            <AlertCircleIcon aria-hidden="true" className="mt-px size-4 shrink-0" />
            <span className="flex flex-col gap-1.5">
              <span>{note.words}</span>
              <span>
                <Button variant="filled" size="small" className={RAISED_BUTTON} onClick={onGenerate}>
                  {note.again}
                </Button>
              </span>
            </span>
          </span>
        </Note>
      )}
      {state.phase === "failed" && !note && <Note>{state.message}</Note>}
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
  const { acct, tok, typedToken, stored, savedAccount, setAcctDraft, setTokDraft } = useCredentialDrafts(deploy);
  const credentials: SetupCredentials =
    typedToken !== null ? { accountId: acct.trim(), token: typedToken } : acct.trim() !== savedAccount ? { accountId: acct.trim() } : null;
  // Both, typed or saved: the server refuses one alone.
  const ready = acct.trim() !== "" && (typedToken !== null || (stored && tok !== ""));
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
      <GenerateToken setup ready={ready} state={state} progress={progress} timeZone={timeZone} onGenerate={() => onGenerate(credentials)} />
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
