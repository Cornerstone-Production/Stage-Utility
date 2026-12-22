// message-rules.ts — what stage messages refuse, said once.
//
// Shared by messaging-store and messages-service; routes answer MessageRefused 400.

import { fitOneLine, UNSAFE_TEXT } from "../types/is-record.js";
import { Refused } from "./refused.js";

/**
 * The caller's mistake rather than ours: a body the rules refuse. Routes answer
 * it 400 with the message; anything else that throws out of the stores is a
 * failed write and is not dressed up as one.
 */
export class MessageRefused extends Refused {}

/** A line break or tab: what a message body may hold that a one-line label may not. */
const BODY_WHITESPACE = /[\t\n\r]/g;

/** Whether `text` holds nothing UNSAFE_TEXT refuses, line breaks and tabs aside where `multiline`. */
function isSafe(text: string, multiline: boolean): boolean {
  return !UNSAFE_TEXT.test(multiline ? text.replace(BODY_WHITESPACE, "") : text);
}

/**
 * Text off the wire, trimmed: a string of 1 to `max` characters once trimmed, with
 * no control character or direction override in it (UNSAFE_TEXT). `what` names it
 * in the reason, as the subject of a sentence ("a group name", "from").
 *
 * One line unless `multiline`: a sender, a group name and a quick reply are labels
 * drawn on stage screens, and a message and a quick message are bodies, which may
 * break lines. `kept` is what is stored now: a value already held saves back
 * even where it breaks the character rule, which was added after it was saved.
 */
export function checkedText(
  value: unknown,
  what: string,
  max: number,
  opts: { multiline?: boolean; kept?: readonly string[] } = {},
): string {
  if (typeof value !== "string") throw new MessageRefused(`${what} must be text`);
  const text = value.trim();
  if (text.length < 1) throw new MessageRefused(`${what} cannot be empty`);
  if (text.length > max) throw new MessageRefused(`${what} is at most ${max} characters (this one is ${text.length})`);
  if (!isSafe(text, opts.multiline === true) && !opts.kept?.includes(text)) {
    throw new MessageRefused(`${what} must be ${opts.multiline ? "text with no control characters" : "one line of text"}`);
  }
  return text;
}

/**
 * `text` read from a file, made to pass checkedText's character rule: each control
 * character or direction override becomes a space, and a one-line label's runs of
 * space close up. Never refuses: the file may come from a build that held it to less.
 */
export function fittedText(text: string, multiline: boolean): string {
  if (isSafe(text, multiline)) return text;
  return multiline
    ? text.replace(new RegExp(`${UNSAFE_TEXT.source}`, "g"), (c) => (/[\t\n\r]/.test(c) ? c : " ")).trim()
    : fitOneLine(text, text.length);
}
