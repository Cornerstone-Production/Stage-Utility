// target-list.ts — what the LAN output target lists (OSC targets, RossTalk
// targets, wireless connections) do the same way: refuse an unknown id, refuse a
// malformed patch, and name a new entry without colliding.
//
// Each manager keeps its own list, store and side effects (a socket, a driver, a
// credential fold). This file owns only the part that was copied three times and
// had drifted: RossTalk's route passed the raw body straight through, so
// {"name":""}, {"name":5} and {"config":"x"} were stored, where OSC and wireless
// validated.

import { Refused } from "./refused.js";
import { inRange, type Range } from "./clamp.js";
import { firstFreeNumbered } from "./first-free.js";
import { fitOneLine, isOneLine, isRecord, storedOr } from "../types/is-record.js";

/** The longest target name: one line, as a saved layout's or a group's name is. */
export const TARGET_NAME_MAX = 80;

/** The longest text a target's config holds (a host, an OSC address): a DNS name's longest. */
export const TARGET_TEXT_MAX = 253;

/** An id no entry in the list has: a 404. */
export class UnknownTargetError extends Refused {
  constructor(message: string) {
    super(message, 404);
  }
}

/** A patch the list will not take. Declares 400. */
export class InvalidTargetPatchError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "InvalidTargetPatchError";
  }
}

/** The entry with `id`, or an UnknownTargetError (404) naming the list. */
export function requireTarget<T extends { id: string }>(list: readonly T[], id: string, label: string): T {
  const found = list.find((t) => t.id === id);
  if (!found) throw new UnknownTargetError(`${label}: unknown id ${id}`);
  return found;
}

/**
 * A target's name as a write takes it: text, trimmed, with something in it and one
 * line of at most TARGET_NAME_MAX characters, else an InvalidTargetPatchError (400).
 * The one rule for a create, a PATCH and every list: a name reaches every panel
 * and the log.
 */
export function targetName(v: unknown): string {
  if (typeof v !== "string" || v.trim() === "") throw new InvalidTargetPatchError("name must be a non-empty string");
  const name = v.trim();
  if (!isOneLine(name, TARGET_NAME_MAX)) throw new InvalidTargetPatchError(`name must be one line of at most ${TARGET_NAME_MAX} characters`);
  return name;
}

/**
 * The name a create body gives, or undefined when it gives none: absent, or blank
 * (newTargetName then numbers one). Anything else is held to targetName, so a name
 * that is not text, or breaks its bounds, is a 400 rather than a silent default.
 */
export function createdTargetName(v: unknown): string | undefined {
  if (v === undefined || (typeof v === "string" && v.trim() === "")) return undefined;
  return targetName(v);
}

/**
 * A name for a new entry: what the caller gave, trimmed, else "<label> <n>" with
 * n the first number nothing in the list already carries from the count up
 * (deleting "Target 1" of two then adding must not hand out a second "Target 2").
 */
export function newTargetName(given: string | undefined, label: string, existing: readonly { name: string }[]): string {
  const trimmed = given?.trim();
  if (trimmed) return trimmed;
  const names = new Set(existing.map((t) => t.name));
  return firstFreeNumbered(label, (s) => names.has(s), existing.length + 1);
}

/**
 * Why a stored OSC or RossTalk target, or wireless connection, is one its manager
 * cannot use, or null when it can: each finds an entry by its text `id` and reads
 * `config` off it unguarded, and a target with no config made every boot exit.
 * The store keeps such an entry aside (keepUnreadableEntries).
 */
export function storedTargetProblem(entry: unknown): string | null {
  if (!isRecord(entry)) return "not an object";
  if (typeof entry.id !== "string") return "no id";
  if (!isRecord(entry.config)) return "no config";
  return null;
}

/** A target read from its store, not connected yet: the row it starts as in memory. */
export function idleTarget<T extends object>(cfg: T): T & { connection: "disconnected"; message: null } {
  return { ...cfg, connection: "disconnected", message: null };
}

