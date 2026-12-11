// qsys-groups-store.ts — the operator's component groups (main/types/qsys-groups.ts).
//
// Config: a backup carries them. One validator, parseComponentGroups, serves a save,
// a restore (restoreCheck) and a load. A save names the revision it read and is
// refused (GroupsRevChanged) if the list has moved on since, checked in the same
// step as the save, as the allowlist's is. Each save is pushed on `qsys:groups`.
//
// A stored file the validator refuses (a hand edit) is read as no groups, said on
// /log, and copied beside as qsys-groups.json.invalid-<time> before the first save
// over it, so a hand-made list is never lost to the next save.

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getUserDataPath } from "../app-paths.js";
import { broadcast } from "../broadcaster.js";
import { DataStore } from "../data-store.js";
import { errorMessage } from "../errors.js";
import { isRecord } from "../../types/is-record.js";
import { parseComponentGroups, type ComponentGroup } from "../../types/qsys-groups.js";
import { asObject, checked } from "../restore-check.js";
import { scrub, scrubCause } from "../scrub.js";
import { WriteQueue } from "../write-queue.js";

/** What GET /api/qsys/groups answers and `qsys:groups` carries. */
export type GroupsState = { groups: ComponentGroup[]; rev: string };

export const GROUPS_CHANNEL = "qsys:groups";
const FILE = "qsys-groups.json";

/** A save that named a revision the list has moved on from. 409. */
export class GroupsRevChanged extends Error {}

/** Lists a load found invalid: the first save over one keeps the file beside it. */
const invalid = new WeakSet<object>();

function normalize(parsed: { groups: ComponentGroup[] }): { groups: ComponentGroup[] } {
  try {
    return { groups: parseComponentGroups(isRecord(parsed) ? parsed.groups : undefined) };
  } catch (err) {
    console.warn(`[qsys] qsys-groups.json is not a valid list of component groups (${scrubCause(errorMessage(err))}); no groups are shown, and it is kept beside before the next save`);
    const empty = { groups: [] };
    invalid.add(empty);
    return empty;
  }
}

const restoreCheck = checked((raw) => ({ groups: parseComponentGroups(asObject(raw, "the Q-SYS component groups").groups) }));
const store = new DataStore<{ groups: ComponentGroup[] }>(FILE, { groups: [] }, "config", { restoreCheck, normalize });

const revOf = (data: { groups: ComponentGroup[] }): string => createHash("sha256").update(JSON.stringify(data.groups)).digest("hex").slice(0, 16);

const queue = new WriteQueue();

store.onSaved((_previous, next) => broadcast(GROUPS_CHANNEL, { groups: next.groups, rev: revOf(next) } satisfies GroupsState));

export const qsysGroups = {
  async state(): Promise<GroupsState> {
    const data = await store.load();
    return { groups: data.groups, rev: revOf(data) };
  },

  /**
   * Replace the list. Throws GroupsRefused (naming the group at fault) or, with
   * `expectRev`, GroupsRevChanged unless the stored list is still at that revision;
   * either saves nothing and is logged.
   */
  replace(raw: unknown, expectRev?: string): Promise<GroupsState> {
    return queue.enqueue(async () => {
      try {
        const groups = parseComponentGroups(raw);
        const current = await store.load();
        if (expectRev !== undefined && expectRev !== revOf(current)) {
          throw new GroupsRevChanged("the component groups were changed since this list was read; read them again and make the change on that");
        }
        if (invalid.has(current)) {
          const kept = `${FILE}.invalid-${Date.now()}`;
          await fs.copyFile(path.join(getUserDataPath(), FILE), path.join(getUserDataPath(), kept), fs.constants.COPYFILE_EXCL);
          console.log(`[qsys] kept the invalid component groups as ${scrub(kept)} before replacing them`);
        }
        await store.save({ groups });
        return { groups, rev: revOf({ groups }) };
      } catch (err) {
        console.warn(`[qsys] component groups save refused: ${scrubCause(errorMessage(err))}`);
        throw err;
      }
    });
  },
};
