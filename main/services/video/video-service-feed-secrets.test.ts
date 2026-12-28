// What a video feed's secret slot holds after each way a feed is written: an
// add, an edit, and an import (a new feed, or one replacing a feed already
// here), for every source kind, every kind change, and a password that is
// absent, "", too short for SRT or a push feed's format, or usable.
//
// Read only through public surfaces: the slot through secretsStore, the
// result each call returns, the console. A secret write is counted as a call
// to secretsStore's writers on the feed's slot: every one the service makes
// goes through a helper that also bumps the feed's secret revision (what the
// import review's fingerprint hashes), so a write here is a bump there. The
// fingerprint itself is keyed per process and cannot be read back as a count.
//
// The rows are today's behaviour, one line each, sorted. A row that changes is
// a change to when a feed's password is kept, set, made or cleared. Among them,
// every edit or import of an existing feed that keeps its kind and carries no
// password leaves its slot as it was: clearing one would log a camera out, or
// leave a pushing device with a password that no longer works. Every password
// is checked absent from each call's result, its log lines and the state.

import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";

import { recordConsole, type ConsoleRecord } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-video-feed-secrets-");
const { videoService } = await import("./video-service.js");
const { feedSecretSlot } = await import("./feed-id.js");
const { secretsStore } = await import("../secrets.js");

videoService.setVideoEnabled(true);

// Plainly fake. USABLE fits both an SRT passphrase (10 to 80 ASCII) and a push
// feed's format (16 to 64 base62); SHORT fits neither.
const USABLE = "FAKEpw01FAKEpw01";
const SHORT = "FAKE-pw-1";
const OLD = "FAKEold1FAKEold1";
const STALE = "FAKEstale1FAKEstale1";
const FAKES = [USABLE, SHORT, OLD, STALE];

const SOURCES = {
  pull: { kind: "pull", url: "rtsp://192.0.2.10/s", username: "" },
  // Not a kind of its own: a pull feed whose SRT address takes the password as its passphrase.
  srt: { kind: "pull", url: "srt://192.0.2.10:9000", username: "" },
  push: { kind: "push", protocol: "rtmp" },
  embed: { kind: "embed", player: "youtube-video", ref: "dQw4w9WgXcQ" },
  external: { kind: "external", url: "https://cdn.example/x.m3u8" },
} as const;
type Variant = keyof typeof SOURCES;
const VARIANTS = Object.keys(SOURCES) as Variant[];
const PASSWORDS = { absent: undefined, empty: "", short: SHORT, usable: USABLE } as const;
type Pw = keyof typeof PASSWORDS;

/** A slot's password by name; one this server made is "minted", and after a
 *  write "minted" again only when it is the same one. */
function label(value: string | undefined, after?: { before: string | undefined }): string {
  if (value === undefined) return "none";
  const known = new Map([[USABLE, "usable"], [SHORT, "short"], [OLD, "old"], [STALE, "stale"]]).get(value);
  if (known) return known;
  if (/^[A-Za-z0-9]{16}$/.test(value)) return !after || value === after.before ? "minted" : "new-minted";
  return "other";
}

const stored = async (id: string) => (await secretsStore.getSecrets(feedSecretSlot(id))).password;

/** Counts secretsStore writes to `id`'s slot, and empties what the console recorded, for one row. */
function watch(t: TestContext, said: ConsoleRecord, id: string): () => number {
  said.lines.length = 0;
  let writes = 0;
  for (const method of ["setSecret", "clearSecrets", "setSecrets"] as const) {
    const real = (secretsStore[method] as (...a: unknown[]) => Promise<unknown>).bind(secretsStore);
    t.mock.method(secretsStore, method, (slot: string, ...rest: unknown[]) => {
      if (slot === feedSecretSlot(id)) writes++;
      return real(slot, ...rest);
    });
  }
  return () => writes;
}

function body(name: string, variant: Variant, pw: Pw): Record<string, unknown> {
  const out: Record<string, unknown> = { name, source: SOURCES[variant] };
  if (PASSWORDS[pw] !== undefined) out.password = PASSWORDS[pw];
  return out;
}