/** The fields of a target its store keeps: everything but the live connection state. */
export function configOf<T extends { id: string; name: string; enabled: boolean; config: unknown }>(
  t: T,
): Pick<T, "id" | "name" | "enabled" | "config"> {
  return { id: t.id, name: t.name, enabled: t.enabled, config: t.config };
}

/**
 * `t` without its host. An address in a file (a view export, an import) is the
 * source's rig: a box that took it in would dial a device nobody here chose. An
 * export carries none, and an import keeps none, so what it adds has no host until
 * the operator sets one.
 */
export function withoutHost<T extends { config: { host?: string } }>(t: T): T {
  const { host: _host, ...config } = t.config;
  return { ...t, config } as T;
}

/**
 * A list about to replace `live` in memory, with each entry's connection state
 * taken from `live`. A socket reports its state onto the row in memory while a
 * save is out, so the row an edit built before its save would otherwise put back
 * the state from before it.
 */
export function withLiveState<T extends { id: string; connection: unknown; message: string | null }>(
  next: readonly T[],
  live: readonly T[],
): T[] {
  const byId = new Map(live.map((t) => [t.id, t]));
  return next.map((t) => {
    const now = byId.get(t.id);
    return now ? { ...t, connection: now.connection, message: now.message } : t;
  });
}

/**
 * What a `config` field may hold: one line of text of at most TARGET_TEXT_MAX
 * characters (blank allowed: a cleared host), a port
 * (an integer 1 to 65535), a positive number, a number in a range, or one of a
 * fixed set of words.
 */
export type ConfigFieldRule = "string" | "port" | "positive" | Range | readonly string[];

function isRange(rule: ConfigFieldRule): rule is Range {
  return typeof rule === "object" && "min" in rule;
}

/** The config fields RossTalk targets keep. */
export const ROSSTALK_CONFIG_RULES: Record<string, ConfigFieldRule> = {
  host: "string",
  port: "port",
  family: ["carbonite", "ultrix"],
};

/** The config field every wireless connection's provider declares the same way
 *  (hostField). The rest of its config is the provider's own (parseTargetPatch's
 *  openConfig). */
export const WIRELESS_CONFIG_RULES: Record<string, ConfigFieldRule> = {
  host: "string",
};

/** An OSC target's subscribe cadence in seconds, as its panel offers it. */
export const OSC_SUBSCRIBE_SEC = { min: 1, max: 60 } as const;

/** The config fields OSC targets keep. */
export const OSC_CONFIG_RULES: Record<string, ConfigFieldRule> = {
  host: "string",
  port: "port",
  subscribeAddress: "string",
  subscribeIntervalSec: OSC_SUBSCRIBE_SEC,
};

function ruleText(rule: ConfigFieldRule): string {
  if (rule === "string") return `one line of text of at most ${TARGET_TEXT_MAX} characters`;
  if (typeof rule === "string") return rule;
  return isRange(rule) ? `number from ${rule.min} to ${rule.max}` : rule.join(" or ");
}

function violatesRule(value: unknown, rule: ConfigFieldRule): boolean {
  if (rule === "string") return !isOneLine(value, TARGET_TEXT_MAX);
  if (rule === "port") return typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535;
  if (rule === "positive") return typeof value !== "number" || !Number.isFinite(value) || value <= 0;
  if (isRange(rule)) return typeof value !== "number" || !inRange(rule, value);
  return typeof value !== "string" || !rule.includes(value);
}

