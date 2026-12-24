// restore-credentials.ts — credentials a config restore would send somewhere new.
//
// A config snapshot never carries a secret: secrets.bin stays on the box. So a
// restore replaces the addresses in settings.json, wireless-connections.json and
// video-feeds.json while every stored credential stays where it was, and the
// boot that follows sends each one to whatever address the bundle named. A
// crafted bundle could point OBS at another machine and collect its password.
//
// So the restore clears, before any file is in place, every stored credential that
// would go somewhere other than where it was entered for, by the same rule a save
// follows (credential-target.ts). One the bundle leaves where it was stays. The
// clear is one write, and a restore that is then rolled back puts each one back
// (putBackCredentials) unless the file that moved it still holds the backup's.
//
// The live config is read off disk, never through the stores: a restore is
// followed by a restart whose loads must find cold caches, and a store warmed
// here would hand the next load what was there before the restore. A file that is
// not there, or does not parse, says nothing about where a credential was entered
// for, so each credential the bundle names in it is cleared as if it had no
// address: the cost of that is a password typed again, and a restore over a broken
// file is how it gets fixed. A parse failure is said on [config-snapshot], naming
// the file and where it broke. One it does not name is left in its slot, and a feed
// created or imported later under that id clears it (videoService.addFeed,
// videoService.importFeeds). A file that is
// there and cannot be read is no such decision: the read throws, and the restore
// fails with nothing changed (landAll), naming the file and why.
//
// A restore that lands names each credential the operator can enter again
// (credentialsToReenter), with why it was cleared, for the reply to show: its
// address moved (or a new pull feed took its slot), its live file did not parse,
// or its base station's certificate changed at the same address. One whose
// connection or feed the restore removes, or turns into another kind, has nowhere
// to enter it: that clear is said on the log only.
//
// Imported lazily by config-snapshot.ts, which the backup scheduler pulls in at
// boot.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { getUserDataPath } from "./app-paths.js";
import { credentialTargetMoved, describeTarget, type CredentialTarget } from "./credential-target.js";
import { credentialTargetFor, credentialTargetIds } from "./integration-targets.js";
import { DESCRIPTORS } from "./integration-descriptors.js";
import { errnoCode, errorMessage, isNotFound } from "./errors.js";
import { parseJson } from "./parse-json.js";
import { scrub } from "./scrub.js";
import { secretsStore } from "./secrets.js";
import { feedSecretSlot } from "./video/feed-id.js";
import { pullCredentialTarget } from "./video/feed-input.js";
import { pinFromStored, storedPinKey, toStoredPin } from "../providers/wireless/tls-certificate.js";
import { providerRegistry } from "../providers/registry.js";
import { credentialKeys, wirelessCredentialTarget, wirelessSecretSlot } from "./wireless-credentials.js";
import { isRecord } from "../types/is-record.js";

/** A wireless connection or a feed, as either side of a restore holds it. */
type Entry = Record<string, unknown> & { id: string; name: string };

/** The entries of a list that carry a string id, each named, its id if nothing
 *  else. A list (not a map by id) so a crafted bundle naming one id twice is
 *  judged entry by entry. */
function entriesOf(v: unknown): Entry[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e.id === "string")
    .map((e) => ({ ...e, id: e.id as string, name: typeof e.name === "string" ? e.name : (e.id as string) }));
}

const configOf = (e: Entry | undefined) => (isRecord(e?.config) ? e.config : {});
const providerOf = (e: Entry | undefined) => (typeof e?.providerId === "string" ? e.providerId : "");
const kindOf = (e: Entry | undefined) => (isRecord(e?.source) ? e.source.kind : undefined);

/** A live config file as it sits on disk: its value, undefined when there is
 *  none or it does not parse, and `unparsed` for the second (said unless `say` is
 *  false). One that cannot be read throws, naming the file and the cause: see the
 *  header. */
async function readLive(name: string, say = true): Promise<{ value: unknown; unparsed: boolean }> {
  let text: string;
  try {
    text = await fs.readFile(path.join(getUserDataPath(), name), "utf8");
  } catch (err) {
    if (isNotFound(err)) return { value: undefined, unparsed: false };
    throw new Error(`${name} could not be read (${errnoCode(err) ?? errorMessage(err)})`, { cause: err });
  }
  try {
    return { value: parseJson(text, name), unparsed: false };
  } catch (err) {
    if (say) console.warn(`[config-snapshot] ${scrub(`${errorMessage(err)}, so each stored credential the restore names in it is cleared: nothing says where it was entered for`, 400)}`);
    return { value: undefined, unparsed: true };
  }
}

