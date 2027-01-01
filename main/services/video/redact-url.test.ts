// redact-url.test.ts — every credential shape a relay URL can carry, stripped
// from text before it reaches a log line or an Error message. Each case is a
// shape this app itself builds (reconcile-plan.ts's pullSource, the push
// addresses) or one an operator can paste as a pull address.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { urlWithoutCredentials, withoutCredentials } from "./redact-url.js";

const cases: { name: string; text: string; secret: string; expected: string }[] = [
  {
    name: "userinfo",
    text: "'rtsp://admin:s3cret@192.0.2.1/s' is not a valid URL",
    secret: "s3cret",
    expected: "'rtsp://192.0.2.1/s' is not a valid URL",
  },
  {
    name: "userinfo whose password holds a raw @, split from the host on the last one",
    text: "'rtsp://admin:p@ss@192.0.2.1/s' is not a valid URL",
    secret: "ss@",
    expected: "'rtsp://192.0.2.1/s' is not a valid URL",
  },
  {
    name: "userinfo whose password holds a ?",
    text: "rtsp://admin:pa?ss@192.0.2.5/s",
    secret: "pa?ss",
    expected: "rtsp://192.0.2.5/s",
  },
  {
    name: "userinfo whose password holds a ?, inside an error line",
    text: "Invalid URL: rtsp://admin:se?cret@cam/stream",
    secret: "se?cret",
    expected: "Invalid URL: rtsp://cam/stream",
  },
  {
    name: "userinfo whose password holds a hash",
    text: "'rtsp://admin:pa#ss@192.0.2.5/s' is not a valid URL",
    secret: "pa#ss",
    expected: "'rtsp://192.0.2.5/s' is not a valid URL",
  },
  {
    name: "userinfo whose password holds a /",
    text: "'rtsp://admin:pa/ss@192.0.2.5/s' is not a valid URL",
    secret: "ss@",
    expected: "'rtsp://192.0.2.5/s' is not a valid URL",
  },
  {
    name: "userinfo whose password holds /, ?, # and @ together, inside an error line",
    text: "dial rtsp://admin:a/b?c#d@e@cam/stream: connection refused",
    secret: "a/b",
    expected: "dial rtsp://cam/stream: connection refused",
  },
  {
    name: "two addresses on one line, the second with a / in its password",
    text: "rtsp://cam1/s ok; rtsp://op:x/y@cam2/s failed",
    secret: "x/y",
    expected: "rtsp://cam1/s ok; rtsp://cam2/s failed",
  },
  {
    // Accepted over-redaction, not a requirement: with no userinfo at all, an @
    // in the query is indistinguishable from the end of a password containing a
    // ?, and a redactor must resolve that toward taking too much. This case
    // used to pin the opposite, which is what let the ? and hash passwords through.
    name: "(accepted over-redaction) the text up to an @ in the query after a bare host",
    text: "http://192.0.2.7?contact=a@b.example failed",
    secret: "contact=a",
    expected: "http://b.example failed",
  },
  {
    name: "an SRT pull's passphrase, in the shape the relay reported a malformed host",
    text: "'srt://ho%zzst:9000?passphrase=SECRETPASS123' is not a valid URL",
    secret: "SECRETPASS123",
    expected: "'srt://ho%zzst:9000?passphrase=<redacted>' is not a valid URL",
  },
  {
    name: "a passphrase after other query parameters, then more",
    text: "dial srt://192.0.2.5:9000?mode=caller&passphrase=p%40ssword1&latency=200 failed",
    secret: "p%40ssword1",
    expected: "dial srt://192.0.2.5:9000?mode=caller&passphrase=<redacted>&latency=200 failed",
  },
  {
    name: "an RTMP publish address's pass",
    text: "rtmp://192.0.2.9:1935/cam?user=video&pass=swordfishswordfish",
    secret: "swordfishswordfish",
    expected: "rtmp://192.0.2.9:1935/cam?user=video&pass=<redacted>",
  },
  {
    name: "a pwd query value",
    text: "http://192.0.2.7/stream.m3u8?pwd=hunter2hunter2",
    secret: "hunter2hunter2",
    expected: "http://192.0.2.7/stream.m3u8?pwd=<redacted>",
  },
  {
    name: "an SRT publish streamid",
    text: "srt://192.0.2.9:8890?streamid=publish:cam:video:swordfishswordfish",
    secret: "swordfishswordfish",
    expected: "srt://192.0.2.9:8890?streamid=publish:cam:video:<redacted>",
  },
  {
    name: "an SRT read streamid, percent-encoded",
    text: "srt://192.0.2.9:8890?streamid=read%3Acam%3Aviewer%3Atopsecret99",
    secret: "topsecret99",
    expected: "srt://192.0.2.9:8890?streamid=read%3Acam%3Aviewer%3A<redacted>",
  },
  {
    name: "a keyed SRT streamid's s",
    text: "srt://192.0.2.9:8890?streamid=#!::r=cam,u=viewer,s=topsecret99",
    secret: "topsecret99",
    expected: "srt://192.0.2.9:8890?streamid=#!::r=cam,u=viewer,s=<redacted>",
  },
  {
    name: "a keyed SRT streamid's s after a user with a space and a quote",
    text: "srt://192.0.2.9:8890?streamid=#!::r=cam,u=o'brien desk, s=topsecret99",
    secret: "topsecret99",
    expected: "srt://192.0.2.9:8890?streamid=#!::r=cam,u=o'brien desk, s=<redacted>",
  },
  {
    name: "an SRT publish streamid whose user holds an encoded space",
    text: "srt://192.0.2.9:8890?streamid=publish:cam:front%20desk:topsecret99",
    secret: "topsecret99",
    expected: "srt://192.0.2.9:8890?streamid=publish:cam:front%20desk:<redacted>",
  },
  {
    name: "a keyed SRT streamid's s, percent-encoded",
    text: "srt://192.0.2.9:8890?streamid=%23%21%3A%3Ar%3Dcam%2Cs%3Dtopsecret99&latency=80",
    secret: "topsecret99",
    expected: "srt://192.0.2.9:8890?streamid=%23%21%3A%3Ar%3Dcam%2Cs%3D<redacted>&latency=80",
  },
  {
    name: "a password query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&password=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&password=<redacted>&fps=30 failed",
  },
  {
    name: "a passwd query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&passwd=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&passwd=<redacted>&fps=30 failed",
  },
  {
    name: "a pass query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&pass=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&pass=<redacted>&fps=30 failed",
  },
  {
    name: "a pwd query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&pwd=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&pwd=<redacted>&fps=30 failed",
  },
  {
    name: "a passphrase query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&passphrase=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&passphrase=<redacted>&fps=30 failed",
  },
  {
    name: "a secret query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&secret=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&secret=<redacted>&fps=30 failed",
  },
  {
    name: "a token query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&token=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&token=<redacted>&fps=30 failed",
  },
  {
    name: "a access_token query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&access_token=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&access_token=<redacted>&fps=30 failed",
  },
  {
    name: "a auth query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&auth=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&auth=<redacted>&fps=30 failed",
  },
  {
    name: "a authorization query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&authorization=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&authorization=<redacted>&fps=30 failed",
  },
  {
    name: "a key query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&key=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&key=<redacted>&fps=30 failed",
  },
  {
    name: "a apikey query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&apikey=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&apikey=<redacted>&fps=30 failed",
  },
  {
    name: "a api_key query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&api_key=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&api_key=<redacted>&fps=30 failed",
  },
  {
    name: "a sig query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&sig=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&sig=<redacted>&fps=30 failed",
  },
  {
    name: "a signature query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&signature=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&signature=<redacted>&fps=30 failed",
  },
  {
    name: "a PassWord query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&PassWord=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&PassWord=<redacted>&fps=30 failed",
  },
  {
    name: "a TOKEN query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&TOKEN=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&TOKEN=<redacted>&fps=30 failed",
  },
  {
    name: "a x-api-key query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&x-api-key=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&x-api-key=<redacted>&fps=30 failed",
  },
  {
    name: "a client_secret query value",
    text: "rtsp://192.0.2.5:554/cam?mode=live&client_secret=Zq9xK2mW&fps=30 failed",
    secret: "Zq9xK2mW",
    expected: "rtsp://192.0.2.5:554/cam?mode=live&client_secret=<redacted>&fps=30 failed",
  },
  {
    name: "a first-parameter token on an http address",
    text: "http://192.0.2.7/live.m3u8?token=abc.def-123_xyz",
    secret: "abc.def-123_xyz",
    expected: "http://192.0.2.7/live.m3u8?token=<redacted>",
  },
  {
    name: "a percent-encoded password value",
    text: "rtsp://192.0.2.7/s?password=p%40ss%20w%2Frd&x=1",
    secret: "p%40ss",
    expected: "rtsp://192.0.2.7/s?password=<redacted>&x=1",
  },
  {
    name: "a secret before a fragment",
    text: "http://192.0.2.7/s?secret=hush1234#live",
    secret: "hush1234",
    expected: "http://192.0.2.7/s?secret=<redacted>#live",
  },
];

