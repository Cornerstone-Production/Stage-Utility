// What a reply may say about a failure (reply-error.ts), and the one writer every
// error reply goes through (error() in routes/context.ts).
//
// The errors here are real ones where it matters: the errno comes from node's own
// fs, not a hand-typed string, because the dispatcher decides on `code`.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { StoreReadError } from "./data-store.js";
import { replyMessage, replyStatus, replyText } from "./reply-error.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// A real data directory is never resolved by a test: see app-paths.ts.
tempDataDir("reply-error-");

const { error } = await import("./routes/context.js");

/** The error node throws for a file that is not there. */
async function realNoEntry(): Promise<Error> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stage-reply-"));
  try {
    return await fs.readFile(path.join(dir, "settings.json")).then(
      () => new Error("expected a failure"),
      (err: Error) => err,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("replyMessage", () => {
  it("answers a real filesystem error in words, with no path", async () => {
    const err = await realNoEntry();
    assert.match(err.message, /ENOENT/, "the fixture is not a filesystem error");
    const said = replyMessage(err);
    assert.equal(said, "The server could not read or write its data folder. The log page has the cause.");
  });

  it("tells a full disk from a refused write", () => {
    const full = replyMessage(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
    const refused = replyMessage(Object.assign(new Error("EACCES: permission denied, open '/var/data/x.json'"), { code: "EACCES" }));
    assert.match(full, /^The server's disk is full\./);
    assert.match(refused, /^The server is not allowed to use its data folder\./);
  });

  it("knows a filesystem error by its message when the code was lost", () => {
    assert.match(replyMessage(new Error("EACCES: permission denied, open '/var/data/x.json'")), /not allowed/);
  });

  it("leaves the app's own sentence as it was written", () => {
    assert.equal(replyMessage(new Error("Service type 7 not found")), "Service type 7 not found");
    assert.equal(replyMessage("a thrown string"), "a thrown string");
  });

  it("keeps the sentence of an error that declares its own status, code and all", () => {
    // StoreReadError carries the errno as its `code` and a 503: the app's own words about an unreadable file.
    const refusal = Object.assign(new Error("settings.json could not be read (EACCES)"), { code: "EACCES", status: 503 });
    assert.equal(replyMessage(refusal), "settings.json could not be read (EACCES)");
  });

  it("keeps a wrapper's own words and takes the path out of the failure it wraps", () => {
    const wrapped = new Error("could not convert the background: EACCES: permission denied, open '/home/pi/.stage-utility/plots/a.png'");
    assert.equal(replyMessage(wrapped), "could not convert the background: EACCES: permission denied, open 'a file on the server'");
  });

  it("logs what it shortened", (t) => {
    const lines = captureConsole(t, "warn");
    replyMessage(new Error("could not convert: open '/home/pi/a.png'"));
    assert.ok(lines.some((l) => l.includes("/home/pi/a.png")), "the cause was dropped from the log");
  });
});

describe("replyStatus", () => {
  it("answers a real filesystem failure 500, whatever the route's own refusal answers", async () => {
    const err = await realNoEntry();
    assert.equal(replyStatus(err, 400), 500);
    assert.equal(replyStatus(err, 422), 500);
  });

  it("keeps the 503 of an unreadable store", async () => {
    assert.equal(replyStatus(new StoreReadError("settings.json", await realNoEntry())), 503);
  });

  it("leaves the route's own refusal at its status", () => {
    assert.equal(replyStatus(new Error("body.mode must be sideways"), 400), 400);
    assert.equal(replyStatus(new Error("no such rule"), 404), 404);
  });

  it("keeps a status an error declares (409, 413) and answers the fallback for one it does not", () => {
    assert.equal(replyStatus(Object.assign(new Error("recording"), { status: 409 }), 400), 409);
    assert.equal(replyStatus(Object.assign(new Error("gone"), { status: 404 }), 400), 404);
    assert.equal(replyStatus(Object.assign(new Error("odd"), { status: 418 }), 400), 400);
    assert.equal(replyStatus(new Error("no status")), 500);
  });
});

describe("replyText", () => {
  it("takes out stack frames and every path shape, and nothing else", () => {
    const text = [
      "Error: boom at /Users/someone/app/main/x.ts",
      "    at save (/Users/someone/app/main/x.ts:10:5)",
      "    at async run (file:///Users/someone/app/main/y.ts:1:1)",
      "renamed 'C:\\Users\\someone\\data\\a.json' -> '/tmp/b/a.json'",
    ].join("\n");
    const out = replyText(text);
    assert.ok(!/Users|\/tmp|\bat save\b|\bat async\b/.test(out), out);
    assert.match(out, /^Error: boom at a file on the server/);
  });

  it("takes out each rooted shape: quoted with spaces, a drive letter, a file url, an unquoted root", () => {
    for (const [text, gone] of [
      ["open 'C:\\Program Files\\Stage Utility\\data\\settings.json'", "Files"],
      ["open '/Users/someone/Library/Application Support/x/settings.json'", "Support"],
      ["failed at file:///home/pi/x.json", "home/pi"],
      ["write /media/pi/USB/backup.zip failed", "media/pi"],
      ["write /opt/stage/x.json failed", "opt/stage"],
    ] as const) {
      const out = replyText(text);
      assert.ok(!out.includes(gone), `${text} -> ${out}`);
      assert.ok(out.includes("a file on the server"), out);
    }
  });

  it("leaves a url path, a media type and a plain sentence alone", () => {
    for (const same of [
      "Unknown route '/api/views/abc'",
      'must start with "/run/start"',
      "HTTP 401 from /api/traffic?x=1","Not found: GET /api/nothing", "expected application/json", "body.ms (non-negative number) required", "Companion has no page 4"]) {
      assert.equal(replyText(same), same);
    }
  });
});

describe("error()", () => {
  function reply(): { res: never; sent: () => { status: number; body: { error: string } } } {
    let status = 0;
    let body = "";
    const res = {
      headersSent: false,
      setHeader() {},
      writeHead(s: number) {
        status = s;
      },
      end(b: string) {
        body = b;
      },
    };
    return { res: res as never, sent: () => ({ status, body: JSON.parse(body) as { error: string } }) };
  }

  it("shortens a message that names a file, and logs the whole of it", (t) => {
    const lines = captureConsole(t, "warn");
    const r = reply();
    error(r.res, "could not save: ENOSPC: no space left on device, write '/home/pi/.stage-utility/settings.json'", 500);
    const { status, body } = r.sent();
    assert.equal(status, 500);
    assert.ok(!body.error.includes("/home/pi"), body.error);
    assert.ok(lines.some((l) => l.includes("/home/pi/.stage-utility/settings.json")), "the log lost the cause");
  });

  it("answers an ordinary message as given, and logs nothing", (t) => {
    const lines = captureConsole(t, "warn");
    const r = reply();
    error(r.res, "body.mode must be one of two", 400, "bad-mode");
    assert.deepEqual(r.sent().body, { error: "body.mode must be one of two", code: "bad-mode" });
    assert.deepEqual(lines, []);
  });
});

// A failed `git fetch` prints its remote's URL, and a URL can carry a credential
// (https://user:token@host/...). The update result's log is served on
// /api/update/status to anyone on the LAN; the credential never is.
describe("replyText and a credential in a URL", () => {
  const FAKE = "FAKE_TOKEN_123";
  it("takes the user and password out of a URL, and leaves the rest of it", () => {
    const out = replyText(`fatal: unable to access 'https://someone:${FAKE}@127.0.0.1:9/x.git/': Failed to connect`);
    assert.equal(out, "fatal: unable to access 'https://127.0.0.1:9/x.git/': Failed to connect");
    assert.equal(replyText(`remote: https://x-access-token:${FAKE}@github.com/o/r.git`), "remote: https://github.com/o/r.git");
  });
  it("leaves a URL with no credential, and git's own ssh form, as they are", () => {
    for (const text of ["fatal: unable to access 'https://github.com/o/r.git/'", "git@github.com:o/r.git: Permission denied"]) {
      assert.equal(replyText(text), text);
    }
  });
});