/** Why a restore cleared a credential the operator can enter again: its address
 *  moved (or a new pull feed took the slot), the live file that placed it did not
 *  parse, or its base station's certificate changed at the same address. */
export type ClearReason = "moved" | "unreadable" | "certificate";

/** One credential a landed restore names in its reply: a name and a reason, never a value. */
export interface ClearedCredential {
  name: string;
  reason: ClearReason;
}

/** A stored credential a restore clears: its slot, the file whose new address
 *  moves it, what it held (to put back on a rollback), the line that says why,
 *  whether the restored config still has a field to enter it in again, and the
 *  reason the reply gives. */
export interface CredentialClear {
  slot: string;
  file: string;
  what: string;
  secrets: Record<string, string>;
  line: string;
  reenter: boolean;
  reason: ClearReason;
}

/** The clears a restore makes, by slot: a bundle naming an id twice clears it once. */
type Clears = Map<string, CredentialClear>;

/** Note one slot to clear, with the line a landed restore says about it. `to`
 *  "removed" is a connection or feed the restore drops outright, which leaves
 *  nothing to enter it in again. Nothing is written here: see clearCredentials. */
async function clear(
  clears: Clears,
  file: string,
  slot: string,
  what: string,
  from: CredentialTarget | null,
  to: CredentialTarget | null | "removed",
  reenter: boolean,
  reason: ClearReason,
): Promise<void> {
  if (clears.has(slot)) return;
  const secrets = await secretsStore.getSecrets(slot);
  if (Object.keys(secrets).length === 0) return;
  const line =
    to === "removed"
      ? `[config-snapshot] cleared the stored credential of ${scrub(what)}: the restore removes it.`
      : `[config-snapshot] cleared the stored credential of ${scrub(what)}: the restore moves it from ` +
        `${scrub(describeTarget(from))} to ${scrub(describeTarget(to))}, and a credential is never sent to an address it was not entered for. ` +
        "Enter it again after the restart if the new address needs it.";
  clears.set(slot, { slot, file, what, secrets, line, reenter: reenter && to !== "removed", reason });
}

/**
 * The wireless connections or feeds a restore replaces: each live one the
 * bundle leaves out loses its credential, as deleting one does (left behind, it
 * would be picked up by the next one created under the same id: a feed's id
 * comes from its name), and each one the bundle carries keeps its credential
 * only while `keeps` says so. `reenter` says whether the restored one still has
 * a field to enter a cleared credential in, and `reasonOf` why it was cleared;
 * `nameOf` is what the log and the reply call it.
 */
async function clearReplaced(
  clears: Clears,
  file: string,
  live: Entry[],
  incoming: Entry[],
  slotOf: (id: string) => string,
  nameOf: (e: Entry) => string,
  targetOf: (e: Entry) => CredentialTarget | null,
  keeps: (was: Entry | undefined, now: Entry) => boolean,
  reenter: (was: Entry | undefined, now: Entry) => boolean,
  reasonOf: (was: Entry | undefined, now: Entry) => ClearReason,
): Promise<void> {
  const kept = new Set(incoming.map((e) => e.id));
  for (const e of live) {
    if (!kept.has(e.id)) await clear(clears, file, slotOf(e.id), nameOf(e), targetOf(e), "removed", false, "moved");
  }
  const byId = new Map(live.map((e) => [e.id, e]));
  for (const e of incoming) {
    const was = byId.get(e.id);
    if (!keeps(was, e)) await clear(clears, file, slotOf(e.id), nameOf(e), was ? targetOf(was) : null, targetOf(e), reenter(was, e), reasonOf(was, e));
  }
}

/** An integration as its Settings card names it: "OBS Studio", not "obs". */
const integrationName = (id: string) => DESCRIPTORS.find((d) => d.id === id)?.label ?? id;

/**
 * The wireless connections a restore writes, where each one the bundle carries
 * with no remembered certificate keeps the one this box remembers for it, while
 * it still points where it does now. A bundle taken before Stage Utility
 * remembered certificates says nothing about them, and must not make the next
 * connection trust whatever answers. Returns the list to write.
 */
