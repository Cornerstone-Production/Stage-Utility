import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseFeedInput, externalProtocol } from "./feed-input.js";

/** The kinds this build offers. */
const OFFERED = new Set(["embed", "external"] as const);
const ALL = new Set(["pull", "push", "embed", "external", "resi"] as const);

test("a name is required and trimmed", () => {
  assert.equal(parseFeedInput({ name: "  ", source: { kind: "external", url: "http://x/a.m3u8" } }, OFFERED).ok, false);
});
test("a kind this build does not offer is refused", () => {
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://10.0.0.1/s", username: "" } }, OFFERED);
  assert.equal(r.ok, false);
});
test("external needs http(s)", () => {
  assert.equal(parseFeedInput({ name: "X", source: { kind: "external", url: "file:///etc/passwd" } }, OFFERED).ok, false);
  assert.equal(parseFeedInput({ name: "X", source: { kind: "external", url: "https://cdn/x/index.m3u8" } }, OFFERED).ok, true);
});
test("pull allows rtsp, rtsps, srt, http(s) and refuses userinfo in the address", () => {
  for (const url of ["rtsp://10.0.0.1:8554/s", "rtsps://h/s", "srt://10.0.0.1:9000", "http://h/x.m3u8"]) {
    assert.equal(parseFeedInput({ name: "P", source: { kind: "pull", url, username: "" } }, ALL).ok, true, url);
  }
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://u:p@10.0.0.1/s", username: "" } }, ALL);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /own fields/);
  assert.equal(parseFeedInput({ name: "P", source: { kind: "pull", url: "udp://h:1", username: "" } }, ALL).ok, false);
  // A password alone, with no username before the colon, is still a credential.
  const pwOnly = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://:pw@10.0.0.1/s", username: "" } }, ALL);
  assert.equal(pwOnly.ok, false);
  assert.match((pwOnly as { error: string }).error, /own fields/);
});
test("an SRT address that carries a passphrase is refused, and says where it goes", () => {
  for (const url of ["srt://h:9000?passphrase=correct-horse-battery", "srt://h:9000?streamid=x&Passphrase=correct-horse-battery", "srt://h:9000?passphrase="]) {
    const r = parseFeedInput({ name: "P", source: { kind: "pull", url, username: "" } }, ALL);
    assert.equal(r.ok, false, url);
    assert.match((r as { error: string }).error, /passphrase in the Password field, not the address/, url);
  }
  // streamid is not a secret: it stays accepted.
  assert.equal(parseFeedInput({ name: "P", source: { kind: "pull", url: "srt://h:9000?streamid=read:cam", username: "" } }, ALL).ok, true);
});
test("push needs a known protocol", () => {
  assert.equal(parseFeedInput({ name: "P", source: { kind: "push", protocol: "rtsp" } }, ALL).ok, false);
  assert.equal(parseFeedInput({ name: "P", source: { kind: "push", protocol: "whip" } }, ALL).ok, true);
});
test("a pull password is returned separately, never inside the source", () => {
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://h/s", username: "admin" }, password: "pw" }, ALL);
  assert.ok(r.ok);
  assert.equal((r as { password?: string }).password, "pw");
  assert.equal(JSON.stringify((r as { source: unknown }).source).includes("pw"), false);
});
test("pull username defaults to empty when omitted", () => {
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://h/s" } }, ALL);
  assert.ok(r.ok);
  assert.equal((r as { source: { username: string } }).source.username, "");
});
test("non-string password is refused", () => {
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://h/s", username: "" }, password: 123 }, ALL);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /must be text/);
});
test("external protocol follows the path", () => {
  assert.equal(externalProtocol("https://h/live/index.m3u8?t=1"), "hls");
  assert.equal(externalProtocol("http://h/cam/whep"), "whep");
});
test("external refuses a username or password in the address, like pull", () => {
  for (const url of ["https://user:pw@cdn.example/live/index.m3u8", "http://user@h/cam/whep", "http://:pw@h/cam/whep"]) {
    const r = parseFeedInput({ name: "X", source: { kind: "external", url } }, OFFERED);
    assert.equal(r.ok, false, url);
    assert.match((r as { error: string }).error, /username and password out of the address/, url);
  }
});
test("a name may be 60 characters after trimming, not 61", () => {
  const src = { kind: "external", url: "http://h/cam/whep" };
  assert.equal(parseFeedInput({ name: ` ${"a".repeat(60)} `, source: src }, OFFERED).ok, true);
  const r = parseFeedInput({ name: "a".repeat(61), source: src }, OFFERED);
  assert.equal(r.ok, false);
  assert.equal((r as { error: string }).error, "Name must be 1–60 characters.");
});

