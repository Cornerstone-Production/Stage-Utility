// automation-routes.ts — rules, registries, settings, activity log.
//
// Every route must finish responding before it returns (see RouteCtx).

import { isRecord } from "../../types/is-record.js";
import { type RouteCtx, error, json, readObjectBody, replyFailure, typedFields } from "./context.js";
import { replyMessage } from "../reply-error.js";
import { AUTOMATION_ACTIONS } from "../automation-actions.js";
import { invokeAction } from "../action-invoke.js";
import { AUTOMATION_CONDITIONS } from "../automation-conditions.js";
import { automationEngine } from "../automation-engine.js";
import { automationLog } from "../automation-log.js";
import { AUTOMATION_TRIGGERS } from "../automation-triggers.js";
import {
  conditionValueProblem,
  fieldsNeedAttention,
  paramProblem,
  ruleIssues,
  type RuleIssue,
  type RuleStepsLike,
  type StepSpecLookup,
} from "../automation-param-validation.js";
import { reservedCueNames } from "../builtin-cues.js";
import { cueUsage, ownerHolds } from "../button-ownership.js";
import { viewsStore } from "../views-store.js";
import { cueManifest } from "../cue-manifest.js";
import { planOwnedPress, rewriteOf, type DraftButton, type OwnedPressRequest } from "../owned-press-plan.js";
import type { OwnedBy } from "../../types/automation.js";
import { bearerOf, cueTokens, isSameOriginBrowser, refusalReason } from "../cue-tokens.js";
import { propresenterManager } from "../propresenter-service.js";
import { isCooldown } from "../rule-steps.js";
import { scrub } from "../scrub.js";
import { stageController } from "../stage-controller.js";

/** Strip functions — didFire/holds/run cannot cross the wire. */
const shape = (o: Record<string, { id: string; label: string; params: unknown; help?: string }>) =>
  Object.values(o).map(({ id, label, params, help }) => ({ id, label, params, help }));

/**
 * Every trigger/condition/action's own label and params, off the SAME three
 * registries the engine fires from — not a copy, so a param added to a
 * provider is validated here the moment it exists.
 */
const specLookup: StepSpecLookup = (kind, id) => {
  const def =
    kind === "trigger" ? AUTOMATION_TRIGGERS[id] : kind === "condition" ? AUTOMATION_CONDITIONS[id] : AUTOMATION_ACTIONS[id];
  return def ? { label: def.label, params: def.params } : null;
};

/**
 * A rule's issues against the CURRENT registry — authoritative, so a stale
 * browser tab holding an old registry cannot save around a field this
 * version now requires. Never mutates anything; a caller decides what to do
 * with an empty or non-empty result. See docs/automation.md.
 */
function issuesFor(rule: RuleStepsLike): RuleIssue[] {
  return ruleIssues(rule, specLookup);
}

/**
 * What the rules list marks a STORED rule as needing: issuesFor, plus a step
 * this build has no entry for (a hand-edited file, a removed integration),
 * since such a rule can never run. Not on a save, where the editor judges a
 * draft without it and would be left with a rule turned off and no field marked.
 */
function listedIssues(rule: RuleStepsLike): RuleIssue[] {
  return ruleIssues(rule, specLookup, { unknownSteps: true });
}

/** One trigger, condition or action as the engine reads it: a string `id` and a
 *  params object. A missing `params` is `{}`; anything else wrong is the sentence. */
function stepOf(field: string, v: unknown): { id: string; params: Record<string, unknown> } | string {
  if (!isRecord(v) || typeof v.id !== "string" || !v.id.trim()) {
    return `body.${field} must be an object with a string id`;
  }
  if (v.params === undefined) return { ...v, id: v.id, params: {} };
  if (!isRecord(v.params)) return `body.${field}.params must be an object`;
  return { ...v, id: v.id, params: v.params };
}

