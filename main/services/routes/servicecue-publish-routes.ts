// servicecue-publish-routes.ts — the settings behind "Public link" on the ServiceCue
// presets page: whether publishing is on, the page address, the token, and a
// connection test.
//
//   GET  /api/servicecue/publish        the settings (the token masked) and how it is going
//   POST /api/servicecue/publish        { enabled?, url?, token? }
//   POST /api/servicecue/publish/test   { url?, token? } → whether the page answers
//   POST /api/servicecue/publish/deploy-credentials   { accountId?, token? }: the Cloudflare account and API
//                                        token the server keeps the page itself up to date with
//   POST /api/servicecue/publish/deploy  { confirmDowngrade?, override? }: "Update the page now"
//   POST /api/servicecue/publish/generate-token   "Generate new token": a token made here, set on the
//                                        Worker with the Cloudflare credentials, checked and saved
//
// THE TOKENS ARE WRITE-ONLY. It is stored encrypted with the address it was saved for, never
// returned, and read back only for that address. The app has no login, so anyone on the
// network can reach this route; a saved token that could be sent to an address a stranger
// typed would hand it over. A new address therefore arrives with a new token or leaves with
// none, and a test of another address says to enter one. A generated token is never shown at
// all: it goes from this server to Cloudflare and into the secrets store, and nowhere else.

import { randomBytes } from "node:crypto";

import { errorMessage } from "../errors.js";
import { plural } from "../plural.js";
import { isMask, MASK, hasSecretValue } from "../mask.js";
import { hideSecrets } from "../publish-target.js";
import { replyMessage } from "../reply-error.js";
import { scrub, scrubCause } from "../scrub.js";
import { secretsStore } from "../secrets.js";
import { createPushClient, FAILURE_LOG_MAX, failureForLog, problemOf } from "../servicecue-publish-client.js";
import { checkPublishToken, parsePublishUrl, type PublishOrigin } from "../servicecue-publish-rules.js";
import { DEPLOY_SECRET_SLOT, PUBLISH_SECRET_SLOT } from "../secret-slots.js";
import {
  forgetPublishToken,
  readPublishToken,
  savePublishToken,
  servicecuePublishStore,
} from "../servicecue-publish-store.js";
import { BundleUnavailable, CloudflareError, cloudflareOrigin, createCloudflare, failureOf, readManifest } from "../servicecue-cloudflare.js";
import { deployerDeps, servicecueDeployer, servicecuePublisher } from "../servicecue-publisher-instance.js";
import { stageplotsPublisher } from "../stageplots-publish-instance.js";
import {
  checkAccountId,
  checkDeployToken,
  forgetDeployCredentials,
  readDeployCredentials,
  saveDeployCredentials,
} from "../servicecue-deploy-store.js";
import { TOKEN_CHECK_TRIES, type GenerateOutcome, type PublishSettingsDTO, type PublishTestResult, type TokenProgress } from "../../types/servicecue-publish-status.js";
import { type RouteCtx, json, error, readJsonObject } from "./context.js";
import { armTimeout } from "../timers.js";

/** The token stored for the page at `url`, masked. */
async function maskedToken(url: string): Promise<string> {
  const parsed = parsePublishUrl(url);
  return parsed.ok && hasSecretValue(await readPublishToken(parsed.origin)) ? MASK : "";
}

async function settingsDto(dropped?: PublishSettingsDTO["dropped"], deployRemoved = false): Promise<PublishSettingsDTO> {
  const settings = await servicecuePublishStore.load();
  await servicecueDeployer.refresh();
  return {
    enabled: settings.enabled,
    url: settings.url,
    token: await maskedToken(settings.url),
    status: servicecuePublisher.status(),
    deploy: servicecueDeployer.status(),
    ...(dropped ? { dropped } : {}),
    ...(deployRemoved ? { deployRemoved: true as const } : {}),
    generating: generating && { ...generating },
  };
}