/** An existing feed of `variant`, as a person makes one: a pull feed with a password. */
async function existing(name: string, variant: Variant): Promise<string> {
  const made = await videoService.addFeed(body(name, variant, "absent"));
  assert.ok(made.ok, `could not make the existing ${variant} feed: ${JSON.stringify(made)}`);
  const id = (made as { feed: { id: string } }).feed.id;
  if (SOURCES[variant].kind === "pull") {
    const set = await videoService.updateFeed(id, { password: OLD });
    assert.ok(set.ok, JSON.stringify(set));
  }
  return id;
}

async function row(
  t: TestContext,
  said: ConsoleRecord,
  op: string,
  id: string,
  name: string,
  run: () => Promise<unknown>,
  describe: (result: unknown) => string,
): Promise<string> {
  const before = await stored(id);
  const writesOf = watch(t, said, id);
  const result = await run();
  const after = await stored(id);
  const writes = writesOf();
  t.mock.restoreAll();
  // What the row said ends here. A password is checked absent from every level and every
  // Error's stack; the log the row reports is the lines at log, warn and error.
  const everything = said.everything();
  const reported = said.text("log", "warn", "error");
  const text = JSON.stringify(result) + "\n" + everything + "\n" + JSON.stringify(await videoService.state());
  for (const fake of FAKES) assert.equal(text.includes(fake), false, `${op} put a password in its result, the log or the state`);
  if (after !== undefined && !FAKES.includes(after)) assert.equal(text.includes(after), false, `${op} put a minted password in its result, the log or the state`);
  const lines = reported
    .filter((l) => l.startsWith("[video"))
    .map((l) => l.replaceAll(name, "<feed>"));
  // Leave the id with no feed and an empty slot for the next row.
  await videoService.removeFeed(id);
  await secretsStore.clearSecrets(feedSecretSlot(id));
  return `${op} => ${describe(result)} | slot ${label(before)} -> ${label(after, { before })} | writes ${writes} | log ${JSON.stringify(lines)}`;
}

const outcome = (result: unknown): string => {
  const r = result as { ok: boolean; error?: string };
  return r.ok ? "ok" : `refused: ${r.error}`;
};
const importOutcome = (result: unknown): string => {
  const r = result as { ok: true; report: Record<string, unknown> } | { ok: false; error: string };
  if (!r.ok) return `refused: ${r.error}`;
  const { added, replaced, skipped, passwordsWritten, newPushPasswords, passwordsCleared } = r.report as {
    added: string[]; replaced: string[]; skipped: { reason: string }[]; passwordsWritten: number; newPushPasswords: string[]; passwordsCleared: string[];
  };
  const skip = skipped.length ? ` skipped (${skipped.map((s) => s.reason).join("; ")})` : "";
  return `added ${added.length} replaced ${replaced.length} written ${passwordsWritten} minted ${newPushPasswords.length} cleared ${passwordsCleared.length}${skip}`;
};

let n = 0;
const fresh = () => `Feed ${++n}`;
const idOf = (name: string) => name.toLowerCase().replace(" ", "-");
const bundle = (feed: Record<string, unknown>) => ({ kind: "stage-utility-video-feeds", version: 1, feeds: [feed] });

async function newFeedRows(t: TestContext, op: "add" | "import-new"): Promise<string[]> {
  const said = recordConsole(t);
  const rows: string[] = [];
  for (const variant of VARIANTS) {
    for (const pw of Object.keys(PASSWORDS) as Pw[]) {
      for (const slot of ["empty", "stale"] as const) {
        // The id an add mints is the name's, so the stale password is seeded where it will land.
        const name = fresh();
        const id = idOf(name);
        if (slot === "stale") await secretsStore.setSecret(feedSecretSlot(id), "password", STALE);
        const run = op === "add"
          ? () => videoService.addFeed(body(name, variant, pw))
          : () => videoService.importFeeds({ bundle: bundle({ id, ...body(name, variant, pw) }) });
        rows.push(await row(t, said, `${op} ${variant} pw=${pw} slot=${slot}`, id, name, run, op === "add" ? outcome : importOutcome));
      }
    }
  }
  return rows.sort();
}

