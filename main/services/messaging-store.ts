// messaging-store.ts — the groups, quick messages and quick replies an operator
// sets up for stage messages.
//
// "config" because operators typed it: losing it to a reinstall is losing their work
// (messages themselves are runtime, in messages-store.ts).
//
// Group ids are issued here only, and an id off the wire goes through GROUP_ID and a
// Map, never a property name. A screen's `Output.groups` names them, so renaming a
// group changes `name` only.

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
import { DataStore } from "./data-store.js";
import { asObject, checked, restoredAround } from "./restore-check.js";
import { whichEntry } from "./kept-entries.js";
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
// the file catches it per entry and leaves that entry out. They only read the sets
// given: the caller adds an entry's name and id once every check has passed.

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

/**
 * Read what a file held, total: it runs on whatever messaging.json contains. A bad
 * entry is left out and named on /log, never repaired; the file keeps it until the
 * next save. Sets `readClean` only when the groups came back whole.
 */
function readFile(parsed: unknown): MessagingConfig {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn("[messages] messaging.json is not an object; using the defaults");
    return defaults();
  }
  const { config, skipped, repeated, fitted } = readEntries(parsed as Record<string, unknown>);
  if (fitted.length > 0) {
    console.warn(`[messages] messaging.json: ${scrub(`${fitted.length} text(s) held a control character or direction override, read as one that does not: ${fitted.map((f) => f.what).join(", ")}`, 600)}`);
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
 * A restored file is restored around, not refused: an entry readFile would fit or leave
 * out stays in the file as it is, for readFile to do that on every read, and each is
 * said on a [config-snapshot] line. Only a file that is not an object is refused.
 * Not validate(): a restore replaces, it does not edit, so no version check.
 */
const restoreCheck = checked((parsed) => {
  const { skipped, fitted } = readEntries(asObject(parsed, "the messaging config"));
  for (const f of fitted) restoredAround("messages", f.what, f.value, "read as the same text with each control character a space");
  for (const why of skipped) restoredAround("messages", "an entry of messaging.json", why, "kept as it is, for the reader to leave out");
  return parsed;
});

/**
 * Every entry of a messaging file that keeps the rules, a line for each that does not,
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
  const fitted: { what: string; value: string }[] = [];
  const fit = (v: unknown, multiline: boolean, what: string): unknown => {
    if (typeof v !== "string") return v;
    const f = fittedText(v, multiline);
    if (f !== v) fitted.push({ what, value: v });
    return f;
  };
  if (typeof raw.version === "number" && Number.isSafeInteger(raw.version) && raw.version > 0) out.version = raw.version;

  // A field that is there but is not a list is named, like any other bad shape.
  // Absent is fine: it is what a file written before the field existed holds.
  const notAList = (field: string) => {
    if (raw[field] !== undefined && !Array.isArray(raw[field])) skipped.push(`${field}: not a list`);
  };
  notAList("groups");
  notAList("quickMessages");
  notAList("quickReplies");

  if (Array.isArray(raw.groups)) {
    const ids = new Set<string>();
    const names = new Set<string>();
    out.groups = [];
    for (const entry of raw.groups) {
      const result = attempt((): MessageGroup => {
        if (out.groups.length >= GROUPS_MAX) throw new MessageRefused(`groups can hold at most ${GROUPS_MAX}`);
        const row = groupRow(entry);
        return { id: checkedGroupId(row.id, ids), name: checkedGroupName(fit(row.name, false, "a group name"), names) };
      });
      if ("why" in result) {
        const row = entry as { id?: unknown; name?: unknown } | null;
        const label = typeof row?.name === "string" && row.name.trim() !== "" ? row.name.trim() : row?.id;
        skipped.push(`group ${scrub(label, 40)}: ${result.why}`);
        continue;
      }
      ids.add(result.value.id);
      names.add(result.value.name.toLowerCase());
      out.groups.push(result.value);
    }
  }
  const list = (value: unknown, fallback: string[], max: number, each: number, what: string, whats: string, multiline: boolean, once = false): string[] => {
    if (!Array.isArray(value)) return fallback;
    const kept: string[] = [];
    for (const entry of value) {
      const result = attempt(() => {
        if (kept.length >= max) throw new MessageRefused(`${whats} can hold at most ${max}`);
        return checkedText(fit(entry, multiline, `a ${what}`), `a ${what}`, each, { multiline });
      });
      if ("why" in result) {
        skipped.push(`${whichEntry(`a ${what}:`, value.indexOf(entry), entry)}: ${result.why}`);
        continue;
      }
      if (once && kept.includes(result.value)) {
        repeated.push(result.value);
        continue;
      }
      kept.push(result.value);
    }
    return kept;
  };
  out.quickMessages = list(raw.quickMessages, out.quickMessages, QUICK_MESSAGES_MAX, MESSAGE_MAX, "quick message", "quick messages", true);
  out.quickReplies = list(raw.quickReplies, out.quickReplies, QUICK_REPLIES_MAX, QUICK_REPLY_MAX, "quick reply", "quick replies", false, true);
  return { config: out, skipped, repeated, fitted };
}

/** Whether memory holds what messaging.json held, whole, or a valid config since saved. Set by readFile. */
let readClean = false;

const store = new DataStore<MessagingConfig>("messaging.json", defaults(), "config", { normalize: readFile, restoreCheck });

/** What get() answers synchronously. Set when a replace lands, so a failed write never shows. */
let mirror: MessagingConfig | null = null;

function adopt(config: MessagingConfig): void {
  mirror = copyOf(config);
  // An operator's validated save: whatever the file was before, this is it.
  readClean = true;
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

  /** Whether the config was read whole (or saved since). Ask before DELETING something the config does not mention: defaults mention nothing. */
  readCleanly(): boolean {
    return readClean;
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
    return { config: copyOf(stored), removed, stateChanged };
  },
};