/**
 * The name, flags and steps of a rule body, checked and normalised BEFORE anything reads them:
 * the engine, ruleIssues and the validators all assume trigger and action are
 * objects and conditions an array, so a body that is not is the caller's
 * mistake, a 400 here, not a TypeError out of them.
 *
 * Only the keys the body carries are judged, so a PATCH is held to what it
 * changes. `conditions` is optional on a create, per docs/automation.md ("zero or
 * more"): `forCreate` saves a missing one as [].
 *
 * One of three places a rule's shape is checked: rulesRestoreCheck in
 * automation-store.ts is another, for a restored file, and withSteps in
 * rule-steps.ts the third, for whatever the file holds at boot. Change one,
 * change all three.
 */
function normalizeSteps(
  body: Record<string, unknown>,
  forCreate: boolean,
): { body: Record<string, unknown> } | { problem: string } {
  // Required on a create. A name of only spaces lists as an empty row in Automation.
  if ((forCreate || "name" in body) && (typeof body.name !== "string" || !body.name.trim())) {
    return { problem: "body.name must be text that is not blank" };
  }
  for (const key of ["enabled", "oncePerService"] as const) {
    if (key in body && typeof body[key] !== "boolean") return { problem: `body.${key} must be true or false` };
  }
  if ("cooldownSec" in body && !isCooldown(body.cooldownSec)) {
    return { problem: "body.cooldownSec must be a number of seconds, 0 or more" };
  }
  const out = { ...body };
  for (const key of ["trigger", "action"] as const) {
    if (!(key in body)) continue;
    const step = stepOf(key, body[key]);
    if (typeof step === "string") return { problem: step };
    out[key] = step;
  }
  if ("conditions" in body) {
    if (!Array.isArray(body.conditions)) return { problem: "body.conditions must be an array" };
    const steps = [];
    for (const [i, c] of body.conditions.entries()) {
      const step = stepOf(`conditions[${i}]`, c);
      if (typeof step === "string") return { problem: step };
      const problem = conditionValueProblem(step.id, step.params);
      if (problem) return { problem };
      steps.push(step);
    }
    out.conditions = steps;
  } else if (forCreate) {
    out.conditions = [];
  }
  return { body: out };
}

/** A rule body read, object-checked and step-checked in one: null after a 400. */
async function readRuleBody(
  req: RouteCtx["req"],
  res: RouteCtx["res"],
  forCreate: boolean,
): Promise<Record<string, unknown> | null> {
  const raw = await readObjectBody(req, res);
  if (!raw) return null;
  const checked = normalizeSteps(raw, forCreate);
  if ("problem" in checked) {
    error(res, checked.problem);
    return null;
  }
  return checked.body;
}

/** POST and PATCH share this: a body with unresolved issues is force-saved OFF
 *  rather than as asked, per docs/automation.md — "saved turned off, it runs
 *  once these are fixed". */
function forcedOff(body: Record<string, unknown>, issues: RuleIssue[]): Record<string, unknown> {
  return issues.length > 0 ? { ...body, enabled: false } : body;
}

/** The one line POST and PATCH both log when a save lands with issues — kept
 *  in one place so the wording on /log cannot drift between the two routes. */
function logSavedOff(name: string, issues: RuleIssue[]): void {
  if (issues.length > 0) {
    console.log(`[automation] rule "${scrub(name)}" saved turned off: ${scrub(fieldsNeedAttention(issues.length))}`);
  }
}


// ── A Button's own command, in one request ───────────────────────────────────

/** The longest text a field of an owned-press request may hold, and the most Buttons of the unsaved layout it may list. */
const OWNED_TEXT_MAX = 200;
const OWNED_DRAFT_BUTTONS_MAX = 1000;

function ownedByOf(field: string, v: unknown): OwnedBy | string {
  if (!isRecord(v) || typeof v.viewId !== "string" || typeof v.objectId !== "string" || !v.viewId || !v.objectId) {
    return `body.${field} must be {viewId, objectId}, both text`;
  }
  if (v.viewId.length > OWNED_TEXT_MAX || v.objectId.length > OWNED_TEXT_MAX) return `body.${field} is too long`;
  return { viewId: v.viewId, objectId: v.objectId };
}