async function existingFeedRows(t: TestContext, op: "update" | "import-replace"): Promise<string[]> {
  const said = recordConsole(t);
  const rows: string[] = [];
  for (const from of VARIANTS) {
    for (const variant of VARIANTS) {
      for (const pw of Object.keys(PASSWORDS) as Pw[]) {
        const made = fresh();
        const id = await existing(made, from);
        // An import's feed is renamed, so a replace of the same kind and source still differs.
        const name = op === "update" ? made : `${made} renamed`;
        const run = op === "update"
          ? () => videoService.updateFeed(id, body(name, variant, pw))
          : () => videoService.importFeeds({ bundle: bundle({ id, ...body(name, variant, pw) }) });
        rows.push(await row(t, said, `${op} ${from}->${variant} pw=${pw}`, id, name, run, op === "update" ? outcome : importOutcome));
      }
    }
  }
  return rows.sort();
}

const print = (rows: string[]) => {
  if (process.env.PRINT_FEED_SECRETS) console.error(rows.map((r) => `    ${JSON.stringify(r)},`).join("\n"));
  return rows;
};

test("an add, onto an empty slot or one an earlier feed of the same id left", async (t) => {
  assert.deepEqual(print(await newFeedRows(t, "add")), [
    "add embed pw=absent slot=empty => ok | slot none -> none | writes 0 | log []",
    "add embed pw=absent slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add embed pw=empty slot=empty => ok | slot none -> none | writes 0 | log []",
    "add embed pw=empty slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add embed pw=short slot=empty => ok | slot none -> none | writes 0 | log []",
    "add embed pw=short slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add embed pw=usable slot=empty => ok | slot none -> none | writes 0 | log []",
    "add embed pw=usable slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add external pw=absent slot=empty => ok | slot none -> none | writes 0 | log []",
    "add external pw=absent slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add external pw=empty slot=empty => ok | slot none -> none | writes 0 | log []",
    "add external pw=empty slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add external pw=short slot=empty => ok | slot none -> none | writes 0 | log []",
    "add external pw=short slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add external pw=usable slot=empty => ok | slot none -> none | writes 0 | log []",
    "add external pw=usable slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add pull pw=absent slot=empty => ok | slot none -> none | writes 0 | log []",
    "add pull pw=absent slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add pull pw=empty slot=empty => ok | slot none -> none | writes 0 | log []",
    "add pull pw=empty slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add pull pw=short slot=empty => ok | slot none -> short | writes 1 | log []",
    "add pull pw=short slot=stale => ok | slot stale -> short | writes 1 | log []",
    "add pull pw=usable slot=empty => ok | slot none -> usable | writes 1 | log []",
    "add pull pw=usable slot=stale => ok | slot stale -> usable | writes 1 | log []",
    "add push pw=absent slot=empty => ok | slot none -> new-minted | writes 1 | log []",
    "add push pw=absent slot=stale => ok | slot stale -> new-minted | writes 1 | log []",
    "add push pw=empty slot=empty => ok | slot none -> new-minted | writes 1 | log []",
    "add push pw=empty slot=stale => ok | slot stale -> new-minted | writes 1 | log []",
    "add push pw=short slot=empty => ok | slot none -> new-minted | writes 1 | log []",
    "add push pw=short slot=stale => ok | slot stale -> new-minted | writes 1 | log []",
    "add push pw=usable slot=empty => ok | slot none -> new-minted | writes 1 | log []",
    "add push pw=usable slot=stale => ok | slot stale -> new-minted | writes 1 | log []",
    "add srt pw=absent slot=empty => ok | slot none -> none | writes 0 | log []",
    "add srt pw=absent slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add srt pw=empty slot=empty => ok | slot none -> none | writes 0 | log []",
    "add srt pw=empty slot=stale => ok | slot stale -> none | writes 1 | log [\"[video] <feed>: cleared a password left behind by an earlier feed with the same id\"]",
    "add srt pw=short slot=empty => refused: An SRT passphrase must be 10 to 80 characters long. | slot none -> none | writes 0 | log []",
    "add srt pw=short slot=stale => refused: An SRT passphrase must be 10 to 80 characters long. | slot stale -> stale | writes 0 | log []",
    "add srt pw=usable slot=empty => ok | slot none -> usable | writes 1 | log []",
    "add srt pw=usable slot=stale => ok | slot stale -> usable | writes 1 | log []",
  ]);
});

