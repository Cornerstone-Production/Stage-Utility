// parse-json.ts — JSON.parse whose failure says where, never what.
//
// V8's own SyntaxError quotes the text around the fault:
//
//   Unexpected token 'P', ..."secret": PLAINTEXT-"... is not valid JSON
//
// and the text is often a credential. settings.json holds credentials not yet
// moved into secrets.bin, a config snapshot carries settings.json whole, and a
// token endpoint's answer is the token. That message reached /log by every road
// an error takes: logged as it stood, as a store error's cause, through a
// rejection a caller logged, and in a reply. So the error this throws carries a
// fixed sentence, what was being read, and at most the line and column, and no
// cause. log-injection.test.ts holds every JSON.parse and Response.json() under
// main/ to this module or to a catch that never names the error.

/** A parse failure that names no part of the text. */
export class JsonParseError extends SyntaxError {
  constructor(
    what: string,
    /** Where it broke, 1-based, when V8 said; null when it did not. */
    readonly line: number | null = null,
    readonly column: number | null = null,
  ) {
    super(`${what} is not valid JSON${line === null ? "" : ` (line ${line}, column ${column})`}`);
    this.name = "JsonParseError";
  }
}

// Anchored to the end of V8's message: the quoting form ends `is not valid JSON`,
// so a position spelled out inside the quoted text can never match.
const POSITION = / in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/;

// The form that quotes instead: the token, then up to CONTEXT characters either side
// of it, with `...` where the text was cut. It gives no position, and it is the form
// most corruption takes (an unquoted value, a truncated word).
const QUOTED = /^Unexpected token '([\s\S])', (\.\.\.)?"([\s\S]*)"(\.\.\.)? is not valid JSON$/;
const CONTEXT = 10;

/** Where the quoting form says it broke, found by locating its snippet in `text`, or
 *  null when that is not certain: a text short enough to be quoted whole, a snippet
 *  found twice, or one whose named character is not where the offset lands. */
function quotedOffset(message: string, text: string): number | null {
  const m = QUOTED.exec(message);
  if (!m) return null;
  const [, faultChar, cutBefore, snippet = "", cutAfter] = m;
  let start: number;
  if (cutBefore && cutAfter) {
    start = text.indexOf(snippet);
    if (start < 0 || start !== text.lastIndexOf(snippet)) return null;
  } else if (cutAfter) {
    // Cut only after: the snippet opens the text, and ends CONTEXT past the token.
    if (!text.startsWith(snippet)) return null;
    start = snippet.length - 2 * CONTEXT;
  } else if (cutBefore) {
    if (!text.endsWith(snippet)) return null;
    start = text.length - snippet.length;
  } else {
    return null;
  }
  const pos = start + CONTEXT;
  return text[pos] === faultChar ? pos : null;
}

/** `err`'s fault as a JsonParseError: only an offset is taken from its message, and
 *  the snippet it quotes is dropped once that offset is found. */
function faultIn(err: unknown, text: string, what: string): JsonParseError {
  const message = err instanceof Error ? err.message : "";
  const at = POSITION.exec(message);
  const found = at ? Math.min(Number(at[1]), text.length) : quotedOffset(message, text);
  if (found === null) return new JsonParseError(what);
  const before = text.slice(0, found);
  const line = before.split("\n").length;
  return new JsonParseError(what, line, found - before.lastIndexOf("\n"));
}

/** `JSON.parse(text)`, throwing a JsonParseError naming `what` and no part of the text. */
export function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw faultIn(err, text, what);
  }
}

/** A response's body as JSON, in place of `res.json()`: a failure is a JsonParseError naming `what`. */
export async function parseJsonResponse(res: Pick<Response, "text">, what: string): Promise<unknown> {
  return parseJson(await res.text(), what);
}
