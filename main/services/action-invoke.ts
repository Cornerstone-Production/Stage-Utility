// One entry point for "an operator pressed a control on a console" — a layout
// button, a Companion key, or the HTTP route a bearer-token caller hits.
//
// Controls do not grow a parallel action list: they reference an ActionDef that
// already exists by id, the same one a rule's OWN action step names. That is
// the whole point of reusing the registry — one place to add a capability, two
// ways to reach it. A rule fire shares the lookup and the containment below
// (runAction) but not invokeAction's refusal line: the engine writes its own
// line on the Activity log (automationLog), so a rule fire is never silently
// unrecorded — it is just recorded differently from a press.

import { AUTOMATION_ACTIONS } from "./automation-actions.js";
import { errorMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import type { ActionResult } from "../types/automation.js";

/**
 * Look an action up and run it. NEVER throws: ActionDef already contracts never
 * to throw, and this does not trust that — a provider that breaks its contract
 * must fail this one press or rule, not take down the console the operator is
 * standing at mid-service. The failure is RETURNED so the caller can show it.
 * `known` is false for an id nothing registers (a layout saved against a build
 * that had an action this one does not), whose result is the refusal itself.
 */
export async function runAction(
  id: string,
  params: Record<string, unknown>,
  ctx: { simulate: boolean },
): Promise<{ result: ActionResult; known: boolean }> {
  const def = AUTOMATION_ACTIONS[id];
  if (!def) return { result: { ok: false, detail: `unknown action "${id}"` }, known: false };
  try {
    return { result: await def.run(params, ctx), known: true };
  } catch (e) {
    return { result: { ok: false, detail: errorMessage(e) }, known: true };
  }
}

/**
 * Run an action by id, for a PRESS.
 *
 * A refusal is ALSO logged, here rather than in each caller: this is the one
 * entry point every PRESS shares (see the file header), so logging here covers
 * a layout button, a Companion key and a future caller alike, rather than
 * depending on each one remembering to. Before this, a same-origin operator
 * pressing a refused layout button saw a toast and nothing else — no line on
 * /log, nothing in Activity — because the HTTP route only ever logged
 * non-same-origin (bearer-token) callers, and only who they were, never whether
 * the press actually did anything. Silent on success: a working console would
 * otherwise fill /log with a line per press.
 */
export async function invokeAction(
  id: string,
  params: Record<string, unknown> = {},
): Promise<ActionResult> {
  const { result } = await runAction(id, params, { simulate: false });
  if (!result.ok) console.warn(`[action] ${scrub(id)} refused: ${scrubCause(result.detail)}`);
  return result;
}