test("an import of a new feed, onto an empty slot or one an earlier feed of the same id left", async (t) => {
  assert.deepEqual(print(await newFeedRows(t, "import-new")), [
    "import-new embed pw=absent slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new embed pw=absent slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new embed pw=empty slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new embed pw=empty slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new embed pw=short slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new embed pw=short slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new embed pw=usable slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new embed pw=usable slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new external pw=absent slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new external pw=absent slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new external pw=empty slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new external pw=empty slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new external pw=short slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new external pw=short slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new external pw=usable slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new external pw=usable slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new pull pw=absent slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new pull pw=absent slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new pull pw=empty slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new pull pw=empty slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new pull pw=short slot=empty => added 1 replaced 0 written 1 minted 0 cleared 0 | slot none -> short | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new pull pw=short slot=stale => added 1 replaced 0 written 1 minted 0 cleared 0 | slot stale -> short | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new pull pw=usable slot=empty => added 1 replaced 0 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new pull pw=usable slot=stale => added 1 replaced 0 written 1 minted 0 cleared 0 | slot stale -> usable | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new push pw=absent slot=empty => added 1 replaced 0 written 0 minted 1 cleared 0 | slot none -> new-minted | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-new push pw=absent slot=stale => added 1 replaced 0 written 0 minted 1 cleared 0 | slot stale -> new-minted | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-new push pw=empty slot=empty => added 1 replaced 0 written 0 minted 1 cleared 0 | slot none -> new-minted | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-new push pw=empty slot=stale => added 1 replaced 0 written 0 minted 1 cleared 0 | slot stale -> new-minted | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-new push pw=short slot=empty => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-new push pw=short slot=stale => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot stale -> stale | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-new push pw=usable slot=empty => added 1 replaced 0 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new push pw=usable slot=stale => added 1 replaced 0 written 1 minted 0 cleared 0 | slot stale -> usable | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new srt pw=absent slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new srt pw=absent slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new srt pw=empty slot=empty => added 1 replaced 0 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0\"]",
    "import-new srt pw=empty slot=stale => added 1 replaced 0 written 0 minted 0 cleared 0 | slot stale -> none | writes 1 | log [\"[video] <feed>: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed\",\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, cleared 1 password left under a new feed's id\"]",
    "import-new srt pw=short slot=empty => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-new srt pw=short slot=stale => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot stale -> stale | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-new srt pw=usable slot=empty => added 1 replaced 0 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-new srt pw=usable slot=stale => added 1 replaced 0 written 1 minted 0 cleared 0 | slot stale -> usable | writes 1 | log [\"[video-import] added 1, replaced 0, kept 0, same 0, skipped 0, wrote 1 password\"]",
  ]);
});