/**
 * The page's own answer to a status request, as the card reads it. `timeoutMs` and `quiet` are a generate's
 * (waitForPage): a ceiling for each try, and no connection-test line, since it says its own outcome.
 */
async function testPage(origin: PublishOrigin, token: string, ask: { timeoutMs?: number; quiet?: true } = {}): Promise<PublishTestResult> {
  const r = await createPushClient({ origin, token, ...(ask.timeoutMs ? { timeoutMs: ask.timeoutMs } : {}) }).status();
  if (!r.ok) {
    // The operator asked: said once each time, and with what Node said, which the card does not show.
    if (!ask.quiet) console.warn(`[publish] the connection test did not reach the page — ${scrub(failureForLog(r.message, r.detail), FAILURE_LOG_MAX)}`);
    return { ok: false, ...problemOf(r) };
  }
  return { ok: true, message: `Reached the page: it holds ${plural(r.page.docs.length, "document")} and ${plural(r.page.assets.length, "image")}.` };
}

/**
 * How a page is asked about a token it was just given: Cloudflare spreads the new version over a few seconds, so a
 * try starts every `waitMs`, each allowed `timeoutMs`, about 30 s in all. A seam for tests, which wait less.
 */
export const TOKEN_CHECK = { tries: TOKEN_CHECK_TRIES, waitMs: 7_500, timeoutMs: 7_500 };

/** testPage, tried until the page answers or TOKEN_CHECK's tries run out: the last answer, and how many tries it took. */
async function waitForPage(origin: PublishOrigin, token: string, onTry: (n: number) => void): Promise<{ answer: PublishTestResult; tries: number }> {
  for (let tries = 1; ; tries++) {
    onTry(tries);
    const started = Date.now();
    const answer = await testPage(origin, token, { timeoutMs: TOKEN_CHECK.timeoutMs, quiet: true });
    if (answer.ok || tries >= TOKEN_CHECK.tries) return { answer, tries };
    await new Promise<void>((resolve) => armTimeout(resolve, Math.max(0, TOKEN_CHECK.waitMs - (Date.now() - started))));
  }
}

/** Put a secrets slot back as it was (or empty), after a write that failed: a failure to do so is said, and the original failure still reaches the caller. */
async function restoreSlot(slot: string, previous: Record<string, string>, what: string): Promise<void> {
  await secretsStore.setSecrets(slot, previous).catch((e: unknown) => console.error(`[publish] could not put the saved ${scrub(what)} back: ${scrubCause(errorMessage(e))}`));
}

/** The message for the first of `fields` that `body` carries as the wrong type, or null. */
function wrongType(body: Record<string, unknown>, fields: readonly (readonly [string, "string" | "boolean"])[]): string | null {
  for (const [name, type] of fields) {
    if (body[name] !== undefined && typeof body[name] !== type) return `${name} ${type === "string" ? "must be a string" : "must be true or false"}`;
  }
  return null;
}

/** What a request says to do with a saved token: leave it (no token, or the mask), clear it, replace it, or it cannot be used. */
type TokenEdit = { kind: "keep" } | { kind: "clear" } | { kind: "set"; text: string } | { kind: "invalid"; message: string };

function tokenEdit(raw: string | undefined, check: (text: string) => string | null): TokenEdit {
  if (raw === undefined || isMask(raw)) return { kind: "keep" };
  const text = raw.trim();
  if (text === "") return { kind: "clear" };
  const message = check(text);
  return message ? { kind: "invalid", message } : { kind: "set", text };
}

/** Two requests that change the settings at once would each read the settings before either wrote them. */
let writing: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = writing.then(work, work);
  writing = run.catch(() => undefined);
  return run;
}

