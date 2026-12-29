// A file or an answer that will not parse says where, never what.
//
// V8's JSON.parse message quotes about ten characters either side of the fault
// ('Unexpected token 'P', ..."secret": PLAINTEXT-"... is not valid JSON'), and
// these are texts that hold credentials: settings.json keeps the ones not yet
// moved into secrets.bin, a config snapshot carries settings.json whole, and a
// token endpoint's answer is the token. Each case below puts the marker
// unquoted where the parse fails, so the message on beta quoted a piece of it,
// and checks every log line and every reply (with its cause chain) for any
// six-character piece of it, which a ten-character quote always contains.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { inspect } from "node:util";
import { describe, it } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { fakeNetwork } from "./fixtures/fake-network.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const said = recordConsole();
const TMP = tempDataDir("stage-parse-errors-", { home: true });
const { parseJson, JsonParseError } = await import("./parse-json.js");

const MARKER = "PLAINTEXT-MARKER-123";
const PIECES = Array.from({ length: MARKER.length - 5 }, (_, i) => MARKER.slice(i, i + 6));
const leaked = (text: string): string[] => PIECES.filter((p) => text.includes(p));
/** Unquoted at the fault, after a newline so the fault has a line and column to say. */
const DAMAGED = `{\n  "integrationConfigs": {"planning-center": {"secret": ${MARKER}xx}}\n}`;

const shown = (v: unknown): string => inspect(v, { depth: null });

/** What `fn` logged, and what it returned or threw, as a caller would see it. `all` is the log with
 *  the stack of every Error in it, which a message cleaned after its stack was read still holds. */
async function observe(fn: () => Promise<unknown>): Promise<{ log: string; all: string; reply: string }> {
  said.lines.length = 0;
  const reply = shown(await fn().catch((err: unknown) => err));
  return { log: said.text().join("\n"), all: said.everything(), reply };
}

function assertQuiet({ all, reply }: { all: string; reply: string }, what: string): void {
  assert.deepEqual(leaked(all), [], `${what}: the text reached the log:\n${all}`);
  assert.deepEqual(leaked(reply), [], `${what}: the text reached a reply:\n${reply}`);
}

describe("parseJson", () => {
  const thrown = (text: string): unknown => {
    try {
      parseJson(text, "x.json");
    } catch (err) {
      return err;
    }
    return null;
  };

  it("says the line and column when V8 gives an offset, and nothing of the text", () => {
    const err = thrown(`{"${MARKER}": 1,\n"b" ${MARKER}}`);
    assert.ok(err instanceof JsonParseError && err instanceof SyntaxError, shown(err));
    assert.equal((err as Error).message, "x.json is not valid JSON (line 2, column 5)");
    assert.equal((err as Error).cause, undefined);
    assert.deepEqual(leaked(shown(err)), [], shown(err));
  });

  it("finds the line and column when V8 quotes instead, then drops what it quoted", () => {
    // Cut on both sides, at the start, at the end: the three ways V8 trims its quote.
    const cases: [string, string][] = [
      [`{\n  "planning-center": {\n    "secret": ${MARKER}xx\n  }\n}`, "(line 3, column 15)"],
      [`{"a": ${MARKER}, "padding-padding-padding": 1}`, "(line 1, column 7)"],
      [`{"padding-padding-padding": 1, "a": ${MARKER}`, "(line 1, column 37)"],
    ];
    for (const [text, where] of cases) {
      const err = thrown(text);
      assert.equal((err as Error).message, `x.json is not valid JSON ${where}`, text);
      assert.deepEqual(leaked(shown(err)), [], shown(err));
    }
  });

  it("says no position when V8 quotes the whole text, so the offset is not certain", () => {
    const err = thrown(`{"o": o}`);
    assert.equal((err as Error).message, "x.json is not valid JSON");
  });

  it("cannot be handed a position by the text: only V8's own offset is used", () => {
    const err = thrown(`{"a": X in JSON at position 99 (line 9 column 9)}`);
    assert.equal((err as Error).message, "x.json is not valid JSON (line 1, column 7)");
  });
});

describe("a settings.json that will not parse", () => {
  it("is set aside and said without any piece of it", async () => {
    await fs.writeFile(path.join(TMP, "settings.json"), DAMAGED);
    const { settingsStore } = await import("./settings-store.js");
    const seen = await observe(() => settingsStore.load());
    assertQuiet(seen, "settings.json");
    assert.match(seen.log, /settings\.json could not be parsed \(corrupt, at line 2, column 56\)/, seen.log);
    const aside = (await fs.readdir(TMP)).filter((f) => f.startsWith("settings.json.corrupt-"));
    assert.equal(aside.length, 1, "not set aside by rename");
    assert.equal(await fs.readFile(path.join(TMP, aside[0]!), "utf8"), DAMAGED, "the kept file is not the one that was there");
  });
});

describe("a config snapshot that will not parse", () => {
  it("refuses the recall without any piece of it, in the log, the error or its cause", async () => {
    await fs.mkdir(path.join(TMP, "snapshots"), { recursive: true });
    await fs.writeFile(path.join(TMP, "snapshots", "damaged-1.json"), DAMAGED);
    const { configSnapshot } = await import("./config-snapshot.js");
    const seen = await observe(() => configSnapshot.recall("damaged-1"));
    assertQuiet(seen, "snapshot");
    assert.match(seen.reply, /StoreReadError/, seen.reply);
    assert.match(seen.log, /damaged-1\.json is not valid JSON \(line 2, column 56\)/, seen.log);
  });
});

describe("a history record file that will not parse", () => {
  it("is left unread and said without any piece of it, split or legacy", async () => {
    const { KeyedRecordStore } = await import("./keyed-record-store.js");
    await fs.mkdir(path.join(TMP, "leak-history"), { recursive: true });
    await fs.writeFile(path.join(TMP, "leak-history", "a-1.json"), DAMAGED);
    await fs.writeFile(path.join(TMP, "leak-history.json"), DAMAGED);
    const store = new KeyedRecordStore<{ serviceKey: string; startedAt: string }>("leak-history", "leak-history.json", (r) => r.startedAt, "runtime");
    const seen = await observe(() => store.list());
    assertQuiet(seen, "keyed record");
    assert.match(seen.log, /a-1\.json in leak-history .*not valid JSON/, seen.log);
    assert.match(seen.log, /leak-history\.json .*not valid JSON/, seen.log);
  });
});

describe("a Vea token answer that is not JSON", () => {
  it("fails the test without any piece of it, in the log or the reply", async (t) => {
    const { sensourceService } = await import("./sensource-service.js");
    fakeNetwork({ "POST https://auth.sensourceinc.com/oauth/token": () => new Response(`{"access_token": ${MARKER}xx}`, { status: 200 }) }, t);
    const seen = await observe(() =>
      sensourceService.test({ clientId: "c", clientSecret: "s", apiToken: null, pollSeconds: 60, locationId: null, zoneIds: [] } as never),
    );
    assertQuiet(seen, "sensource token");
    assert.match(seen.reply, /ok: false/, seen.reply);
    assert.match(seen.reply, /not valid JSON/, seen.reply);
  });
});
