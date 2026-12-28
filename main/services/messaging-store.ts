// messaging-store.ts — the groups, quick messages and quick replies an operator
// sets up for stage messages.
//
// "config" because operators typed it: losing it to a reinstall is losing their work
// (messages themselves are runtime, in messages-store.ts).
//
// Group ids are issued here only, and an id off the wire goes through GROUP_ID and a
// Map, never a property name. A screen's `Output.groups` names them, so renaming a
// group changes `name` only.
//
// An entry of the file the reader cannot use (not an object, no id, an id this app
// did not issue, a field of the wrong shape, a name taken, a list past its cap) is
// left out of the config, named on /log by its place, id and name, and written back
// as it is, in its place, by every save (PROBLEMS, keepUnreadableEntriesIn). Only a
// quick reply that repeats an earlier one is read once, and saved once.

import { randomBytes } from "node:crypto";

import {
  DEFAULT_QUICK_MESSAGES,
  DEFAULT_QUICK_REPLIES,
  EVERYONE,
  GROUP_ID,
  GROUPS_MAX,
  GROUP_NAME_MAX,
  MESSAGE_MAX,
  QUICK_MESSAGES_MAX,
  QUICK_REPLIES_MAX,
  QUICK_REPLY_MAX,
  type MessageGroup,
  type MessagingConfig,
} from "../types/messages.js";
import { DataStore, keepUnreadableEntriesIn } from "./data-store.js";
import { isRecord } from "../types/is-record.js";
import { asObject, checked, restoreKept, restoredAround } from "./restore-check.js";
import { unreadIn, whichEntry, type EntryProblem } from "./kept-entries.js";
import { MessageRefused, checkedText, fittedText } from "./message-rules.js";
import { plural } from "./plural.js";
import { scrub } from "./scrub.js";

/**
 * The config this was based on is not the stored one any more: another window
 * saved first. Routes answer it 409; nothing was changed.
 */
export class MessagingConflict extends Error {
  constructor() {
    super("The groups and quick messages were changed in another window. Reload and try again.");
    this.name = "MessagingConflict";
  }
}

function defaults(): MessagingConfig {
  return {
    version: 0,
    groups: [],
    quickMessages: [...DEFAULT_QUICK_MESSAGES],
    quickReplies: [...DEFAULT_QUICK_REPLIES],
  };
}

function copyOf(config: MessagingConfig): MessagingConfig {
  return {
    version: config.version,
    groups: config.groups.map((g) => ({ id: g.id, name: g.name })),
    quickMessages: [...config.quickMessages],
    quickReplies: [...config.quickReplies],
  };
}

// ── The rules, once ───────────────────────────────────────────────────────
//
// Each checks ONE entry and throws MessageRefused. A PUT lets it propagate; reading
// the file catches it per entry, and the store keeps that entry aside in the file.
// They only read the sets given: the caller adds an entry's name and id once every
// check has passed.

/** A group's name, against the lower-cased names the groups before it hold. */
function checkedGroupName(raw: unknown, seen: ReadonlySet<string>, kept: readonly string[] = []): string {
  const name = checkedText(raw, "a group name", GROUP_NAME_MAX, { kept });
  const key = name.toLowerCase();
  if (key === EVERYONE) throw new MessageRefused(`"${name}" is built in; pick another group name`);
  if (seen.has(key)) throw new MessageRefused(`two groups are named "${name}" (names are not case-sensitive)`);
  return name;
}

/** A group's id, as the server issues them, against the ids the groups before it hold. */
function checkedGroupId(raw: unknown, seen: ReadonlySet<string>): string {
  if (typeof raw !== "string" || !GROUP_ID.test(raw)) throw new MessageRefused("a group id is not one this app issued");
  if (seen.has(raw)) throw new MessageRefused(`the group id ${raw} appears twice`);
  return raw;
}

function groupRow(entry: unknown): { id?: unknown; name?: unknown } {
  if (entry === null || typeof entry !== "object") throw new MessageRefused("every group must be { name } or { id, name }");
  return entry as { id?: unknown; name?: unknown };
}

/** Run `check`; what it returns, or the reason it refused. Anything but a refusal is a bug and propagates. */
function attempt<T>(check: () => T): { value: T } | { why: string } {
  try {
    return { value: check() };
  } catch (err) {
    if (err instanceof MessageRefused) return { why: err.message };
    throw err;
  }
}