// SRT authenticates a pull by passphrase alone, and MediaMTX refuses a
// passphrase outside 10 to 80 bytes on every dial, for ever ("config:
// Passphrase must be between 10 and 80 bytes long", from the real v1.21.1
// binary). A passphrase is plain printable ASCII, so its characters are its
// bytes. Each rule is refused at the door, with its own reason.
test("an SRT pull refuses a username, saying SRT uses only a passphrase", () => {
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "srt://10.0.0.1:9000", username: "admin" }, password: "a-long-passphrase" }, ALL);
  assert.equal(r.ok, false);
  assert.equal((r as { error: string }).error, "SRT uses a passphrase only, no username: leave Username empty.");
});

const srtPull = (password: string) =>
  parseFeedInput({ name: "P", source: { kind: "pull", url: "srt://10.0.0.1:9000", username: "" }, password }, ALL);

test("an SRT passphrase must be 10 to 80 characters, and an empty one still clears it", () => {
  for (const bad of ["a".repeat(9), "a".repeat(81)]) {
    const r = srtPull(bad);
    assert.equal(r.ok, false, `${bad.length} characters`);
    assert.equal((r as { error: string }).error, "An SRT passphrase must be 10 to 80 characters long.");
  }
  // Space and tilde are the two ends of printable ASCII.
  for (const good of ["a".repeat(10), "a".repeat(80), " ~".repeat(5), ""]) {
    assert.equal(srtPull(good).ok, true, `${JSON.stringify(good)}, ${good.length} characters`);
  }
});

