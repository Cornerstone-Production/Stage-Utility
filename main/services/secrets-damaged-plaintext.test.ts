// A secrets.bin that decrypts with the right key is the credentials in the
// clear, so nothing about what it decrypted to may reach a log line or a reply.
// One that decrypted but is not a JSON object is damaged, never a wrong key:
// read as unset, and the next save sets it aside by rename before writing.
//
// JSON.parse's own message quotes about ten characters either side of the
// fault ('..."{"secret":PLAINTEXT-"... is not valid JSON'), and that message
// once rode a cause into the [encryption] line. So the check below is for any
// six-character piece of the marker, not the whole marker, which a leak of ten
// characters never contains.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { inspect } from "node:util";
import { beforeEach, describe, it } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-secrets-damaged-", { home: true });
delete process.env.STAGE_UTILITY_KEY;
delete process.env.STAGE_UTILITY_KEY_FILE;
const BIN = path.join(TMP, "secrets.bin");

const { secretsStore } = await import("./secrets.js");
const { getEncryptionBackend } = await import("./encryption.js");

const MARKER = "PLAINTEXT-MARKER-123";
const PIECES = Array.from({ length: MARKER.length - 5 }, (_, i) => MARKER.slice(i, i + 6));

/** Every six-character piece of the marker found in `text`. */
const leaked = (text: string): string[] => PIECES.filter((p) => text.includes(p));

const internals = secretsStore as unknown as { cache: unknown; unreadable: boolean; unavailable: unknown };
const fresh = () => {
  internals.cache = null;
  internals.unreadable = false;
  internals.unavailable = null;
};
const kept = async () => (await fs.readdir(TMP)).filter((f) => f.startsWith("secrets.bin.unreadable-"));

/** secrets.bin as written by this install's own key, holding `plaintext`. */
async function seed(plaintext: string): Promise<Buffer> {
  for (const f of await kept()) await fs.rm(path.join(TMP, f));
  const body = await getEncryptionBackend().encrypt(plaintext);
  await fs.writeFile(BIN, body);
  fresh();
  return body;
}

/** Everything the store hands back about the file, rendered as a caller would
 *  see it (util.inspect walks a cause chain). */
async function replies(): Promise<string> {
  const out: unknown[] = [await secretsStore.getSecrets("planning-center"), await secretsStore.notNow(), await secretsStore.restoreRefusal()];
  await secretsStore.assertWritable().catch((err: unknown) => out.push(err));
  return out.map((v) => inspect(v, { depth: null })).join("\n");
}

const CASES: [string, string][] = [
  // Unquoted where the parse fails, so V8's message quotes it.
  ["not JSON", `{"planning-center":{"secret":${MARKER}xx}}`],
  ["JSON that is not an object", JSON.stringify([MARKER, { secret: MARKER }])],
];

for (const [name, plaintext] of CASES) {
  describe(`a secrets.bin that decrypts to ${name}`, () => {
    beforeEach(() => fs.chmod(TMP, 0o700));

    it("says so without any piece of what it decrypted to, in a log line or a reply", async () => {
      await seed(plaintext);
      let said = "";
      const lines = await captureConsoleDuringAsync(["log", "warn", "error", "info", "debug"], async () => {
        said = await replies();
      });
      const text = lines.join("\n");
      assert.deepEqual(leaked(text), [], `the decrypted text reached the log:\n${text}`);
      assert.deepEqual(leaked(said), [], `the decrypted text reached a reply:\n${said}`);
      assert.match(text, /^\[secrets\] secrets\.bin decrypts but is not/m, text);
      assert.match(text, /damaged/, text);
      assert.doesNotMatch(text, /does not decrypt|encryption key/, `a damaged file read as a key problem:\n${text}`);
      assert.match((await secretsStore.notNow()) ?? "", /damaged/);
    });

    it("is set aside by rename on the next save, never written over, and said on [encryption]", async () => {
      const before = await seed(plaintext);
      await secretsStore.getSecrets("planning-center");
      const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
        await secretsStore.setSecrets("obs", { password: "fresh" });
      });
      const aside = await kept();
      assert.equal(aside.length, 1, `not set aside: ${(await fs.readdir(TMP)).join(", ")}`);
      assert.deepEqual(await fs.readFile(path.join(TMP, aside[0]!)), before, "the kept file is not the one that was there");
      const where = lines.filter((l) => l.startsWith("[encryption]"));
      assert.equal(where.length, 1, lines.join("\n"));
      assert.ok(where[0]!.includes(aside[0]!), `the line does not say where it went:\n${where[0]}`);
      assert.deepEqual(leaked(lines.join("\n")), [], lines.join("\n"));
      fresh();
      assert.deepEqual(await secretsStore.getSecrets("obs"), { password: "fresh" }, "the new file does not read back");
    });

    it("refuses the save with a 503 that carries none of it when the rename fails", async (t) => {
      if (process.getuid?.() === 0) return t.skip("mode bits do not apply to root");
      const before = await seed(plaintext);
      await secretsStore.getSecrets("planning-center");
      await fs.chmod(TMP, 0o500);
      let refusal: unknown = null;
      try {
        const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
          refusal = await secretsStore.setSecrets("obs", { password: "fresh" }).then(() => null, (err: unknown) => err);
        });
        assert.deepEqual(leaked(lines.join("\n")), [], lines.join("\n"));
      } finally {
        await fs.chmod(TMP, 0o700);
      }
      assert.equal((refusal as { status?: number } | null)?.status, 503, inspect(refusal));
      assert.deepEqual(leaked(inspect(refusal, { depth: null })), [], inspect(refusal));
      assert.deepEqual(await fs.readFile(BIN), before, "written over");
    });
  });
}

describe("a secrets.bin that cannot be opened", () => {
  it("refuses a restore naming its permissions, not the encryption key", async (t) => {
    if (process.getuid?.() === 0) return t.skip("mode bits do not apply to root");
    await seed(JSON.stringify({ obs: { password: "x" } }));
    await fs.chmod(BIN, 0o000);
    try {
      let refusal: Error | null = null;
      await captureConsoleDuringAsync(["error"], async () => {
        refusal = await secretsStore.restoreRefusal();
      });
      const message = (refusal as Error | null)?.message ?? "";
      assert.match(message, /^The restore was refused: secrets\.bin cannot be read/, message);
      assert.match(message, /permissions/, message);
      assert.doesNotMatch(message, /encryption key/, message);
    } finally {
      await fs.chmod(BIN, 0o600);
      fresh();
    }
  });
});

// A key is as much the file's content as a value is. A hand-edited or damaged
// file can put credential text where a field or slot name goes, and the
// not-text report named the key it read, so the marker reached the log whole.
describe("a secrets.bin whose key names hold the text", () => {
  const KEYED: [string, unknown][] = [
    ["a field name", { "planning-center": { [MARKER]: 5 } }],
    ["a slot name", { [MARKER]: 5, [`wireless:${MARKER}`]: { pin: 1 } }],
  ];
  for (const [name, blob] of KEYED) {
    it(`says nothing of ${name} on load, or when a save replaces the slot`, async () => {
      await seed(JSON.stringify(blob));
      const lines = await captureConsoleDuringAsync(["log", "warn", "error", "info", "debug"], async () => {
        await secretsStore.getSecrets("planning-center");
        await secretsStore.setSecrets("planning-center", { secret: "fresh" });
      });
      const text = lines.join("\n");
      assert.deepEqual(leaked(text), [], `a key from the file reached the log:\n${text}`);
      assert.match(text, /^\[secrets\] .* in secrets\.bin (has|is not a slot)/m, text);
    });
  }
});