/** How the reader takes one entry of a list: what it reads as, why it cannot, or a quick reply it already holds. */
type Verdict<T> = { value: T } | { why: string } | { repeat: T };
/** A text the reader made pass the character rule, which a file saved before it may break. */
type OnFitted = (what: string, value: string) => void;

const fitted = (v: unknown, multiline: boolean, what: string, onFitted?: OnFitted): unknown => {
  if (typeof v !== "string") return v;
  const f = fittedText(v, multiline);
  if (f !== v) onFitted?.(what, v);
  return f;
};

/** Each group of a stored list, in order, read against the groups before it that read. */
function readGroups(list: readonly unknown[], onFitted?: OnFitted): Verdict<MessageGroup>[] {
  const ids = new Set<string>();
  const names = new Set<string>();
  return list.map((entry) => {
    const result = attempt((): MessageGroup => {
      if (ids.size >= GROUPS_MAX) throw new MessageRefused(`groups can hold at most ${GROUPS_MAX}`);
      const row = groupRow(entry);
      return { id: checkedGroupId(row.id, ids), name: checkedGroupName(fitted(row.name, false, "a group name", onFitted), names) };
    });
    if ("value" in result) {
      ids.add(result.value.id);
      names.add(result.value.name.toLowerCase());
    }
    return result;
  });
}

interface TextList {
  what: string;
  whats: string;
  max: number;
  each: number;
  multiline: boolean;
  /** Each text once: a quick reply the list already holds is read once, not refused. */
  once: boolean;
}

const QUICK_MESSAGES: TextList = { what: "quick message", whats: "quick messages", max: QUICK_MESSAGES_MAX, each: MESSAGE_MAX, multiline: true, once: false };
const QUICK_REPLIES: TextList = { what: "quick reply", whats: "quick replies", max: QUICK_REPLIES_MAX, each: QUICK_REPLY_MAX, multiline: false, once: true };

/** Each text of a stored list, in order, read against the texts before it that read. */
function readTexts(list: readonly unknown[], spec: TextList, onFitted?: OnFitted): Verdict<string>[] {
  const kept: string[] = [];
  return list.map((entry): Verdict<string> => {
    const result = attempt(() => checkedText(fitted(entry, spec.multiline, `a ${spec.what}`, onFitted), `a ${spec.what}`, spec.each, { multiline: spec.multiline }));
    if (!("value" in result)) return result;
    // A repeat before the cap: it takes no place, so a reply kept past the cap and
    // typed again since is read once, and saved once, not kept aside a second time.
    if (spec.once && kept.includes(result.value)) return { repeat: result.value };
    if (kept.length >= spec.max) return { why: `${spec.whats} can hold at most ${spec.max}` };
    kept.push(result.value);
    return result;
  });
}

const READERS = {
  groups: readGroups,
  quickMessages: (list: readonly unknown[], onFitted?: OnFitted) => readTexts(list, QUICK_MESSAGES, onFitted),
  quickReplies: (list: readonly unknown[], onFitted?: OnFitted) => readTexts(list, QUICK_REPLIES, onFitted),
};

/**
 * Why the reader cannot use an entry, per list: the store keeps each such entry
 * aside, in its place, and writes it back on every save (keepUnreadableEntriesIn),
 * and a restore takes it as it is (restoreKept). A list's verdicts are read once
 * per list, as each depends on the entries before it.
 */
const PROBLEMS: Record<keyof typeof READERS, EntryProblem> = {
  groups: problemOf(READERS.groups),
  quickMessages: problemOf(READERS.quickMessages),
  quickReplies: problemOf(READERS.quickReplies),
};

function problemOf(read: (list: readonly unknown[]) => Verdict<unknown>[]): EntryProblem {
  const verdicts = new WeakMap<readonly unknown[], Verdict<unknown>[]>();
  return (_entry, at, list) => {
    let ofList = verdicts.get(list);
    if (!ofList) verdicts.set(list, (ofList = read(list)));
    const verdict = ofList[at];
    return verdict !== undefined && "why" in verdict ? verdict.why : null;
  };
}

/**
 * Read what a file held, total: it runs on whatever messaging.json contains, less
 * the entries the store keeps aside (PROBLEMS), which the store names on its own
 * line and writes back on every save. Sets `readClean` only when the groups came
 * back whole.
 */
