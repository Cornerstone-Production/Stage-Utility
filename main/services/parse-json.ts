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

/** `err`'s fault as a JsonParseError: only the offset is read from its message. */
function faultIn(err: unknown, text: string, what: string): JsonParseError {
  const at = err instanceof Error ? POSITION.exec(err.message) : null;
  if (!at) return new JsonParseError(what);
  const pos = Math.min(Number(at[1]), text.length);
  const before = text.slice(0, pos);
  const line = before.split("\n").length;
  return new JsonParseError(what, line, pos - before.lastIndexOf("\n"));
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