export async function keepRememberedCertificates(restored: unknown): Promise<unknown> {
  if (!Array.isArray(restored)) return restored;
  // Said by the clear that reads it next.
  const live = new Map(entriesOf((await readLive("wireless-connections.json", false)).value).map((e) => [e.id, e]));
  const target = (e: Entry) => wirelessCredentialTarget(providerOf(e), configOf(e));
  return restored.map((e: unknown) => {
    if (!isRecord(e) || e.tlsPin !== undefined || typeof e.id !== "string") return e;
    const was = live.get(e.id);
    if (!was || was.tlsPin === undefined || credentialTargetMoved(target(was), target(e as Entry))) return e;
    console.log(`[config-snapshot] ${scrub(was.name)}: the backup remembers no certificate for it, so the one this box remembers is kept`);
    // As persist writes it: a readable one as its certificate and date, an unreadable one as found.
    const pin = pinFromStored(was.tlsPin);
    return { ...e, tlsPin: pin ? toStoredPin(pin) : was.tlsPin };
  });
}

/**
 * Every stored credential that the bundle's files would send to a new address,
 * with what it holds now. Reads only: clearCredentials writes. `files` is what
 * the restore is about to write, by today's file names; a file the bundle does
 * not carry is not being replaced, so nothing in it moves.
 *
 * A credential with no live owner, or whose owner the bundle turns into
 * something else (a pull feed into a push feed), is cleared too: nothing says
 * where it was entered for, and a push feed would hand a camera's password out
 * as its publish password.
 */
export async function credentialsARestoreMoves(files: ReadonlyMap<string, unknown>): Promise<CredentialClear[]> {
  const clears: Clears = new Map();
  const settings = files.get("settings.json");
  if (isRecord(settings)) {
    const { value: liveSettings, unparsed } = await readLive("settings.json");
    const live = isRecord(liveSettings) && isRecord(liveSettings.integrationConfigs) ? liveSettings.integrationConfigs : {};
    const next = isRecord(settings.integrationConfigs) ? settings.integrationConfigs : {};
    // Every secret these integrations hold goes to the target, so the whole
    // slot goes with it.
    for (const id of credentialTargetIds()) {
      const from = credentialTargetFor(id, isRecord(live[id]) ? live[id] : undefined);
      const to = credentialTargetFor(id, isRecord(next[id]) ? next[id] : undefined);
      // An integration stays the kind it is, so its card always has the field.
      if (credentialTargetMoved(from, to)) await clear(clears, "settings.json", id, integrationName(id), from, to, true, unparsed ? "unreadable" : "moved");
    }
  }

  const wireless = files.get("wireless-connections.json");
  if (wireless !== undefined) {
    // The certificate a connection requires is part of where its password goes:
    // a bundle that kept the address and swapped the certificate would hand the
    // password to whatever presents the new one. One that carries none has had
    // this box's put in by keepRememberedCertificates, so it keeps the password.
    const address = (e: Entry) => wirelessCredentialTarget(providerOf(e), configOf(e));
    const target = (e: Entry) => ({
      ...address(e),
      // The key, not the certificate: a backup from before a same-key re-issue is the same base station.
      key: storedPinKey(e.tlsPin),
    });
    const liveFile = await readLive("wireless-connections.json");
    await clearReplaced(
      clears,
      "wireless-connections.json",
      entriesOf(liveFile.value),
      entriesOf(wireless),
      wirelessSecretSlot,
      (e) => `${providerRegistry.getDescriptor(providerOf(e))?.label ?? "Wireless"} connection "${e.name}"`,
      target,
      (was, now) => was !== undefined && !credentialTargetMoved(target(was), target(now)),
      // Another receiver model asks for its own password, if any: not this one again.
      (was, now) => (was === undefined || providerOf(was) === providerOf(now)) && credentialKeys(providerOf(now)).length > 0,
      // Kept where it was, so what changed is the certificate it requires.
      (was, now) => (liveFile.unparsed ? "unreadable" : was !== undefined && !credentialTargetMoved(address(was), address(now)) ? "certificate" : "moved"),
    );
  }

  const video = files.get("video-feeds.json");
  if (isRecord(video)) {
    const liveFile = await readLive("video-feeds.json");
    const target = (e: Entry) => pullCredentialTarget(e.source);
    await clearReplaced(
      clears,
      "video-feeds.json",
      entriesOf(isRecord(liveFile.value) ? liveFile.value.feeds : undefined),
      entriesOf(video.feeds),
      feedSecretSlot,
      (e) => `video feed "${e.name}"`,
      target,
      (was, now) => {
        // A push feed's publish password is this server's own and goes nowhere,
        // so it stays while the feed stays a push feed. Anything else keeps its
        // password only while it pulls from the same place.
        if (kindOf(was) === "push" && kindOf(now) === "push") return true;
        return was !== undefined && kindOf(was) === kindOf(now) && target(was) !== null && !credentialTargetMoved(target(was), target(now));
      },
      // Only a pull feed's password is typed in; a push feed's is made by this server.
      (was, now) => kindOf(now) === "pull" && (was === undefined || kindOf(was) === "pull"),
      () => (liveFile.unparsed ? "unreadable" : "moved"),
    );
  }
  return [...clears.values()];
}