function readFile(parsed: unknown): MessagingConfig {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn("[messages] messaging.json is not an object; using the defaults");
    return defaults();
  }
  const { config, skipped, repeated, fitted: fits } = readEntries(parsed as Record<string, unknown>);
  if (fits.length > 0) {
    console.warn(`[messages] messaging.json: ${scrub(`${fits.length} text(s) held a control character or direction override, read as one that does not: ${fits.map((f) => f.what).join(", ")}`, 600)}`);
  }
  if (skipped.length > 0) {
    console.warn(
      `[messages] messaging.json: left out ${scrub(plural(skipped.length, "entry", "entries"))} that break a rule: ${scrub(skipped.join(", "), 600)}`,
    );
  }
  if (repeated.length > 0) {
    console.warn(`[messages] messaging.json: ${scrub(`kept once the quick replies listed more than once: ${repeated.join(", ")}`, 600)}`);
  }
  readClean = skipped.length === 0 && Array.isArray((parsed as Record<string, unknown>).groups);
  return config;
}

/**
 * A restored file is restored around, not refused: an entry the store keeps aside
 * (PROBLEMS) is restored as it is and named on the restore's kept notice
 * (restoreKept); a text readFile would fit, or a field that is not a list, stays in
 * the file as it is, for readFile to do that on every read, and each is said on a
 * [config-snapshot] line. Only a file that is not an object is refused. Not
 * validate(): a restore replaces, it does not edit, so no version check.
 */
const restoreCheck = checked((parsed, _leaveOut, keptAsIs) => {
  const raw = asObject(parsed, "the messaging config");
  const readable: Record<string, unknown> = { ...raw };
  for (const [field, problem] of Object.entries(PROBLEMS)) {
    const list = raw[field];
    if (!Array.isArray(list)) continue;
    const kept = new Set(unreadIn(list, problem).map(({ at }) => at));
    restoreKept(list, `messaging.json's ${field}`, "messages", problem, keptAsIs, (entry) => entry);
    readable[field] = list.filter((_, at) => !kept.has(at));
  }
  const { skipped, fitted: fits } = readEntries(readable);
  for (const f of fits) restoredAround("messages", f.what, f.value, "read as the same text with each control character a space");
  for (const why of skipped) restoredAround("messages", "an entry of messaging.json", why, "kept as it is, for the reader to leave out");
  return parsed;
});

/**
 * Every entry of a messaging file the reader takes, a line for each it cannot
 * (none once the store has kept those aside, but for a field that is not a list),
 * and each quick reply kept once that the file listed more than once. A save before
 * replies had to differ could write one, so it is not a reason to refuse a restore.
 */
function readEntries(raw: Record<string, unknown>): {
  config: MessagingConfig;
  skipped: string[];
  repeated: string[];
  /** The texts made to pass the character rule, which a file saved before it may break. */
  fitted: { what: string; value: string }[];
} {
  const out = defaults();
  const skipped: string[] = [];
  const repeated: string[] = [];
  const fits: { what: string; value: string }[] = [];
  const onFitted: OnFitted = (what, value) => fits.push({ what, value });
  if (typeof raw.version === "number" && Number.isSafeInteger(raw.version) && raw.version > 0) out.version = raw.version;

  // A field that is there but is not a list is named, like any other bad shape.
  // Absent is fine: it is what a file written before the field existed holds.
  const notAList = (field: string) => {
    if (raw[field] !== undefined && !Array.isArray(raw[field])) skipped.push(`${field}: not a list`);
  };
  notAList("groups");
  notAList("quickMessages");
  notAList("quickReplies");

  const take = <T>(list: unknown, read: (list: readonly unknown[], onFitted?: OnFitted) => Verdict<T>[], fallback: T[], where: string, noun?: string): T[] => {
    if (!Array.isArray(list)) return fallback;
    return read(list, onFitted).flatMap((verdict, at) => {
      if ("value" in verdict) return [verdict.value];
      if ("repeat" in verdict) repeated.push(String(verdict.repeat));
      // Named by its place, id and name (whichEntry), never by what it holds.
      else skipped.push(`${whichEntry(where, at, list[at], noun)}: ${verdict.why}`);
      return [];
    });
  };
  out.groups = take(raw.groups, READERS.groups, out.groups, "", "group");
  out.quickMessages = take(raw.quickMessages, READERS.quickMessages, out.quickMessages, `a ${QUICK_MESSAGES.what}:`);
  out.quickReplies = take(raw.quickReplies, READERS.quickReplies, out.quickReplies, `a ${QUICK_REPLIES.what}:`);
  return { config: out, skipped, repeated, fitted: fits };
}