/** The request of POST /api/automation/owned-press, checked: the sentence for a bad one. */
function ownedPressRequest(body: Record<string, unknown>): OwnedPressRequest | string {
  const owner = ownedByOf("owner", body.owner);
  if (typeof owner === "string") return owner;
  if (typeof body.cue !== "string" || body.cue.length > OWNED_TEXT_MAX) return "body.cue must be text";
  if (body.label !== undefined && (typeof body.label !== "string" || body.label.length > OWNED_TEXT_MAX)) {
    return "body.label must be text";
  }
  if (!isRecord(body.target) || typeof body.target.name !== "string" || body.target.name.length > OWNED_TEXT_MAX) {
    return "body.target must be {name, action}";
  }
  const action = stepOf("target.action", body.target.action);
  if (typeof action === "string") return action;
  const rawButtons = body.draftButtons ?? [];
  if (!Array.isArray(rawButtons) || rawButtons.length > OWNED_DRAFT_BUTTONS_MAX) {
    return `body.draftButtons must be a list of at most ${OWNED_DRAFT_BUTTONS_MAX} Buttons`;
  }
  const draftButtons: DraftButton[] = [];
  for (const [i, u] of rawButtons.entries()) {
    const button = ownedByOf(`draftButtons[${i}]`, u);
    if (typeof button === "string") return button;
    const cue = (u as Record<string, unknown>).cue;
    if (typeof cue !== "string" || cue.length > OWNED_TEXT_MAX) return `body.draftButtons[${i}].cue must be text`;
    draftButtons.push({ ...button, cue });
  }
  return {
    owner,
    cue: body.cue,
    ...(body.label === undefined ? {} : { label: body.label as string }),
    target: { name: body.target.name, action: action as OwnedPressRequest["target"]["action"] },
    draftButtons,
  };
}

/** Two requests for one Button must not both read "no command yet" and each mint `btn_x`. */
let ownedPressChain: Promise<unknown> = Promise.resolve();
function inOrder<T>(job: () => Promise<T>): Promise<T> {
  const run = ownedPressChain.then(job, job);
  ownedPressChain = run.catch(() => undefined);
  return run;
}

type OwnedPressOutcome =
  | { status: 200 | 201; body: unknown }
  | { status: 409; body: Record<string, unknown> };

/** The 409 both branches answer with, and a line: a keepalive reply is read by nobody. */
function refusedForSetup(req: OwnedPressRequest, issues: RuleIssue[]): OwnedPressOutcome {
  console.warn(`[automation] refused a command for button ${scrub(req.owner.objectId)} on view ${scrub(req.owner.viewId)}: ${scrub(fieldsNeedAttention(issues.length))}`);
  return { status: 409, body: { error: "This rule needs setup before it can be turned on", code: "invalid-params", issues } };
}

/**
 * Point the Button's stored layout at its command, in the same request: the reply of a request
 * sent as the page closes is read by nobody, so a bind left to the browser never happened. The
 * command is made either way, so a failure is a warning in the reply and a line, not a refusal.
 * `layoutRev` is the layout's revision after the bind, when there was one.
 */
async function bindStored(req: OwnedPressRequest, cue: string): Promise<{ layoutRev?: number; warning?: string }> {
  try {
    const layoutRev = await stageController.bindButtonCue(req.owner, cue);
    return layoutRev === null ? {} : { layoutRev };
  } catch (err) {
    console.warn(`[automation] ${scrub(cue)} was written, but button ${scrub(req.owner.objectId)} on view ${scrub(req.owner.viewId)} could not be pointed at it in its saved layout: ${scrub(replyMessage(err))}`);
    return { warning: `This Button's command is saved, but its saved layout could not be pointed at it: ${replyMessage(err)}` };
  }
}