/** The fields every target list lets an operator edit. */
export interface TargetPatch {
  name?: string;
  providerId?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

/**
 * Read an edit off a request body. A field that is absent is left alone; a field
 * that is present must be the right shape, or the whole edit is refused with an
 * InvalidTargetPatchError (400) and nothing is stored. A name must have text in
 * it: the panels never send a blank one, and a blank saved over a name is a
 * target the operator can no longer tell apart.
 *
 * Two deliberate differences, named as options. `providerId` is wireless-only.
 * `configRules` is the shape of a `config`: OSC and RossTalk have a fixed set of
 * fields and refuse an unknown key or a wrong type. A wireless connection's
 * config is whatever its provider declares, and its secrets are folded (and
 * logged) by the manager, so it passes `openConfig`: the rules hold the fields they
 * name (its host) and any other key is the provider's.
 * `kept` is the target as it is stored: a name or config text it already holds
 * saves back with the rest of an edit even where it is past a bound added since
 * (storedOr), so a panel that sends the whole config is not refused for a value
 * it did not change.
 */
export function parseTargetPatch(
  raw: Record<string, unknown>,
  opts: {
    providerId?: boolean;
    configRules?: Record<string, ConfigFieldRule>;
    openConfig?: boolean;
    kept?: { name: string; config?: Record<string, unknown> };
  } = {},
): TargetPatch {
  const patch: TargetPatch = {};
  if (raw.name !== undefined) {
    patch.name = typeof raw.name === "string" && raw.name.trim() === opts.kept?.name ? opts.kept.name : targetName(raw.name);
  }
  if (opts.providerId && raw.providerId !== undefined) {
    if (typeof raw.providerId !== "string" || raw.providerId === "") {
      throw new InvalidTargetPatchError("providerId must be a non-empty string");
    }
    patch.providerId = raw.providerId;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new InvalidTargetPatchError("enabled must be a boolean");
    patch.enabled = raw.enabled;
  }
  if (raw.config !== undefined) {
    if (!isRecord(raw.config)) throw new InvalidTargetPatchError("config must be an object");
    const rules = opts.configRules;
    if (rules) {
      for (const [key, value] of Object.entries(raw.config)) {
        const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
        if (rule === undefined) {
          if (opts.openConfig) continue;
          throw new InvalidTargetPatchError(`config.${key} is not a setting of this target`);
        }
        if (!storedOr(value, opts.kept?.config?.[key], (v) => !violatesRule(v, rule))) throw new InvalidTargetPatchError(`config.${key} is not a valid ${ruleText(rule)}`);
      }
    }
    patch.config = raw.config;
  }
  return patch;
}

/**
 * The edit in a PATCH or POST body that takes either the fields themselves or
 * `{patch: {…}}`. A `patch` that is present but not an object is refused rather
 * than read as an empty edit.
 */
export function wrappedPatch(body: Record<string, unknown>): Record<string, unknown> {
  if (body.patch === undefined) return body;
  if (!isRecord(body.patch)) throw new InvalidTargetPatchError("patch must be an object");
  return body.patch;
}

/**
 * `entry` (a target read from a file: a restore, a view import) made to fit what the
 * routes take, never refused: a name that is not one line of at most TARGET_NAME_MAX
 * is fitted (fallback: the id), and a config text (a rule of "string") that is not
 * one line of at most TARGET_TEXT_MAX is dropped, so the target runs on its default.
 * `say(what, value, outcome)` reports each change. Anything else is left as it
 * is, for the caller's own checks.
 */
export function fitTargetEntry(
  entry: Record<string, unknown>,
  configRules: Record<string, ConfigFieldRule>,
  say: (what: string, value: unknown, outcome: string) => void,
): Record<string, unknown> {
  const who = String(entry.id);
  let out = entry;
  if (typeof entry.name === "string" && !isOneLine(entry.name, TARGET_NAME_MAX)) {
    const name = fitOneLine(entry.name, TARGET_NAME_MAX) || who;
    say(`target ${who}'s name`, entry.name, `not one line of at most ${TARGET_NAME_MAX} characters; kept as "${name}"`);
    out = { ...out, name };
  }
  if (isRecord(entry.config)) {
    const config = { ...entry.config };
    for (const [key, rule] of Object.entries(configRules)) {
      if (rule !== "string" || !Object.hasOwn(config, key)) continue;
      const v = config[key];
      if (typeof v === "string" && !isOneLine(v, TARGET_TEXT_MAX)) {
        say(`target ${who}'s ${key}`, v, `not one line of at most ${TARGET_TEXT_MAX} characters; dropped`);
        delete config[key];
        out = { ...out, config };
      }
    }
  }
  return out;
}