export async function serviceCuePublishRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;

  if (method === "GET" && pathname === "/api/servicecue/publish") {
    json(res, await settingsDto());
    return;
  }

  if (method === "POST" && pathname === "/api/servicecue/publish") {
    const body = await readJsonObject(req);
    const wrong = wrongType(body, [["enabled", "boolean"], ["url", "string"], ["token", "string"]]);
    if (wrong) {
      error(res, wrong);
      return;
    }
    await serialized(() => saveSettings(c, body as SaveBody));
    return;
  }

  if (method === "POST" && pathname === "/api/servicecue/publish/deploy-credentials") {
    const body = await readJsonObject(req);
    const wrong = wrongType(body, [["accountId", "string"], ["token", "string"]]);
    if (wrong) {
      error(res, wrong);
      return;
    }
    await serialized(() => saveDeployCredentialsFrom(c, body as DeployCredentialsBody));
    return;
  }

  if (method === "POST" && pathname === "/api/servicecue/publish/deploy") {
    const body = await readJsonObject(req);
    const wrong = wrongType(body, [["confirmDowngrade", "boolean"], ["override", "boolean"]]);
    if (wrong) {
      error(res, wrong);
      return;
    }
    await deployNow(c, { confirmDowngrade: body.confirmDowngrade === true, override: body.override === true });
    return;
  }

  if (method === "POST" && pathname === "/api/servicecue/publish/generate-token") {
    // Refused here, before the queue: a second press would otherwise wait out the first and make another.
    if (generating) {
      await answerGenerate(c, { kind: "busy" });
      return;
    }
    generating = { step: "secret", tries: 0 };
    let outcome: GenerateOutcome;
    try {
      outcome = await serialized(generateToken);
    } finally {
      generating = null;
    }
    await answerGenerate(c, outcome);
    return;
  }

  if (method === "POST" && pathname === "/api/servicecue/publish/test") {
    const body = await readJsonObject(req);
    const saved = await servicecuePublishStore.load();
    const parsed = parsePublishUrl(typeof body.url === "string" && body.url.trim() !== "" ? body.url : saved.url);
    if (!parsed.ok) {
      json(res, { ok: false, kind: "config", message: parsed.message } satisfies PublishTestResult);
      return;
    }
    const typed = typeof body.token === "string" && hasSecretValue(body.token) && !isMask(body.token) ? body.token.trim() : null;
    // Never a typed address with the saved token: the saved one is read back only for the address it was saved for.
    const token = typed ?? (await readPublishToken(parsed.origin)).trim();
    if (!token) {
      const savedParsed = parsePublishUrl(saved.url);
      const message =
        typed === null && savedParsed.ok && savedParsed.origin !== parsed.origin
          ? "Enter the publishing token to test a different address."
          : "Enter the publishing token.";
      json(res, { ok: false, kind: "config", message } satisfies PublishTestResult);
      return;
    }
    // A saved token too, as the publisher holds it (publish-target.ts): one saved before the rules, or by hand, is not sent.
    const why = checkPublishToken(token);
    if (why) {
      json(res, { ok: false, kind: "config", message: why } satisfies PublishTestResult);
      return;
    }
    json(res, await testPage(parsed.origin, token));
    return;
  }
}

/** What POST /api/servicecue/publish may carry, once its types have been checked. */
interface SaveBody {
  enabled?: boolean;
  url?: string;
  token?: string;
}

/** What POST /api/servicecue/publish/deploy-credentials may carry, once its types have been checked. */
interface DeployCredentialsBody {
  accountId?: string;
  token?: string;
}

/**
 * POST /api/servicecue/publish/deploy-credentials, one at a time with the other settings writes.
 *
 * The pair is saved for the page's address, and read back only for it. A token of "" clears both: updating
 * the page from this server is on exactly while a token is stored. A token of the mask, or none, leaves the
 * stored one; an account ID typed alone changes the account and keeps the token.
 */