test("an edit of an existing feed, to every kind", async (t) => {
  assert.deepEqual(print(await existingFeedRows(t, "update")), [
    "update embed->embed pw=absent => ok | slot none -> none | writes 0 | log []",
    "update embed->embed pw=empty => ok | slot none -> none | writes 0 | log []",
    "update embed->embed pw=short => ok | slot none -> none | writes 0 | log []",
    "update embed->embed pw=usable => ok | slot none -> none | writes 0 | log []",
    "update embed->external pw=absent => ok | slot none -> none | writes 0 | log []",
    "update embed->external pw=empty => ok | slot none -> none | writes 0 | log []",
    "update embed->external pw=short => ok | slot none -> none | writes 0 | log []",
    "update embed->external pw=usable => ok | slot none -> none | writes 0 | log []",
    "update embed->pull pw=absent => ok | slot none -> none | writes 1 | log []",
    "update embed->pull pw=empty => ok | slot none -> none | writes 1 | log []",
    "update embed->pull pw=short => ok | slot none -> short | writes 1 | log []",
    "update embed->pull pw=usable => ok | slot none -> usable | writes 1 | log []",
    "update embed->push pw=absent => ok | slot none -> new-minted | writes 1 | log []",
    "update embed->push pw=empty => ok | slot none -> new-minted | writes 1 | log []",
    "update embed->push pw=short => ok | slot none -> new-minted | writes 1 | log []",
    "update embed->push pw=usable => ok | slot none -> new-minted | writes 1 | log []",
    "update embed->srt pw=absent => ok | slot none -> none | writes 1 | log []",
    "update embed->srt pw=empty => ok | slot none -> none | writes 1 | log []",
    "update embed->srt pw=short => refused: An SRT passphrase must be 10 to 80 characters long. | slot none -> none | writes 0 | log []",
    "update embed->srt pw=usable => ok | slot none -> usable | writes 1 | log []",
    "update external->embed pw=absent => ok | slot none -> none | writes 0 | log []",
    "update external->embed pw=empty => ok | slot none -> none | writes 0 | log []",
    "update external->embed pw=short => ok | slot none -> none | writes 0 | log []",
    "update external->embed pw=usable => ok | slot none -> none | writes 0 | log []",
    "update external->external pw=absent => ok | slot none -> none | writes 0 | log []",
    "update external->external pw=empty => ok | slot none -> none | writes 0 | log []",
    "update external->external pw=short => ok | slot none -> none | writes 0 | log []",
    "update external->external pw=usable => ok | slot none -> none | writes 0 | log []",
    "update external->pull pw=absent => ok | slot none -> none | writes 1 | log []",
    "update external->pull pw=empty => ok | slot none -> none | writes 1 | log []",
    "update external->pull pw=short => ok | slot none -> short | writes 1 | log []",
    "update external->pull pw=usable => ok | slot none -> usable | writes 1 | log []",
    "update external->push pw=absent => ok | slot none -> new-minted | writes 1 | log []",
    "update external->push pw=empty => ok | slot none -> new-minted | writes 1 | log []",
    "update external->push pw=short => ok | slot none -> new-minted | writes 1 | log []",
    "update external->push pw=usable => ok | slot none -> new-minted | writes 1 | log []",
    "update external->srt pw=absent => ok | slot none -> none | writes 1 | log []",
    "update external->srt pw=empty => ok | slot none -> none | writes 1 | log []",
    "update external->srt pw=short => refused: An SRT passphrase must be 10 to 80 characters long. | slot none -> none | writes 0 | log []",
    "update external->srt pw=usable => ok | slot none -> usable | writes 1 | log []",
    "update pull->embed pw=absent => ok | slot old -> none | writes 1 | log []",
    "update pull->embed pw=empty => ok | slot old -> none | writes 1 | log []",
    "update pull->embed pw=short => ok | slot old -> none | writes 1 | log []",
    "update pull->embed pw=usable => ok | slot old -> none | writes 1 | log []",
    "update pull->external pw=absent => ok | slot old -> none | writes 1 | log []",
    "update pull->external pw=empty => ok | slot old -> none | writes 1 | log []",
    "update pull->external pw=short => ok | slot old -> none | writes 1 | log []",
    "update pull->external pw=usable => ok | slot old -> none | writes 1 | log []",
    "update pull->pull pw=absent => ok | slot old -> old | writes 0 | log []",
    "update pull->pull pw=empty => ok | slot old -> none | writes 1 | log []",
    "update pull->pull pw=short => ok | slot old -> short | writes 1 | log []",
    "update pull->pull pw=usable => ok | slot old -> usable | writes 1 | log []",
    "update pull->push pw=absent => ok | slot old -> new-minted | writes 1 | log []",
    "update pull->push pw=empty => ok | slot old -> new-minted | writes 1 | log []",
    "update pull->push pw=short => ok | slot old -> new-minted | writes 1 | log []",
    "update pull->push pw=usable => ok | slot old -> new-minted | writes 1 | log []",
    "update pull->srt pw=absent => ok | slot old -> old | writes 0 | log []",
    "update pull->srt pw=empty => ok | slot old -> none | writes 1 | log []",
    "update pull->srt pw=short => refused: An SRT passphrase must be 10 to 80 characters long. | slot old -> old | writes 0 | log []",
    "update pull->srt pw=usable => ok | slot old -> usable | writes 1 | log []",
    "update push->embed pw=absent => ok | slot minted -> none | writes 1 | log []",
    "update push->embed pw=empty => ok | slot minted -> none | writes 1 | log []",
    "update push->embed pw=short => ok | slot minted -> none | writes 1 | log []",
    "update push->embed pw=usable => ok | slot minted -> none | writes 1 | log []",
    "update push->external pw=absent => ok | slot minted -> none | writes 1 | log []",
    "update push->external pw=empty => ok | slot minted -> none | writes 1 | log []",
    "update push->external pw=short => ok | slot minted -> none | writes 1 | log []",
    "update push->external pw=usable => ok | slot minted -> none | writes 1 | log []",
    "update push->pull pw=absent => ok | slot minted -> none | writes 1 | log []",
    "update push->pull pw=empty => ok | slot minted -> none | writes 1 | log []",
    "update push->pull pw=short => ok | slot minted -> short | writes 1 | log []",
    "update push->pull pw=usable => ok | slot minted -> usable | writes 1 | log []",
    "update push->push pw=absent => ok | slot minted -> minted | writes 0 | log []",
    "update push->push pw=empty => ok | slot minted -> minted | writes 0 | log []",
    "update push->push pw=short => ok | slot minted -> minted | writes 0 | log []",
    "update push->push pw=usable => ok | slot minted -> minted | writes 0 | log []",
    "update push->srt pw=absent => ok | slot minted -> none | writes 1 | log []",
    "update push->srt pw=empty => ok | slot minted -> none | writes 1 | log []",
    "update push->srt pw=short => refused: An SRT passphrase must be 10 to 80 characters long. | slot minted -> minted | writes 0 | log []",
    "update push->srt pw=usable => ok | slot minted -> usable | writes 1 | log []",
    "update srt->embed pw=absent => ok | slot old -> none | writes 1 | log []",
    "update srt->embed pw=empty => ok | slot old -> none | writes 1 | log []",
    "update srt->embed pw=short => ok | slot old -> none | writes 1 | log []",
    "update srt->embed pw=usable => ok | slot old -> none | writes 1 | log []",
    "update srt->external pw=absent => ok | slot old -> none | writes 1 | log []",
    "update srt->external pw=empty => ok | slot old -> none | writes 1 | log []",
    "update srt->external pw=short => ok | slot old -> none | writes 1 | log []",
    "update srt->external pw=usable => ok | slot old -> none | writes 1 | log []",
    "update srt->pull pw=absent => ok | slot old -> old | writes 0 | log []",
    "update srt->pull pw=empty => ok | slot old -> none | writes 1 | log []",
    "update srt->pull pw=short => ok | slot old -> short | writes 1 | log []",
    "update srt->pull pw=usable => ok | slot old -> usable | writes 1 | log []",
    "update srt->push pw=absent => ok | slot old -> new-minted | writes 1 | log []",
    "update srt->push pw=empty => ok | slot old -> new-minted | writes 1 | log []",
    "update srt->push pw=short => ok | slot old -> new-minted | writes 1 | log []",
    "update srt->push pw=usable => ok | slot old -> new-minted | writes 1 | log []",
    "update srt->srt pw=absent => ok | slot old -> old | writes 0 | log []",
    "update srt->srt pw=empty => ok | slot old -> none | writes 1 | log []",
    "update srt->srt pw=short => refused: An SRT passphrase must be 10 to 80 characters long. | slot old -> old | writes 0 | log []",
    "update srt->srt pw=usable => ok | slot old -> usable | writes 1 | log []",
  ]);
});