for (const c of cases) {
  test(`strips ${c.name}`, () => {
    const out = withoutCredentials(c.text);
    assert.equal(out.includes(c.secret), false, `the secret survived: ${out}`);
    assert.equal(out, c.expected);
  });
}

test("leaves a streamid with no password, and words that only end in pass, alone", () => {
  const text = "srt://h:8890?streamid=publish:cam and bypass=1 compass=north";
  assert.equal(withoutCredentials(text), text);
});

const SECRET_NAMES = [
  "authToken", "accessToken", "streamKey", "apiToken", "wmsAuthSign", "passKey", "api_key", "x-api-key", "client_secret",
  "p%61ssword", "Credentials", "credential", "authorization", "PassWord",
  "jwt", "pw", "user_pw", "loginpas", "hdnts", "hdnea", "hdntl", "hmac",
];
for (const n of SECRET_NAMES) {
  for (const [sep, form] of [["?", "a"], ["&", "b"], [";", "c"], ["#", "d"]] as const) {
    test(`hides ${n} after ${sep} (${form})`, () => {
      const text = sep === "?" ? `rtsp://192.0.2.5/s?${n}=SeCrEt9&fps=30` : `rtsp://192.0.2.5/s?x=1${sep}${n}=SeCrEt9&fps=30`;
      for (const out of [withoutCredentials(text), urlWithoutCredentials(text)]) {
        assert.equal(out.includes("SeCrEt9"), false, out);
        assert.ok(out.includes("fps=30") || sep === "#", out);
      }
    });
  }
}