async function saveDeployCredentialsFrom(c: RouteCtx, body: DeployCredentialsBody): Promise<void> {
  const { res } = c;
  const parsed = parsePublishUrl((await servicecuePublishStore.load()).url);
  if (!parsed.ok) {
    error(res, "Set the page address first: the Cloudflare token is saved for that address.");
    return;
  }
  const before = await readDeployCredentials(parsed.origin);

  let accountId = before?.accountId ?? "";
  if (typeof body.accountId === "string") {
    const text = body.accountId.trim();
    const why = text === "" ? null : checkAccountId(text);
    if (why) {
      error(res, why);
      return;
    }
    accountId = text.toLowerCase();
  }
  let token = before?.token ?? "";
  let clear = typeof body.accountId === "string" && accountId === "";
  const edit = tokenEdit(body.token, checkDeployToken);
  if (edit.kind === "invalid") {
    error(res, edit.message);
    return;
  }
  if (edit.kind === "clear") clear = true;
  else if (edit.kind === "set") token = edit.text;
  if (!clear && (token === "" || accountId === "")) {
    error(res, "Enter the Cloudflare account ID and the API token together.");
    return;
  }

  const previous = await secretsStore.getSecrets(DEPLOY_SECRET_SLOT);
  try {
    if (clear) {
      if (Object.keys(previous).length > 0) await forgetDeployCredentials();
    } else {
      await saveDeployCredentials(parsed.origin, { accountId, token });
    }
  } catch (err) {
    await restoreSlot(DEPLOY_SECRET_SLOT, previous, "Cloudflare credentials");
    throw err;
  }
  await servicecueDeployer.credentialsChanged();
  json(res, await settingsDto());
}

/** POST /api/servicecue/publish/deploy: the card's "Update the page now". Every outcome has its status and code; the compiler holds this to all of them. */
async function deployNow(c: RouteCtx, opts: { confirmDowngrade: boolean; override: boolean }): Promise<void> {
  const { res } = c;
  const outcome = await servicecueDeployer.deployNow(opts);
  const dto = await settingsDto();
  const refuse = (message: string, status: number, code: string, more: Record<string, unknown> = {}) => json(res, { error: message, code, ...more, deploy: dto.deploy }, status);
  switch (outcome.kind) {
    case "deployed":
      // Went ahead on the request with no word from Planning Center about whether a service is live (never when one is known to be): the answer says so.
      json(res, outcome.serviceStateUnknown ? { ...dto, serviceState: "unknown" } : dto);
      return;
    case "current":
      json(res, { ...dto, already: "current" });
      return;
    case "off":
      refuse("Enter the Cloudflare account ID and API token first.", 400, "no-token");
      return;
    case "no-bundle":
      refuse(outcome.message, 409, "no-bundle");
      return;
    case "waiting":
      // The update lock's own reasons, and its own way past them: the app's Update now answers 409 "locked" the same way.
      refuse(
        `Updating the page now would interrupt: ${outcome.reasons.join(", ")}. It updates when the service ends, or send override: true to update it anyway.`,
        409,
        "service-live",
        { reasons: outcome.reasons },
      );
      return;
    case "newer":
      refuse(
        `The page was deployed from ${outcome.pageVersion}, which is newer than this server's ${outcome.runningVersion}. It is not rolled back unless the request says confirmDowngrade: true.`,
        409,
        "newer",
        { pageVersion: outcome.pageVersion, runningVersion: outcome.runningVersion },
      );
      return;
    case "other-build":
      refuse(
        `The page is build ${outcome.pageBuild ?? "unknown"} of this server's own version ${outcome.version}, deployed by another server. It is not replaced unless the request says confirmDowngrade: true.`,
        409,
        "other-build",
        { pageBuild: outcome.pageBuild, pageVersion: outcome.version },
      );
      return;
    case "limited":
      res.setHeader("Retry-After", String(outcome.retryAfterSec));
      refuse(`The page was updated a moment ago. Try again in ${outcome.retryAfterSec} seconds.`, 429, "too-soon", { retryAfterSec: outcome.retryAfterSec });
      return;
    case "failed":
      // Unsure: the upload got no answer and the page could not be read to tell, so it may have taken it.
      refuse(`The page could not be updated: ${outcome.message}. ${outcome.unsure ? "Whether the page took it is not known." : "It is unchanged."}`, 502, "failed");
      return;
  }
}

