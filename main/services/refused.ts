// refused.ts — a request the server refuses in words, and the status it answers.
//
// No imports, on purpose: servicecue-slug.ts holds a refusal and is also bundled into the
// browser, which cannot take reply-error.ts's filesystem imports.

/**
 * A request the server refuses in words: a body that breaks a rule, an id that names
 * nothing, a save made against an older copy. It carries the status it answers, so a
 * route lets it throw and the dispatcher replies with it (replyStatus). Only a subclass
 * declares one, so a stray `status` on an unrelated error still cannot read as a refusal.
 * A refusal that answers with a body (a `code`, `currentRev`, `screens`) is its own class.
 */
export class Refused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = new.target.name;
  }
}