test("an import that replaces an existing feed, with every kind", async (t) => {
  assert.deepEqual(print(await existingFeedRows(t, "import-replace")), [
    "import-replace embed->embed pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->embed pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->embed pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->embed pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->external pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->external pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->external pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->external pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->pull pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->pull pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->pull pw=short => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> short | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace embed->pull pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace embed->push pw=absent => added 0 replaced 1 written 0 minted 1 cleared 0 | slot none -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace embed->push pw=empty => added 0 replaced 1 written 0 minted 1 cleared 0 | slot none -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace embed->push pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-replace embed->push pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace embed->srt pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->srt pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace embed->srt pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-replace embed->srt pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace external->embed pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->embed pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->embed pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->embed pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->external pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->external pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->external pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->external pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->pull pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->pull pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->pull pw=short => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> short | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace external->pull pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace external->push pw=absent => added 0 replaced 1 written 0 minted 1 cleared 0 | slot none -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace external->push pw=empty => added 0 replaced 1 written 0 minted 1 cleared 0 | slot none -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace external->push pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-replace external->push pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace external->srt pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->srt pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot none -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace external->srt pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot none -> none | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-replace external->srt pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot none -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace pull->embed pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->embed pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->embed pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->embed pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->external pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->external pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->external pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->external pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->pull pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->pull pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->pull pw=short => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> short | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace pull->pull pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace pull->push pw=absent => added 0 replaced 1 written 0 minted 1 cleared 0 | slot old -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace pull->push pw=empty => added 0 replaced 1 written 0 minted 1 cleared 0 | slot old -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace pull->push pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-replace pull->push pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace pull->srt pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->srt pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace pull->srt pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-replace pull->srt pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace push->embed pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->embed pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->embed pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->embed pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->external pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->external pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->external pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->external pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->pull pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->pull pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->pull pw=short => added 0 replaced 1 written 1 minted 0 cleared 0 | slot minted -> short | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace push->pull pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot minted -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace push->push pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> minted | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->push pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> minted | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->push pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot minted -> minted | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-replace push->push pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot minted -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace push->srt pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->srt pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot minted -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace push->srt pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot minted -> minted | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-replace push->srt pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot minted -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace srt->embed pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->embed pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->embed pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->embed pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->external pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->external pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->external pw=short => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->external pw=usable => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> none | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->pull pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->pull pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->pull pw=short => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> short | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace srt->pull pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace srt->push pw=absent => added 0 replaced 1 written 0 minted 1 cleared 0 | slot old -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace srt->push pw=empty => added 0 replaced 1 written 0 minted 1 cleared 0 | slot old -> new-minted | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, made 1 new publish password\"]",
    "import-replace srt->push pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (The publish password in the file is not one this server accepts.) | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (The publish password in the file is not one this server accepts.)\"]",
    "import-replace srt->push pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
    "import-replace srt->srt pw=absent => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->srt pw=empty => added 0 replaced 1 written 0 minted 0 cleared 0 | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0\"]",
    "import-replace srt->srt pw=short => added 0 replaced 0 written 0 minted 0 cleared 0 skipped (An SRT passphrase must be 10 to 80 characters long.) | slot old -> old | writes 0 | log [\"[video-import] added 0, replaced 0, kept 0, same 0, skipped 1; skipped \\\"<feed>\\\" (An SRT passphrase must be 10 to 80 characters long.)\"]",
    "import-replace srt->srt pw=usable => added 0 replaced 1 written 1 minted 0 cleared 0 | slot old -> usable | writes 1 | log [\"[video-import] added 0, replaced 1, kept 0, same 0, skipped 0, wrote 1 password\"]",
  ]);
});