/** Read the rules, where each command is used and (for a new command) the manifest names fresh, decide, write, and bind the Button. */
async function writeOwnedPress(req: OwnedPressRequest): Promise<OwnedPressOutcome> {
  automationEngine.assertRulesRead();
  const usage = new Map(Object.entries(cueUsage(await viewsStore.loadStrict())));
  const plan = await planOwnedPress(req, { rules: automationEngine.listRules(), usage, manifest: () => cueManifest() });
  if (plan.kind === "update") {
    const existing = automationEngine.listRules().find((r) => r.id === plan.id)!;
    const issues = issuesFor({ ...existing, ...plan.patch } as unknown as RuleStepsLike);
    // Refused as a make is: a stale tab's action list can be older than this server's, and a
    // Button's command must not be saved turned off under it.
    if (issues.length > 0) return refusedForSetup(req, issues);
    await automationEngine.updateRule(plan.id, (rule) => rewriteOf(plan, rule));
    const rule = automationEngine.listRules().find((r) => r.id === plan.id)!;
    return { status: 200, body: { cue: plan.cue, rule: { ...rule, issues: issuesFor(rule) }, ...(await bindStored(req, plan.cue)) } };
  }
  const issues = issuesFor(plan.rule as unknown as RuleStepsLike);
  if (issues.length > 0) return refusedForSetup(req, issues);
  const made = await automationEngine.addRule(plan.rule);
  let handOverFailed: string | undefined;
  if (plan.handOver) {
    // Only now, with this Button's own command made: a handover that came first and then
    // lost the addRule left this Button on the other's rule with nobody owning it.
    try {
      await automationEngine.updateRule(plan.handOver.id, { ownedBy: plan.handOver.to });
    } catch (err) {
      console.warn(`[automation] ${scrub(plan.cue)} was made for its Button, but the rule it shared could not be given to the other Button: ${scrub(replyMessage(err))}`);
      handOverFailed = `This Button has its own command now, but the Button that shared the old one could not be given it: ${replyMessage(err)}`;
    }
  }
  const bound = await bindStored(req, plan.cue);
  const warning = [handOverFailed, bound.warning].filter(Boolean).join(" ");
  return { status: 201, body: { cue: plan.cue, rule: { ...made, issues }, ...bound, ...(warning ? { warning } : {}) } };
}