/** Say on [config-snapshot] that a credential was cleared and why: once the restore
 *  lands, or once it is rolled back with the credential's file not put back. */
export function sayCleared(c: CredentialClear): void {
  // Built from scrubbed parts already; scrubbed whole too, as every logged value is.
  console.warn(scrub(c.line, 1000));
}

/** What a landed restore names for the operator to enter again: each clear that
 *  left a field to enter it in, by the name its log line uses, scrubbed as there,
 *  and why it was cleared. A name and a reason only, never a value. */
export function credentialsToReenter(clears: readonly CredentialClear[]): ClearedCredential[] {
  return clears.filter((c) => c.reenter).map((c) => ({ name: scrub(c.what), reason: c.reason }));
}

/** Clear them all in one write of secrets.bin: it lands whole or changes nothing
 *  (secretsStore.commit), so a clear never fails part-way. */
export async function clearCredentials(clears: readonly CredentialClear[]): Promise<void> {
  if (clears.length === 0) return;
  await secretsStore.setManySecrets(Object.fromEntries(clears.map((c) => [c.slot, {}])));
}

/** The credentials kept as saved, each with the fields kept: "OBS Studio (password)". */
function keptNames(kept: readonly CredentialClear[], fields: ReadonlyMap<string, string[]>): string {
  return kept.map((c) => `${c.what} (${fields.get(c.slot)!.join(", ")})`).join(", ");
}

/**
 * After a restore that did not land: put back, in one write, each credential it
 * cleared, except those whose file `heldBack` names (that file still holds the
 * backup's address, so the credential stays off it) and each field saved again
 * since the clear (secretsStore.fillEmptySlots: the operator's newer one is kept,
 * and the slot's other fields still come back).
 * Returns the sentences for the operator about any that stay cleared or were kept,
 * or "" when every one went back. Each step said on [config-snapshot].
 */
export async function putBackCredentials(clears: readonly CredentialClear[], heldBack: ReadonlySet<string>): Promise<string> {
  const back = clears.filter((c) => !heldBack.has(c.file));
  const stay = clears.filter((c) => heldBack.has(c.file));
  let failed = "";
  let kept: CredentialClear[] = [];
  let keptFields = new Map<string, string[]>();
  if (back.length > 0) {
    try {
      const left = await secretsStore.fillEmptySlots(Object.fromEntries(back.map((c) => [c.slot, c.secrets])));
      kept = back.filter((c) => left.has(c.slot));
      // Put back when any of its fields went back: a slot with one field kept is both.
      const put = back.filter((c) => (left.get(c.slot)?.length ?? 0) < Object.keys(c.secrets).length);
      keptFields = left;
      if (put.length > 0) console.warn(`[config-snapshot] put back the stored credentials of ${scrub(put.map((c) => c.what).join(", "), 400)}: the restore that cleared them did not land`);
      if (kept.length > 0) console.warn(`[config-snapshot] kept the stored credentials of ${scrub(keptNames(kept, keptFields), 400)} as saved during the restore, rather than put back the ones it had cleared`);
    } catch (err) {
      failed = errorMessage(err);
      stay.push(...back);
    }
  }
  const said: string[] = [];
  if (kept.length > 0) {
    said.push(`The stored credentials of ${scrub(keptNames(kept, keptFields), 400)} were saved again while it ran and are kept as saved, not put back`);
  }
  if (stay.length > 0) {
    for (const c of stay) sayCleared(c);
    const names = scrub(stay.map((c) => c.what).join(", "), 400);
    said.push(
      failed
        ? `The stored credentials of ${names} it had cleared could not be put back (${scrub(failed, 200)}); enter them again`
        : `The stored credentials of ${names} stay cleared, as the file that moves them was not put back as it was; enter them again once the config is as it should be`,
    );
  }
  return said.join(". ");
}