// A leftover password is cleared from a new feed's id on import; the report
// names those feeds apart from the ones whose address changed, since an
// operator restoring feeds from an export made without passwords must enter
// them again. Only an import that lands says so.

test("an import names the new feeds whose leftover password it cleared, apart from the moved ones", async (t) => {
  const moved = await existing("Moved cam", "pull");
  const leftover = { pull: "Left pull", srt: "Left srt", embed: "Left embed", external: "Left external" } as const;
  for (const name of Object.values(leftover)) await secretsStore.setSecret(feedSecretSlot(idOf(name)), "password", STALE);
  const said = recordConsole(t);
  const result = await videoService.importFeeds({
    bundle: {
      kind: "stage-utility-video-feeds",
      version: 1,
      feeds: [
        ...Object.entries(leftover).map(([variant, name]) => ({ id: idOf(name), ...body(name, variant as Variant, "absent") })),
        { id: moved, name: "Moved cam", source: { kind: "pull", url: "rtsp://192.0.2.99/s", username: "" } },
        { id: "fresh-cam", ...body("Fresh cam", "pull", "absent") },
      ],
    },
  });
  t.mock.restoreAll();
  // What the import said ends here, as the old capture did.
  const lines = said.text("log", "warn");
  const everything = said.everything();
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual([...result.report.passwordsLeftBehind].sort(), Object.values(leftover).sort());
  assert.deepEqual(result.report.passwordsCleared, ["Moved cam"], "a leftover clear counted as an address change");
  for (const name of Object.values(leftover)) {
    assert.equal(await stored(idOf(name)), undefined, `${name} kept the leftover password`);
    assert.ok(lines.includes(`[video] ${name}: needs a password entered again: a password was stored under the same id, and a stored password is never reused for a newly imported feed`), `no line for ${name}: ${JSON.stringify(lines)}`);
  }
  assert.ok(lines.some((l) => l.startsWith("[video-import] ") && l.includes("cleared 4 passwords left under a new feed's id")), JSON.stringify(lines));
  // A password is absent at every level and from every Error's stack: everything() is read.
  assert.equal(FAKES.some((f) => everything.includes(f)), false, "a password reached the log");
  for (const id of [moved, "fresh-cam", ...Object.values(leftover).map(idOf)]) await videoService.removeFeed(id);
});