test("the camelCase set from the review, in one address", () => {
  const url = "rtsp://192.0.2.5/s?authToken=X1&accessToken=X2&streamKey=X3&apiToken=X4&wmsAuthSign=X5&passKey=X6";
  assert.equal(urlWithoutCredentials(url), "rtsp://192.0.2.5/s?authToken=<redacted>&accessToken=<redacted>&streamKey=<redacted>&apiToken=<redacted>&wmsAuthSign=<redacted>&passKey=<redacted>");
});

for (const n of ["auth_mode", "key_frame", "keyint", "author", "passthrough", "tokens", "passes", "passive", "sigma", "monkey", "bypass", "keyframe", "pwm", "pw_mode", "loginuse", "jwts"]) {
  test(`keeps ${n}`, () => {
    const text = `rtsp://192.0.2.5/s?${n}=basic&fps=30`;
    assert.equal(withoutCredentials(text), text);
    assert.equal(urlWithoutCredentials(text), text);
  });
}

test("free text: a secret with raw spaces, as a relay error echoes it, leaves no tail", () => {
  const out = withoutCredentials("dial rtsp://192.0.2.5/s?password=two words here&fps=30: connection refused");
  assert.equal(out, "dial rtsp://192.0.2.5/s?password=<redacted>&fps=30: connection refused");
  assert.equal(withoutCredentials("bad url rtsp://h/s?token=a b c d"), "bad url rtsp://h/s?token=<redacted>");
});

// A whole address, as the feed log lines hold it: nothing else in the string,
// so a value runs to the next & or # and may hold a space, which free text
// cannot tell from the end of the address.
const wholeUrls: { name: string; url: string; secret: string; expected: string }[] = [
  {
    name: "a passphrase with a space in it",
    url: "srt://192.0.2.5:9000?mode=caller&passphrase=correct horse battery&latency=200",
    secret: "horse",
    expected: "srt://192.0.2.5:9000?mode=caller&passphrase=<redacted>&latency=200",
  },
  {
    name: "a password with a space, last in the address",
    url: "rtsp://192.0.2.5/s?user=video&password=two words here",
    secret: "words",
    expected: "rtsp://192.0.2.5/s?user=video&password=<redacted>",
  },
  {
    name: "a token with an encoded space and a raw one",
    url: "http://192.0.2.5/s.m3u8?token=a%20b c&quality=hd",
    secret: "b c",
    expected: "http://192.0.2.5/s.m3u8?token=<redacted>&quality=hd",
  },
  {
    name: "userinfo whose password holds a space",
    url: "rtsp://admin:pa ss word@192.0.2.5/s",
    secret: "word",
    expected: "rtsp://192.0.2.5/s",
  },
  {
    name: "an SRT streamid password holding a space",
    url: "srt://192.0.2.9:8890?streamid=read:cam:viewer:top secret",
    secret: "secret",
    expected: "srt://192.0.2.9:8890?streamid=read:cam:viewer:<redacted>",
  },
  {
    name: "an address with nothing secret in it",
    url: "rtsp://192.0.2.5:554/Streaming/Channels/101?transportmode=unicast",
    secret: "\u0000",
    expected: "rtsp://192.0.2.5:554/Streaming/Channels/101?transportmode=unicast",
  },
];

for (const c of wholeUrls) {
  test(`strips ${c.name} from a whole address`, () => {
    const out = urlWithoutCredentials(c.url);
    assert.equal(out.includes(c.secret), false, `the secret survived: ${out}`);
    assert.equal(out, c.expected);
  });
}