/** The "Generate new token" under way, which the card draws while it waits. */
let generating: TokenProgress | null = null;

/** The secret the page reads its token from (publish/servicecue/src/env.ts). */
const PAGE_TOKEN_SECRET = "PUBLISH_TOKEN";

/** What a refusal answers with, by outcome: its status, and the `error` a caller that is not the card reads. The compiler holds this to every outcome. */
const GENERATE_REFUSAL: { [K in Exclude<GenerateOutcome["kind"], "ok">]: { status: number; error: (o: GenerateOutcome & { kind: K }) => string } } = {
  "no-address": { status: 400, error: () => "Set the page address first." },
  "no-cloudflare": { status: 400, error: () => "Connect Cloudflare first: enter the account ID and API token under Keep the page up to date." },
  "no-bundle": { status: 409, error: (o) => `This server's build has no copy of the page, which names the Worker to set the token on: ${o.message}` },
  busy: { status: 409, error: () => "A new token is being made already." },
  restoring: { status: 503, error: () => "A config restore is under way; try again once the server is back." },
  refused: { status: 502, error: (o) => cloudflareRefusal(o) },
  cloudflare: { status: 502, error: (o) => cloudflareRefusal(o) },
  "not-accepted": { status: 502, error: (o) => `Cloudflare set the new token, but the page ${o.reached ? "still refused it" : "could not be reached"} in ${o.afterSec} s, so it was not saved here.` },
  "save-failed": { status: 500, error: (o) => `The page took the new token, but saving it here failed: ${o.reason}` },
};

function cloudflareRefusal(o: { message: string }): string {
  return `Cloudflare did not set the new token: ${o.message}`;
}

/** The outcome, its status, and the settings as they now are. Never the token: no outcome carries it. */
async function answerGenerate(c: RouteCtx, outcome: GenerateOutcome): Promise<void> {
  const dto = { ...(await settingsDto()), generate: outcome };
  if (outcome.kind === "ok") return json(c.res, dto);
  const refusal = GENERATE_REFUSAL[outcome.kind] as { status: number; error: (o: GenerateOutcome) => string };
  json(c.res, { ...dto, error: refusal.error(outcome), code: outcome.kind }, refusal.status);
}

/**
 * POST /api/servicecue/publish/generate-token, one at a time with the other settings writes. A token made
 * here (32 random bytes) is set on the page's Worker with the Cloudflare credentials, the page is asked
 * whether it takes it, and only then is it saved for the address, as a typed one is. Nothing before
 * Cloudflare's answer changes anything; after it, the page no longer takes the old token, so a failure
 * from then on stops publishing and says so.
 */