test("an import with no leftover password names none", async () => {
  const result = await videoService.importFeeds({ bundle: bundle({ id: "clean-cam", ...body("Clean cam", "pull", "absent") }) });
  assert.ok(result.ok);
  assert.deepEqual(result.report.passwordsLeftBehind, []);
  await videoService.removeFeed("clean-cam");
});

test("an import rolled back after clearing a leftover password puts it back and says nothing was changed", async (t) => {
  await secretsStore.setSecret(feedSecretSlot("left-a"), "password", STALE);
  const realSet = secretsStore.setSecret.bind(secretsStore);
  t.mock.method(secretsStore, "setSecret", async (...args: Parameters<typeof realSet>) => {
    if (args[0] === feedSecretSlot("push-b")) throw new Error("secrets disk full");
    return realSet(...args);
  });
  const said = recordConsole(t);
  await assert.rejects(
    videoService.importFeeds({
      bundle: { kind: "stage-utility-video-feeds", version: 1, feeds: [{ id: "left-a", ...body("Left A", "pull", "absent") }, { id: "push-b", ...body("Push B", "push", "absent") }] },
    }),
    /secrets disk full/,
  );
  t.mock.restoreAll();
  // What the import said ends here, as the old capture did.
  const lines = said.text("log", "warn", "error");
  const everyLine = said.text();
  assert.equal(await stored("left-a"), STALE, "the rollback did not put the leftover password back");
  // The claim is absent at every level, so every level is read.
  assert.equal(everyLine.some((l) => l.includes("needs a password entered again")), false, `a rolled-back import claimed a clear: ${JSON.stringify(everyLine)}`);
  assert.ok(lines.some((l) => l.includes("import failed, nothing was changed")), JSON.stringify(lines));
  await secretsStore.clearSecrets(feedSecretSlot("left-a"));
});