export async function automationRoutes(c: RouteCtx): Promise<void> {
  const { req, res, pathname, method } = c;

  // POST /api/action/invoke — { actionId, params? }
  // An operator pressed a control on a console. The SAME registry the automation
  // engine fires from: one place to add a capability, two ways to reach it.
  if (method === "POST" && pathname === "/api/action/invoke") {
    // A write from the app's own pages carries an Origin naming this server, and
    // remote-server has already refused it if that Origin was somebody else's —
    // so a browser here is an operator at the console and passes as it always
    // has. Anything else is curl, a script, or a voice assistant, and this route
    // runs actions that press buttons on real gear: it needs the same bearer
    // token a cue call needs. See isSameOriginBrowser. docs/reference/api.md.
    if (!isSameOriginBrowser(req.headers)) {
      const caller = await cueTokens.verify(bearerOf(req.headers.authorization));
      if (!caller) {
        console.warn(`[cues] refused POST /api/action/invoke: ${scrub(refusalReason(req.headers.authorization))}`);
        error(res, "A bearer token is required for a request with no Origin", 401);
        return;
      }
      console.log(`[cues] action/invoke by ${scrub(caller.label)}`);
    }
    const body = await readObjectBody(req, res);
    if (!body) return;
    if (typeof body.actionId !== "string") {
      error(res, "body.actionId (string) required");
      return;
    }
    const params = (body.params && typeof body.params === "object" && !Array.isArray(body.params))
      ? body.params as Record<string, unknown>
      : {};
    // The same check a rule save runs, so a blank, fractional or multi-line value
    // is refused here rather than read as something it is not. An unknown id has no
    // spec: invokeAction names it.
    const spec = Object.hasOwn(AUTOMATION_ACTIONS, body.actionId) ? AUTOMATION_ACTIONS[body.actionId] : undefined;
    const sentence = spec ? paramProblem(spec.params, params) : null;
    if (sentence) {
      console.warn(`[action] ${scrub(body.actionId)} refused: ${scrub(sentence)}`);
      error(res, sentence);
      return;
    }
    // invokeAction never throws: a failure returns { ok: false, detail } and is
    // reported to the operator rather than swallowed or turned into a 500.
    json(res, await invokeAction(body.actionId, params));
    return;
  }

  if (method === "GET" && pathname === "/api/automation/registry") {
    json(res, {
      triggers: Object.values(AUTOMATION_TRIGGERS).map(({ id, label, channel, params, help }) => ({ id, label, channel, params, help })),
      conditions: shape(AUTOMATION_CONDITIONS),
      actions: shape(AUTOMATION_ACTIONS),
      // The cue names the app ships, so the New cue dialog can derive a name
      // that is not one of them. The write path refuses these (assertCueValid),
      // but a name offered and then refused is a dialog that fails at Create.
      reservedCueNames: [...reservedCueNames()].sort(),
    });
    return;
  }

  // Options for params declaring optionsFrom: "plan-items". Served from the live
  // payload's own item clock rather than a fresh PCO call, so the dropdown offers
  // exactly what the trigger will match against — a title that appears here is one
  // the rule can actually fire on. Empty (never an error) when no plan is loaded:
  // the rule editor has to open regardless.
  if (method === "GET" && pathname === "/api/automation/plan-items") {
    const schedule = stageController.getLastLive()?.itemSchedule ?? [];
    // The VALUE is the title, not the id. Ids are new objects every plan, so an id
    // picked on Tuesday is dead by Sunday.
    json(res, { items: schedule.map((i) => ({ value: i.title, label: i.title, dueAt: i.dueAt, exact: i.exact })) });
    return;
  }

  // Options for params declaring optionsFrom: "propresenter-instances". The
  // manager's own list, so what the dropdown offers is exactly what a rule can
  // address — including the primary, whose id is "default" everywhere else a
  // layout object names an instance.
  if (method === "GET" && pathname === "/api/automation/propresenter-instances") {
    json(res, { items: propresenterManager.listInstances().map((i) => ({ value: i.id, label: i.name })) });
    return;
  }

  // Options for params declaring optionsFrom: "propresenter-macros", unioned by
  // NAME across every configured instance. The value IS the name: uuids are
  // per-machine and die on a re-import, so a macro picked on Tuesday would be
  // gone by Sunday — the same reasoning as plan-items above.
  //
  // Empty (never an error) when a booth machine is off: the rule editor has to
  // open regardless. The label says which instance a name is missing from, so
  // an operator can see that a macro only half the building has is only half
  // the building's.
  //
  // `unreachable` IS CARRIED, and was being destructured away. Two consequences,
  // the second worse than the first: a single-instance site with the machine off
  // rendered "Pick one…" and nothing else, with nothing anywhere saying why —
  // and with two instances where one is off, `instanceCount` counts every
  // instance with a target INCLUDING the one that did not answer, so every macro
  // the reachable machine reported was labelled "SONG INTRO (Main only)". That is
  // a positive false statement — the macro does not exist on the other machine —
  // when the truth is that the other machine was not asked successfully.
  //
  // So the suffix is suppressed outright while anything is unreachable. "Only"
  // is a claim about the machines that ANSWERED, and it cannot be made about a
  // set that is incomplete.
  if (method === "GET" && pathname === "/api/automation/propresenter-macros") {
    const { names, instanceCount, unreachable } = await propresenterManager.allMacros();
    const complete = unreachable.length === 0;
    json(res, {
      items: names.map(({ name, instances }) => ({
        value: name,
        label:
          complete && instanceCount > 1 && instances.length < instanceCount
            ? `${name} (${instances.join(", ")} only)`
            : name,
      })),
      // For the editor to say WHY a list is short or empty. Named instances, not
      // a count: "Overflow did not answer" is actionable and "1 unreachable" is not.
      unreachable,
    });
    return;
  }

  // GET's issues are read-only and computed fresh every call — never stored,
  // never written back. This is what lets a restore or an import land a rule
  // with problems exactly as saved (enabled, if that is what was saved) while
  // the list still shows "Needs setup": the badge comes from here, not from a
  // flag the write path set.
  if (method === "GET" && pathname === "/api/automation/rules") {
    // `ownerMissing` is computed here, never stored: whether a rule's Button is
    // still on its view is a fact about the views, which change without the rules
    // file hearing of it. Left off (not false) when the views could not be read,
    // because "its Button is gone" cannot be said of a list that was not read.
    const owned = automationEngine.listRules().some((r) => r.ownedBy);
    const views = owned && !viewsStore.unreadable() ? await viewsStore.load() : null;
    const rules = automationEngine.listRules().map((rule) => ({
      ...rule,
      issues: listedIssues(rule),
      ...(views && !ownerHolds(rule, views) ? { ownerMissing: true as const } : {}),
    }));
    json(res, { rules, settings: automationEngine.getSettings() });
    return;
  }

  if (method === "POST" && pathname === "/api/automation/rules") {
    const body = await readRuleBody(req, res, true);
    if (!body) return;
    if (!body.trigger || !body.action) {
      error(res, "body.trigger and body.action are required");
      return;
    }
    const issues = issuesFor(body as unknown as RuleStepsLike);
    // An explicit ask to CREATE it enabled while it still has issues is refused
    // outright — nothing this app creates today does that (New cue does not let
    // a step be passed with a required field empty, and the Companion imports
    // always fill every field), so this is a stale-tab or hand-built-request
    // backstop.
    if (issues.length > 0 && body.enabled === true) {
      json(res, { error: "This rule needs setup before it can be turned on", code: "invalid-params", issues }, 409);
      return;
    }
    // Otherwise issues never block the save — they force it OFF instead, per
    // docs/automation.md: "saved turned off, it runs once these are fixed".
    const toSave = forcedOff(body, issues);
    try {
      const rule = await automationEngine.addRule(toSave as never);
      logSavedOff(rule.name, issues);
      // The SAME shape GET's list items already carry (Rule & { issues }), not
      // a wrapper — a script reading `.id` or `.enabled` off what POST/PATCH
      // answer with must not break the moment this feature ships. The 409
      // refusal below is a different response entirely and keeps its own body.
      json(res, { ...rule, issues }, 201);
    } catch (err) {
      // A duplicate or malformed cue name is the caller's problem, not a 500.
      replyFailure(res, err);
    }
    return;
  }

  // POST /api/automation/owned-press — write the command that belongs to one Button.
  // The whole write (find the Button's rule, check nobody else presses it, rewrite it
  // or make a new one, hand the old one over) is one request, so a page that is closing
  // can send it. See owned-press-plan.ts.
  if (method === "POST" && pathname === "/api/automation/owned-press") {
    const raw = await readObjectBody(req, res);
    if (!raw) return;
    const request = ownedPressRequest(raw);
    if (typeof request === "string") {
      error(res, request);
      return;
    }
    try {
      const out = await inOrder(() => writeOwnedPress(request));
      json(res, out.body, out.status);
    } catch (err) {
      // A duplicate or refused command name is the caller's problem, as on POST /rules.
      console.warn(`[automation] could not write a command for button ${scrub(request.owner.objectId)} on view ${scrub(request.owner.viewId)}: ${scrub(replyMessage(err))}`);
      replyFailure(res, err);
    }
    return;
  }

  const idMatch = pathname.match(/^\/api\/automation\/rules\/([^/]+)$/);
  if (method === "PATCH" && idMatch) {
    const body = await readRuleBody(req, res, false);
    if (!body) return;
    const existing = automationEngine.listRules().find((r) => r.id === idMatch[1]);
    if (!existing) {
      error(res, `Automation: unknown rule ${idMatch[1]}`, 400);
      return;
    }
    const candidate = { ...existing, ...body } as unknown as RuleStepsLike;
    const issues = issuesFor(candidate);
    // The one refusal: a patch whose ONLY content is turning a broken rule ON
    // — the rules list's switch (`patch: { enabled: true }`, nothing else), or
    // an editor Save where nothing else was touched either. A patch that ALSO
    // fixes fields is a normal Save with the Enabled switch left on, and must
    // not be bounced just because one OTHER field is still bad — it saves,
    // turned off, same as any other save with issues (see below).
    //
    // This route is the ONLY caller that can reach here: the Companion
    // reconcile pass and the state-learning probe both patch a rule through
    // automationEngine.updateRule directly, never through HTTP, and neither
    // patch ever touches `enabled` — so a legacy rule this version newly
    // considers invalid keeps firing exactly as it did before this feature,
    // right up until an operator next saves or enables it by hand. That is
    // "enforced when next saved or enabled", not a regression on upgrade.
    //
    // Judged as the list judges the rule AFTER the patch. A step this build does
    // not have (no trigger, an unknown id) is refused on ANY patch that asks for
    // enabled: true, not only the switch's: forcing such a save off would mean the
    // plain issues, which cannot see it, and it saved turned on. A patch that
    // fixes the step in the same save is judged fixed, and turns on.
    const onlyAsksToEnable = body.enabled === true && Object.keys(body).length === 1;
    const listed = body.enabled === true ? listedIssues(candidate) : [];
    const unknownStep = listed.length > issues.length;
    if (listed.length > 0 && (onlyAsksToEnable || unknownStep)) {
      console.warn(
        `[automation] refused to enable "${scrub(existing.name)}": ${scrub(fieldsNeedAttention(listed.length))}`,
      );
      json(
        res,
        {
          error: `Can't turn on "${existing.name}": ${fieldsNeedAttention(listed.length)}. Open it to fix them.`,
          code: "invalid-params",
          issues: listed,
        },
        409,
      );
      return;
    }
    const patch = forcedOff(body, issues);
    try {
      await automationEngine.updateRule(idMatch[1], patch as never);
      const rule = automationEngine.listRules().find((r) => r.id === idMatch[1])!;
      logSavedOff(rule.name, issues);
      json(res, { ...rule, issues: listedIssues(rule) });
    } catch (err) {
      replyFailure(res, err);
    }
    return;
  }
  if (method === "DELETE" && idMatch) {
    json(res, await automationEngine.removeRule(idMatch[1]));
    return;
  }

  // POST /api/automation/rules/:id/run — { confirmed?: boolean }
  // Run the rule's action once, now. The row's Run button and the editor's Test
  // both land here; see AutomationEngine.runNow for what it bypasses and what it
  // still respects. Runs actions that press buttons on real gear, so it takes the
  // same caller check /api/action/invoke does: a browser on this server's own
  // page (logged as "console"), or a bearer token (logged under its label).
  const runMatch = pathname.match(/^\/api\/automation\/rules\/([^/]+)\/run$/);
  if (method === "POST" && runMatch) {
    let caller = "console";
    if (!isSameOriginBrowser(req.headers)) {
      const token = await cueTokens.verify(bearerOf(req.headers.authorization));
      if (!token) {
        console.warn(`[automation] refused POST ${scrub(pathname)}: ${scrub(refusalReason(req.headers.authorization))}`);
        error(res, "A bearer token is required for a request with no Origin", 401);
        return;
      }
      caller = token.label;
    }
    const body = await readObjectBody(req, res);
    if (!body) return;
    const result = await automationEngine.runNow(runMatch[1], { caller, confirmed: body.confirmed === true });
    if (result.status === 200) json(res, result.body);
    else error(res, result.body.error, result.status);
    return;
  }

  if (method === "GET" && pathname === "/api/automation/settings") {
    json(res, automationEngine.getSettings());
    return;
  }
  if (method === "POST" && pathname === "/api/automation/settings") {
    const body = await readObjectBody(req, res);
    if (!body) return;
    const patch = typedFields(res, body, { simulate: "boolean", disarmed: "boolean" });
    if (!patch) return;
    json(res, await automationEngine.setSettings(patch));
    return;
  }

  if (method === "GET" && pathname === "/api/automation/log") {
    json(res, { entries: automationLog.list() });
    return;
  }
  if (method === "DELETE" && pathname === "/api/automation/log") {
    await automationLog.clear();
    json(res, { ok: true });
    return;
  }
}