/** Whether memory holds what messaging.json held, whole, or a valid config since saved. Set by readFile. */
let readClean = false;

/** What the store keeps aside of each list, as `keepUnreadableEntriesIn` holds it: each entry and its place. */
type Kept = Partial<Record<keyof typeof READERS, { at: number; entry: unknown }[]>>;

const keepLists = keepUnreadableEntriesIn<MessagingConfig>("messaging.json", "messages", PROBLEMS);
/** What the last split of the file kept aside, the same object the store writes back on every save. Stale once a read finds no file: see keptGroupIds. */
let keptNow: Kept | undefined;

const store = new DataStore<MessagingConfig>("messaging.json", defaults(), "config", {
  normalize: readFile,
  restoreCheck,
  // An entry no reader can use is kept in the file, in its place, not dropped by the next save.
  keep: {
    ...keepLists,
    split(parsed) {
      const split = keepLists.split(parsed);
      keptNow = split.kept as Kept | undefined;
      return split;
    },
    join(value, kept) {
      return keepLists.join(value, withoutRetyped(value, kept as Kept));
    },
  },
});

/**
 * `kept`, less each quick message or reply kept aside that is a text the save
 * already holds: one kept only for the cap that the operator has since typed
 * again. Written back as well, the file would hold it twice, and a later save
 * that removes the one typed would bring the kept copy back. Taken out of `kept`
 * itself, the set the store writes back, so it stays out. Groups are not: a
 * kept group has its own id, which screens may hold.
 */
function withoutRetyped(value: MessagingConfig, kept: Kept): Kept {
  for (const [field, spec] of [["quickMessages", QUICK_MESSAGES], ["quickReplies", QUICK_REPLIES]] as const) {
    const held = kept[field];
    if (!held) continue;
    const dropped: string[] = [];
    for (let i = held.length - 1; i >= 0; i--) {
      const { at, entry } = held[i]!;
      const read = attempt(() => checkedText(fitted(entry, spec.multiline, ""), "", spec.each, { multiline: spec.multiline }));
      if (!("value" in read) || !value[field].includes(read.value)) continue;
      held.splice(i, 1);
      dropped.unshift(whichEntry("", at, entry));
    }
    if (held.length === 0) delete kept[field];
    if (dropped.length > 0) {
      console.log(`[messages] messaging.json's ${scrub(field)}: ${scrub(dropped.join(", "))}, kept aside past the cap, is a text this save holds, so it is written once`);
    }
  }
  return kept;
}

/** What get() answers synchronously. Set when a replace lands, so a failed write never shows. */
let mirror: MessagingConfig | null = null;

function adopt(config: MessagingConfig): void {
  mirror = copyOf(config);
  // An operator's validated save: whatever the file was before, this is it.
  readClean = true;
}

/**
 * Say each entry kept aside that the save just written makes readable: a second
 * group with an id whose first this save deleted, a group or text past a cap a
 * deletion made room for, a name freed by a rename. It stays kept until the file
 * is next read (a restart or a restore), and then is in the config: never in
 * silence. Placed as the store's join places it, at its place or the end.
 */
function sayPromoted(saved: MessagingConfig): void {
  if (!keptNow) return;
  for (const field of Object.keys(READERS) as (keyof typeof READERS)[]) {
    const held = keptNow[field];
    if (!held) continue;
    const list: unknown[] = [...saved[field]];
    const places = held.map(({ at, entry }) => {
      const place = Math.min(at, list.length);
      list.splice(place, 0, entry);
      return place;
    });
    const verdicts = READERS[field](list);
    const now = places.flatMap((place) => ("value" in verdicts[place]! ? [whichEntry("", place, list[place])] : []));
    if (now.length > 0) {
      console.log(`[messages] messaging.json's ${scrub(field)}: ${scrub(now.join(", "), 600)}, kept aside until this save, reads now; it is in the config from the next read of the file (a restart or a restore)`);
    }
  }
}

function newGroupId(taken: ReadonlySet<string>): string {
  for (;;) {
    const id = `g-${randomBytes(4).toString("hex")}`;
    if (!taken.has(id)) return id;
  }
}

function asList(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new MessageRefused(`${field} (array) is required`);
  if (value.length > max) throw new MessageRefused(`${field} can hold at most ${max} (this has ${value.length})`);
  return value;
}

/**
 * The strict reading of a body, for PUT: throws MessageRefused naming the first
 * thing wrong, or MessagingConflict when built from another version. An id nobody
 * issued is refused, or a stale page could bring a deleted group back.
 */