test("an SRT passphrase that is not plain ASCII is refused with its own reason, whatever its length", () => {
  // 41 characters, 82 bytes: the length rule in characters holds, so only
  // the ASCII rule can refuse it.
  for (const bad of ["é".repeat(41), "passphrase\u00a0nbsp", "tab\tpassphrase"]) {
    const r = srtPull(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal((r as { error: string }).error, "An SRT passphrase can use only plain letters, digits, spaces and punctuation.");
  }
});

test("a stored password an SRT address would keep is held to the passphrase rules", () => {
  const edit = (password: unknown, kept: string | undefined) =>
    parseFeedInput(
      { name: "P", source: { kind: "pull", url: "srt://10.0.0.1:9000", username: "" }, ...(password === undefined ? {} : { password }) },
      ALL,
      kept,
    );
  const refused = edit(undefined, "admin123");
  assert.equal(refused.ok, false, "an 8-character RTSP password became an SRT passphrase");
  assert.match((refused as { error: string }).error, /^An SRT passphrase must be 10 to 80 characters long\. The password saved for this feed/);
  assert.equal(edit(undefined, "a-long-passphrase").ok, true);
  assert.equal(edit(undefined, undefined).ok, true, "no stored password, nothing to refuse");
  assert.equal(edit("a-new-long-passphrase", "admin123").ok, true, "a passphrase typed now replaces the stored one");
  assert.equal(edit("", "admin123").ok, true, "an empty password clears the stored one");
  const typed = edit("short", "a-long-passphrase");
  assert.equal(typed.ok, false);
  assert.equal((typed as { error: string }).error, "An SRT passphrase must be 10 to 80 characters long.");
});

test("the SRT rules are SRT's alone: an RTSP pull keeps its username and any password", () => {
  const r = parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://10.0.0.1/s", username: "admin" }, password: "pw" }, ALL);
  assert.equal(r.ok, true);
});

test("a pull address that is only a scheme is refused, not saved as a feed that cannot play", () => {
  for (const url of ["rtsp://", "srt://", "rtsps://"]) {
    const r = parseFeedInput({ name: "Cam", source: { kind: "pull", url, username: "" } }, new Set(["pull"]));
    assert.equal(r.ok, false, `${url} was accepted`);
    if (!r.ok) assert.match(r.error, /what comes after the scheme/);
  }
  assert.equal(parseFeedInput({ name: "Cam", source: { kind: "pull", url: "rtsp://192.0.2.10/stream", username: "" } }, new Set(["pull"])).ok, true);
});

test("a body that is not an object is Invalid input, an array included", () => {
  // An array passed the old `typeof === "object"` check and was answered "Name is
  // required." — a reader fixing the wrong thing.
  for (const bad of [null, [], [{ name: "X" }], "x", 5]) {
    assert.deepEqual(parseFeedInput(bad, OFFERED), { ok: false, error: "Invalid input." }, JSON.stringify(bad));
  }
});
test("an embed or external feed ignores audio fields the old kind left behind, even ones a pull would refuse", () => {
  const stale = { audioSourceUrl: "file:///x", audioConversion: "sideways" };
  assert.equal(parseFeedInput({ name: "E", source: { kind: "external", url: "https://cdn/x/index.m3u8" }, ...stale }, ALL).ok, true);
  assert.equal(parseFeedInput({ name: "E", source: { kind: "embed", player: "youtube-video", ref: "dQw4w9WgXcQ" }, ...stale }, ALL).ok, true);
  assert.equal(parseFeedInput({ name: "P", source: { kind: "pull", url: "rtsp://10.0.0.1/s", username: "" }, ...stale }, ALL).ok, false, "a pull still checks them");
});

test("a pull or external address and a pull username are stored without surrounding spaces", () => {
  const ext = parseFeedInput({ name: "X", source: { kind: "external", url: "  https://cdn/x/index.m3u8 " } }, ALL);
  assert.ok(ext.ok && ext.source.kind === "external");
  assert.equal(ext.ok && ext.source.kind === "external" ? ext.source.url : null, "https://cdn/x/index.m3u8");
  const pull = parseFeedInput({ name: "P", source: { kind: "pull", url: " rtsp://10.0.0.1:8554/s\t", username: " admin " } }, ALL);
  assert.ok(pull.ok && pull.source.kind === "pull");
  assert.deepEqual(pull.ok ? pull.source : null, { kind: "pull", url: "rtsp://10.0.0.1:8554/s", username: "admin" });
});

const withSub = (substreamUrl: unknown, url = "rtsp://192.0.2.10:554/PGM") => parseFeedInput({ name: "P", source: { kind: "pull", url, username: "admin", substreamUrl } }, ALL);
test("a 720p address is trimmed and kept on the source; an empty one is none", () => {
  const kept = withSub(" rtsp://192.0.2.10:554/PGM2 ");
  assert.deepEqual(kept.ok && kept.source, { kind: "pull", url: "rtsp://192.0.2.10:554/PGM", username: "admin", substreamUrl: "rtsp://192.0.2.10:554/PGM2" });
  for (const none of ["", "  ", undefined]) {
    const r = withSub(none);
    assert.deepEqual(r.ok && r.source, { kind: "pull", url: "rtsp://192.0.2.10:554/PGM", username: "admin" });
  }
});
test("a 720p address is refused off the main device or scheme, where the feed's login would go elsewhere", () => {
  const refused: [unknown, RegExp, string?][] = [
    ["rtsp://192.0.2.11:554/PGM2", /same device/],
    ["http://192.0.2.10/PGM2", /same device/],
    ["rtsp://192.0.2.10/PGM2", /same device/, "rtsps://192.0.2.10/PGM"],
    ["rtsp://admin:pw@192.0.2.10/PGM2", /own fields/],
    ["srt://192.0.2.10:9001?Passphrase=correct-horse", /SRT passphrase/, "srt://192.0.2.10:9000"],
    ["rtsp://192.0.2.10:554/PGM", /same as the main one/],
    ["PGM2", /invalid/],
    [`rtsp://192.0.2.10/${"a".repeat(2048)}`, /at most 2048/],
    [7, /must be text/],
  ];
  for (const [address, why, main] of refused) {
    const r = withSub(address, main);
    assert.equal(r.ok, false, String(address));
    assert.match((r as { error: string }).error, why);
  }
});

test("a Resi feed is a device's kind and id, and nothing else that was sent with it", () => {
  const r = parseFeedInput({ name: "Hall", source: { kind: "resi", device: "encoder", id: " enc-slate ", url: "https://resi.media/x.m3u8" }, audioConversion: "always" }, ALL);
  assert.deepEqual(r, { ok: true, name: "Hall", source: { kind: "resi", device: "encoder", id: "enc-slate" } });
  for (const source of [{ device: "screen", id: "x" }, { device: "encoder" }, { device: "decoder", id: " " }, { device: "encoder", id: "x".repeat(101) }]) {
    assert.equal(parseFeedInput({ name: "Hall", source: { kind: "resi", ...source } }, ALL).ok, false, JSON.stringify(source));
  }
});
