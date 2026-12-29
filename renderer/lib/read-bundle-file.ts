/**
 * Read a picked export file and refuse, by name, one that is not of a kind
 * wanted: picking the config snapshot where a view export belongs is the likely
 * mistake, and the operator should learn that without a round trip (the server
 * refuses it too). `what` finishes the sentence: "a video feeds export".
 * `instead` is what to say of a kind the operator is likely to pick by mistake.
 * Throws an Error whose message is fit to show; a kind the file names is cut at
 * 60 characters so a hostile file cannot fill the screen.
 */
export async function readBundleFile<T extends { kind?: unknown }>(
  file: File,
  kinds: string | readonly string[],
  what: string,
  instead: ReadonlyMap<unknown, string> = new Map(),
): Promise<T> {
  let bundle: T;
  try {
    bundle = JSON.parse(await file.text()) as T;
  } catch {
    throw new Error(`That file is not JSON, so it is not ${what}.`);
  }
  const kind = bundle?.kind;
  if (typeof kind !== "string" || !(typeof kinds === "string" ? [kinds] : kinds).includes(kind)) {
    throw new Error(instead.get(kind) ?? `That is a "${String(kind ?? "unknown").slice(0, 60)}" file, not ${what}.`);
  }
  return bundle;
}