async function generateToken(): Promise<GenerateOutcome> {
  const parsed = parsePublishUrl((await servicecuePublishStore.load()).url);
  if (!parsed.ok) return { kind: "no-address" };
  const { origin } = parsed;
  // What the deployer would use: the credentials for this address, at the Cloudflare it is pointed at.
  const creds = await deployerDeps.credentials();
  if (!creds) return { kind: "no-cloudflare" };
  let script: string;
  try {
    script = readManifest(deployerDeps.bundleDir).name;
  } catch (err) {
    if (err instanceof BundleUnavailable) return { kind: "no-bundle", message: scrub(err.message, 300) };
    throw err;
  }
  if (stageplotsPublisher.restoring) return { kind: "restoring" };

  const token = randomBytes(32).toString("base64url");
  const host = new URL(origin).host;
  const hide = (text: string) => hideSecrets(text, [token]);
  /** Every line about this token, hidden from it whatever was quoted back. */
  const say = (level: "log" | "warn" | "error", line: string) => console[level](`[servicecue] ${scrub(hide(line), 600)}`);
  say("log", `making a new publishing token for ${host}`);

  const client = createCloudflare({ origin: deployerDeps.apiOrigin ?? cloudflareOrigin(), accountId: creds.accountId, token: creds.token, script });
  try {
    await client.setSecret(PAGE_TOKEN_SECRET, token);
  } catch (err) {
    if (!(err instanceof CloudflareError)) throw err;
    const unsure = err.mayHaveLanded;
    say(
      "warn",
      `the new publishing token was not set on the Worker '${script}' ${err.describe()}. ${unsure ? "Whether it was is not known: if it was, the page no longer takes the token saved here." : "Nothing changed: the current token still works."}`,
    );
    return { kind: err.refused ? "refused" : "cloudflare", ...failureOf(err, [token]), unsure };
  }
  say("log", `the new publishing token is set on the Worker '${script}'; asking the page whether it takes it`);

  generating = { step: "check", tries: 0 };
  const asked = Date.now();
  const { answer: check, tries } = await waitForPage(origin, token, (n) => (generating = { step: "check", tries: n }));
  if (!check.ok) {
    const afterSec = Math.round((Date.now() - asked) / 1000);
    // Refused is the page answering; anything with no answer at all is a page that could not be reached.
    const reached = check.status !== undefined;
    say("warn", `the page did not take the new publishing token after ${plural(tries, "try", "tries")} over ${afterSec} s: it was not saved here, and publishing is stopped until a token is (${check.message})`);
    return { kind: "not-accepted", tries, afterSec, reached };
  }
  say("log", `the page took the new publishing token on try ${tries} of ${TOKEN_CHECK.tries}`);

  generating = { step: "save", tries };
  // A restore that began while the page was asked would be undone by this save, or undo it.
  if (stageplotsPublisher.restoring) {
    say("error", "the page took the new publishing token, but a config restore began, so it was not saved here. Publishing is stopped until a token is saved");
    return { kind: "save-failed", reason: "a config restore began" };
  }
  const previous = await secretsStore.getSecrets(PUBLISH_SECRET_SLOT);
  try {
    await savePublishToken(origin, token).catch((first: unknown) => {
      say("warn", `saving the new publishing token failed (${errorMessage(first)}); trying once more`);
      return savePublishToken(origin, token);
    });
  } catch (err) {
    await restoreSlot(PUBLISH_SECRET_SLOT, previous, "token");
    say("error", `the page took the new publishing token, but saving it here failed twice: ${errorMessage(err)}. Publishing is stopped until a token is saved`);
    return { kind: "save-failed", reason: replyMessage(err, hide) };
  }
  say("log", "the new publishing token is saved: ServiceCue and StagePlots publish with it from the next send");
  // The ServiceCue run holds the token it started with. Stage plots read it at each send; the old token reaches nothing
  // now, so there is no page to follow away from (null), only what waits to go again with the new one.
  await servicecuePublisher.apply();
  void stageplotsPublisher.pageSaved(null, origin);
  return { kind: "ok", at: Date.now() };
}