function validate(input: unknown, current: MessagingConfig): MessagingConfig {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new MessageRefused("body must be { version, groups, quickMessages, quickReplies }");
  }
  const body = input as Record<string, unknown>;
  // First: a stale body is stale whatever else is wrong with it, and "reload" helps.
  if (typeof body.version !== "number") {
    throw new MessageRefused("version (number) is required: send the version the config was read at");
  }
  if (body.version !== current.version) throw new MessagingConflict();
  const known = new Set(current.groups.map((g) => g.id));
  const taken = new Set(known);
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  const groups: MessageGroup[] = asList(body.groups, "groups", GROUPS_MAX).map((entry) => {
    const row = groupRow(entry);
    const name = checkedGroupName(row.name, seenNames, current.groups.map((g) => g.name));
    let id: string;
    if (row.id === undefined) {
      id = newGroupId(taken);
      taken.add(id);
    } else {
      id = checkedGroupId(row.id, seenIds);
      if (!known.has(id)) throw new MessageRefused(`no group has the id ${id}; reload and try again`);
    }
    seenNames.add(name.toLowerCase());
    seenIds.add(id);
    return { id, name };
  });

  const quickMessages = asList(body.quickMessages, "quickMessages", QUICK_MESSAGES_MAX).map((t) =>
    checkedText(t, "a quick message", MESSAGE_MAX, { multiline: true, kept: current.quickMessages }),
  );
  // Each reply once: a second button with the same words answers nothing new, and
  // the console keys its buttons by them. Quick messages may repeat: one only fills
  // the composer's box.
  const quickReplies: string[] = [];
  for (const entry of asList(body.quickReplies, "quickReplies", QUICK_REPLIES_MAX)) {
    const text = checkedText(entry, "a quick reply", QUICK_REPLY_MAX, { kept: current.quickReplies });
    if (quickReplies.includes(text)) throw new MessageRefused(`"${text}" is already a quick reply`);
    quickReplies.push(text);
  }
  return { version: current.version + 1, groups, quickMessages, quickReplies };
}

export const messagingStore = {
  /** Read the file into memory. Idempotent, and safe to call concurrently. */
  async init(): Promise<void> {
    if (!mirror) mirror = copyOf(await store.load());
  },

  /**
   * Whether the config was read whole (or saved since), with no entry kept aside
   * in the file. Ask before DELETING something the config does not mention:
   * defaults mention nothing, and a group kept aside is not in the config.
   */
  readCleanly(): boolean {
    return readClean && !store.keepsAside();
  },

  /**
   * The text ids of the groups the file holds that the store keeps aside. A screen
   * that names one keeps it: the group is still the operator's, read again once
   * its entry is fixed.
   */
  keptGroupIds(): Set<string> {
    // keepsAside first: a read that found no file, or one moved aside, runs no split.
    if (!store.keepsAside()) return new Set();
    return new Set((keptNow?.groups ?? []).flatMap(({ entry }) => (isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [])));
  },

  /** Read the file again, discarding what is in memory: after a restore. */
  async reload(): Promise<void> {
    readClean = false;
    mirror = null;
    mirror = copyOf(await store.reload());
  },

  /** The config as loaded, a copy. Before init() this is the defaults, so callers that decide from it init() first. */
  get(): MessagingConfig {
    return copyOf(mirror ?? defaults());
  },

  /**
   * Replace the whole config: the stored config, the groups gone, and whether
   * anything `messages:state` carries changed. Refuses with MessageRefused or
   * MessagingConflict. Validated and diffed inside store.update, so a failed write
   * never shows.
   */
  async replace(input: unknown): Promise<{ config: MessagingConfig; removed: MessageGroup[]; stateChanged: boolean }> {
    let removed: MessageGroup[] = [];
    let stateChanged = false;
    const stored = await store.update((current) => {
      const next = validate(input, current);
      const kept = new Set(next.groups.map((g) => g.id));
      removed = current.groups.filter((g) => !kept.has(g.id));
      // Not `version`: a save that changed nothing a screen draws sends no frame.
      stateChanged =
        JSON.stringify([current.groups, current.quickMessages, current.quickReplies]) !==
        JSON.stringify([next.groups, next.quickMessages, next.quickReplies]);
      return next;
    });
    adopt(stored);
    sayPromoted(stored);
    return { config: copyOf(stored), removed, stateChanged };
  },
};