/** POST /api/servicecue/publish, one at a time. */
async function saveSettings(c: RouteCtx, body: SaveBody): Promise<void> {
  const { res } = c;
  const before = await servicecuePublishStore.load();
  const beforeParsed = parsePublishUrl(before.url);
  const beforeToken = beforeParsed.ok ? (await readPublishToken(beforeParsed.origin)).trim() : "";
  const hadToken = beforeParsed.ok && hasSecretValue(beforeToken);

  let url = before.url;
  if (typeof body.url === "string") {
    if (body.url.trim() === "") {
      url = "";
    } else {
      const parsed = parsePublishUrl(body.url);
      if (!parsed.ok) {
        error(res, parsed.message);
        return;
      }
      url = parsed.origin;
    }
  }
  const target = parsePublishUrl(url);

  const edit = tokenEdit(body.token, checkPublishToken);
  if (edit.kind === "invalid") {
    error(res, edit.message);
    return;
  }
  const newToken = edit.kind === "set" ? edit.text : null;
  let clearToken = edit.kind === "clear";
  // The token belongs to the address it was saved for. Another address with no token in the same request leaves with none.
  const sameAddress = beforeParsed.ok && target.ok && target.origin === beforeParsed.origin;
  if (!sameAddress && newToken === null) clearToken = true;
  if (newToken !== null && !target.ok) {
    error(res, "Enter the page address with the token: a token is saved for one address.");
    return;
  }
  const willHaveToken = newToken !== null || (hadToken && sameAddress && !clearToken);

  // An address cleared in this very request switches publishing off with it: there is nowhere left to send to.
  // Asking to switch on with none is refused.
  const clearedAddress = typeof body.url === "string" && url === "";
  const enabled = clearedAddress ? false : (body.enabled ?? before.enabled);
  if (enabled && (!target.ok || !willHaveToken)) {
    error(res, "Fill in the page address and the publishing token first.");
    return;
  }

  // Refused while a config restore lands: the stage plots publisher is paused then, and could not
  // take the old page's links down with the token this save is about to replace.
  if (stageplotsPublisher.restoring) {
    const message = "A config restore is under way; try again once the server is back.";
    console.warn(`[publish] the Public link was not saved: ${scrub(message)}`);
    json(res, { error: message }, 503);
    return;
  }

  // The token and its address in one write, then the settings. If the second fails the first is put back, so a token
  // is never left beside an address it was not saved for; and a token read back for any address but its own reads as none.
  const previous = await secretsStore.getSecrets(PUBLISH_SECRET_SLOT);
  // The Cloudflare credentials are for the page they were saved with, too: another address leaves with none.
  const previousDeploy = await secretsStore.getSecrets(DEPLOY_SECRET_SLOT);
  const dropDeploy = !sameAddress && Object.keys(previousDeploy).length > 0;
  try {
    if (newToken !== null && target.ok) await savePublishToken(target.origin, newToken);
    else if (clearToken && Object.keys(previous).length > 0) await forgetPublishToken();
    if (dropDeploy) await forgetDeployCredentials();
    await servicecuePublishStore.save({ enabled, url });
  } catch (err) {
    await restoreSlot(PUBLISH_SECRET_SLOT, previous, "token");
    if (dropDeploy) await restoreSlot(DEPLOY_SECRET_SLOT, previousDeploy, "Cloudflare credentials");
    throw err;
  }
  if (dropDeploy) {
    // The operator's work, removed: said on the log and in the answer, which the card shows.
    console.warn(
      `[servicecue-deploy] the page address changed${beforeParsed.ok ? ` from ${scrub(new URL(beforeParsed.origin).host)}` : ""}${target.ok ? ` to ${scrub(new URL(target.origin).host)}` : " to none"}, so the Cloudflare account ID and API token saved for the old address were removed; the page is no longer updated from this server until new ones are entered`,
    );
    await servicecueDeployer.credentialsChanged();
  }

  // Published stage plots follow the page: each venue moves to a new address, and what is left on
  // the old one is removed with its token, which only this request still holds. In the
  // background, since a move uploads every background and would hold this answer past the card's
  // wait; the publisher hands the old token on to every step, never rejects, and leaves each
  // failure on the StagePlots card as the venue's last error (stageplots-publish.ts pageSaved).
  const oldPage = beforeParsed.ok && hadToken ? { origin: beforeParsed.origin, token: beforeToken } : null;
  void stageplotsPublisher.pageSaved(oldPage, target.ok ? target.origin : null);

  const { dropped } = await servicecuePublisher.apply({ dropCopy: before.enabled && !enabled });
  json(res, await settingsDto(dropped, dropDeploy));
}
