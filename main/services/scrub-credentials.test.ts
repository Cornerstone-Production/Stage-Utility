// The credential table for withoutCredentials, through every path its output reaches.
// tempDataDir first: replyText (the result-log tail's path) hides the data folder's path,
// which it reads.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-scrub-credentials-");
const { scrub, withoutSeveredFirstLine, withoutCredentials } = await import("./scrub.js");
const { addLogLine, getLogLines } = await import("./log-buffer.js");
const { replyText } = await import("./reply-error.js");
// Every credential shape the scrubber must take out, and every look-alike it must leave,
// one row per line: name, input, what withoutCredentials makes of it, and the secret pieces
// none of the three paths may let through (scrub(), the /log buffer, and the result-log
// tail the Updates panel serves: replyText over withoutSeveredFirstLine). Sorted by name.
const SECRET = "S3CRET";
const BIG = "a".repeat(5000);
type Row = { name: string; input: string; expected: string; secrets: string[]; bound?: number; cutTail?: boolean };
const ROWS: Row[] = [
  { name: "// inside a path", input: "https://example.com/a//b@c", expected: "https://c", secrets: [] },
  { name: "// inside a path, no @", input: "https://example.com/a//b/c", expected: "https://example.com/a//b/c", secrets: [] },
  { name: "a cut tail starting in a header's login scheme", input: `rer ${SECRET}\n[update] git fetch failed`, expected: "[update] git fetch failed", secrets: [SECRET], cutTail: true },
  { name: "a cut tail starting in a named value", input: `${SECRET}0a1&x=1 refused\n[update] git fetch failed`, expected: "[update] git fetch failed", secrets: [SECRET], cutTail: true },
  { name: "a cut tail starting in a value's name", input: "ken=hushhush refused\n[update] git fetch failed", expected: "[update] git fetch failed", secrets: ["hushhush"], cutTail: true },
  { name: "a cut tail starting mid-credential", input: `CRET@example.com/o/r.git\n[update] git fetch failed`, expected: "[update] git fetch failed", secrets: ["CRET"], cutTail: true },
  { name: "a cut tail starting mid-credential, before a space in the password", input: `er:S3 CRET@example.com/o/r.git\n[update] git fetch failed`, expected: "[update] git fetch failed", secrets: ["S3", "CRET"], cutTail: true },
  { name: "a later unrelated address on the line takes the URL before it (the cost)", input: "Cloned https://example.com/o/r. It worked. Mail ops@example.org with questions.", expected: "Cloned https://example.org with questions.", secrets: [] }, // hygiene-allow: the over-removal a scrub that fails closed accepts
  { name: "an email address in prose", input: "mail admin@example.com now", expected: "mail admin@example.com now", secrets: [] },
  { name: "bracketed IPv6 host with a port", input: `https://user:${SECRET}@[2001:db8::1]:8443/x`, expected: "https://[2001:db8::1]:8443/x", secrets: [SECRET] },
  { name: "empty password", input: "https://user:@example.com/x", expected: "https://example.com/x", secrets: ["user:"] },
  { name: "empty user", input: `https://:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "environment variable", input: `run GITHUB_TOKEN=${SECRET} node x`, expected: "run GITHUB_TOKEN=<redacted> node x", secrets: [SECRET] },
  { name: "environment variable holding JSON, a space in the value inside", input: `GITHUB_TOKEN={"password":"S3 CRET"} failed`, expected: 'GITHUB_TOKEN=<redacted>":"<redacted>"} failed', secrets: ["S3", "CRET"] },
  { name: "form body", input: `client_id=a&client_secret=${SECRET}&grant_type=refresh_token`, expected: "client_id=a&client_secret=<redacted>&grant_type=refresh_token", secrets: [SECRET] },
  { name: "form value after =, a login scheme before it", input: `authorization=Bearer ${SECRET} sent`, expected: "authorization=Bearer <redacted> sent", secrets: [SECRET] },
  { name: "form value in quotes, with a space", input: `password="S3 CRET" port=4455`, expected: 'password="<redacted>" port=4455', secrets: ["S3", "CRET"] },
  { name: "form value, a cookie of several pairs", input: `cookie=a=${SECRET}1; b=${SECRET}2`, expected: "cookie=<redacted>", secrets: [SECRET] },
  { name: "form value, a Digest login", input: `Authorization=Digest username="u", response="${SECRET}"\nnext`, expected: "Authorization=<redacted>\nnext", secrets: [SECRET] },
  { name: "form value, a word after it that is prose", input: `authorization=token rejected by example.com`, expected: "authorization=<redacted> rejected by example.com", secrets: [] },
  { name: "form value, spaces around the =", input: `client_secret = ${SECRET} port = 4455`, expected: "client_secret = <redacted> port = 4455", secrets: [SECRET] },
  { name: "form value, spaces around the =, in quotes", input: `api_key = "S3 CRET" # console`, expected: 'api_key = "<redacted>" # console', secrets: ["S3", "CRET"] },
  { name: "git://", input: `git://user:${SECRET}@example.com/r`, expected: "git://example.com/r", secrets: [SECRET] },
  { name: "header, a cookie: several words, to the end of the line", input: `Cookie: a=${SECRET}1; b=${SECRET}2\nnext`, expected: "Cookie: <redacted>\nnext", secrets: [SECRET] },
  { name: "header, a key", input: `curl -H 'X-Api-Key: ${SECRET}' https://example.com/x: 403`, expected: "curl -H 'X-Api-Key: <redacted>' https://example.com/x: 403", secrets: [SECRET] },
  { name: "header, a token", input: `X-Auth-Token: ${SECRET} refused`, expected: "X-Auth-Token: <redacted> refused", secrets: [SECRET] },
  { name: "header, Basic, in lower case", input: `authorization: basic ${SECRET}==`, expected: "authorization: basic <redacted>", secrets: [SECRET] },
  { name: "header, Bearer", input: `curl -H 'Authorization: Bearer ${SECRET}' https://example.com/x: 403`, expected: "curl -H 'Authorization: Bearer <redacted>' https://example.com/x: 403", secrets: [SECRET] },
  { name: "header, Digest: several words, to the end of the line", input: `Authorization: Digest username="u", response="${SECRET}"\nnext`, expected: "Authorization: <redacted>\nnext", secrets: [SECRET] },
  { name: "header, X-Bearer", input: `Authorization: X-Bearer ${SECRET}`, expected: "Authorization: X-Bearer <redacted>", secrets: [SECRET] },
  { name: "http://", input: `http://user:${SECRET}@example.com/`, expected: "http://example.com/", secrets: [SECRET] },
  { name: "HTTPS:// upper case", input: `HTTPS://user:${SECRET}@example.com/x`, expected: "HTTPS://example.com/x", secrets: [SECRET] },
  { name: "IPv4 host", input: `https://user:${SECRET}@192.0.2.10:8443/x`, expected: "https://192.0.2.10:8443/x", secrets: [SECRET] },
  { name: "JSON header", input: `{"status":401,"authorization":"Bearer ${SECRET}","host":"example.com"}`, expected: '{"status":401,"authorization":"Bearer <redacted>","host":"example.com"}', secrets: [SECRET] },
  { name: "JSON key", input: `{"access_token": "${SECRET}", "expires_in": 3600}`, expected: '{"access_token": "<redacted>", "expires_in": 3600}', secrets: [SECRET] },
  { name: "JSON key, a list", input: `{"set-cookie":["a=${SECRET}1","b=${SECRET}2"],"status":200}`, expected: '{"set-cookie":<redacted>],"status":200}', secrets: [SECRET] },
  { name: "JSON key, a list over several lines", input: `{\n  "set-cookie": [\n    "a=${SECRET}1",\n    "b=${SECRET}2"\n  ],\n  "status": 200\n}`, expected: '{\n  "set-cookie": <redacted>\n  ],\n  "status": 200\n}', secrets: [SECRET] },
  { name: "JSON key, a list that never closes", input: `{"set-cookie":["a=${SECRET}\nnext line ] here`, expected: '{"set-cookie":<redacted>\nnext line ] here', secrets: [SECRET] },
  { name: "JSON key, a list with a ] in a value", input: `{"set-cookie":["a=[1]${SECRET}1","b=${SECRET}2"],"status":200}`, expected: '{"set-cookie":<redacted>],"status":200}', secrets: [SECRET] },
  { name: "JSON key, a number", input: '{"password":90210,"port":4455}', expected: '{"password":<redacted>,"port":4455}', secrets: ["90210"] },
  { name: "JSON key, a quote and a backslash in the value", input: '{"password":"S3\\"CRET\\\\","port":4455}', expected: '{"password":"<redacted>","port":4455}', secrets: ["S3", "CRET"] },
  { name: "JSON key, as Node prints an object", input: `{ clientSecret: '${SECRET}', port: 4455 }`, expected: "{ clientSecret: '<redacted>', port: 4455 }", secrets: [SECRET] },
  { name: "JSON key, camel case", input: `{"refreshToken":"${SECRET}"}`, expected: '{"refreshToken":"<redacted>"}', secrets: [SECRET] },
  { name: "JSON key, cut by the bound inside its value", input: `{"token":"${SECRET}${BIG}"}`, expected: '{"token":"<redacted>', secrets: [SECRET], bound: 100 },
  { name: "JSON key, no value to hide", input: '{"token":null,"secret":false,"password":"","signature":{"kind":"rsa"}}', expected: '{"token":null,"secret":false,"password":"","signature":{"kind":"rsa"}}', secrets: [] },
  { name: "JSON key, the value never closed", input: `{"token":"${SECRET} and more\nnext`, expected: '{"token":"<redacted>\nnext', secrets: [SECRET] },
  { name: "JSON key, with spaces in the value", input: `{"password":"S3 CRET","port":4455}`, expected: '{"password":"<redacted>","port":4455}', secrets: ["S3", "CRET"] },
  { name: "JSON string holding a header", input: `{"sent":"GET / HTTP/1.1\\r\\nAuthorization: Bearer ${SECRET}"}`, expected: '{"sent":"GET / HTTP/1.1\\r\\nAuthorization: Bearer <redacted>"}', secrets: [SECRET] },
  { name: "JSON string holding a query, & escaped", input: `{"url":"https://example.com/x?a=1\\u0026token=${SECRET}"}`, expected: '{"url":"https://example.com/x?a=1\\u0026token=<redacted>"}', secrets: [SECRET] },
  { name: "JSON string holding JSON", input: `{"body":"{\\"token\\":\\"${SECRET}\\",\\"port\\":1}"}`, expected: '{"body":"{\\"token\\":\\"<redacted>\\",\\"port\\":1}"}', secrets: [SECRET] },
  { name: "JSON string holding JSON, a list with a ] in a value", input: `{"body":"{\\"set-cookie\\":[\\"a=[1]${SECRET}1\\",\\"b=${SECRET}2\\"],\\"port\\":1}"}`, expected: '{"body":"{\\"set-cookie\\":<redacted>],\\"port\\":1}"}', secrets: [SECRET] },
  { name: "JSON-escaped URL", input: `{"remote":"https:\\/\\/user:${SECRET}@example.com\\/o\\/r.git","status":403}`, expected: '{"remote":"https:\\/\\/example.com\\/o\\/r.git","status":403}', secrets: [SECRET] },
  { name: "JSON-escaped URL, escaped twice", input: `https:\\\\/\\\\/user:${SECRET}@example.com\\\\/x`, expected: 'https:\\\\/\\\\/example.com\\\\/x', secrets: [SECRET] },
  { name: "JSON-escaped URL, no credential", input: '{"remote":"https:\\/\\/example.com\\/o\\/r.git"}', expected: '{"remote":"https:\\/\\/example.com\\/o\\/r.git"}', secrets: [] },
  { name: "list of headers", input: `["Host","example.com","Authorization","Bearer ${SECRET}","Accept","*/*"]`, expected: '["Host","example.com","Authorization","Bearer <redacted>","Accept","*/*"]', secrets: [SECRET] },
  { name: "list of headers, a cookie", input: `["Cookie","a=${SECRET}1; b=${SECRET}2","Accept","*/*"]`, expected: '["Cookie","<redacted>","Accept","*/*"]', secrets: [SECRET] },
  { name: "list of headers, as Node prints it", input: `[ 'X-Api-Key', '${SECRET}', 'Accept', '*/*' ]`, expected: "[ 'X-Api-Key', '<redacted>', 'Accept', '*/*' ]", secrets: [SECRET] },
  { name: "no over-removal: user@host in a file path", input: "/srv/backups/user@example.com/state.json", expected: "/srv/backups/user@example.com/state.json", secrets: [] }, // hygiene-allow: a look-alike the scrubber must leave whole
  { name: "one slash after a word that is no scheme", input: "read:/live/user@example.com/state.json", expected: "read:/live/user@example.com/state.json", secrets: [] }, // hygiene-allow: a look-alike the scrubber must leave whole
  { name: "one slash after the scheme", input: `fatal: https:/user:${SECRET}@example.com/o/r.git: 403`, expected: "fatal: https:/example.com/o/r.git: 403", secrets: [SECRET] },
  { name: "one slash after the scheme, a space in the password", input: "https:/user:S3 CRET@example.com/x", expected: "https:/example.com/x", secrets: ["S3", "CRET"] },
  { name: "one slash after the scheme, JSON-escaped", input: `https:\\/user:${SECRET}@example.com\\/x`, expected: 'https:\\/example.com\\/x', secrets: [SECRET] },
  { name: "one slash after the scheme, no credential", input: "https:/example.com/o/r.git", expected: "https:/example.com/o/r.git", secrets: [] },
  { name: "over-removal, the cost: an @ in a URL's path", input: "https://example.com/a@b/c", expected: "https://b/c", secrets: [] },
  { name: "over-removal, the cost: an address in a URL's query", input: "https://example.com/path?contact=ops@example.org", expected: "https://example.org", secrets: ["contact=ops"] }, // hygiene-allow: the over-removal a scrub that fails closed accepts
  { name: "over-removal, the cost: an address later in a URL's word, after a comma", input: "https://example.com,contact=ops@example.org", expected: "https://example.org", secrets: ["contact=ops"] }, // hygiene-allow: the over-removal a scrub that fails closed accepts
  { name: "password containing #", input: `https://user:S3#CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing %40", input: `https://user:S3%40CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing /", input: `https://user:S3/CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing ?", input: `https://user:S3?CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing @", input: `https://user:S3@CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing a backslash", input: `https://user:S3\\CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing a quote", input: `https://user:S3'CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password containing a space", input: `https://user:S3 CRET@example.com/x`, expected: "https://example.com/x", secrets: ["S3", "CRET"] },
  { name: "password with @ then /", input: "https://u:S3@CR/ET@example.com/repo.git", expected: "https://example.com/repo.git", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then / then ? then #", input: "https://u:S3@C/R?E#T@example.com/x", expected: "https://example.com/x", secrets: ["S3@C", "R?E", "E#T"] },
  { name: "password with @ then /, git://", input: "git://u:S3@CR/ET@example.com/r", expected: "git://example.com/r", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, inside parentheses", input: "(https://u:S3@CR/ET@example.com)", expected: "(https://example.com)", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, inside quotes", input: "fatal: 'https://u:S3@CR/ET@example.com/r.git/': 403", expected: "fatal: 'https://example.com/r.git/': 403", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, ssh://", input: "ssh://git:S3@CR/ET@example.com:22/r.git", expected: "ssh://example.com:22/r.git", secrets: ["S3", "CR/ET"] },
  { name: "password with @ then /, two URLs on one line", input: "a https://u:S3@CR/ET@example.com/r b https://v:S4@CR/ET@example.org/s c", expected: "a https://example.com/r b https://example.org/s c", secrets: ["S3", "S4", "CR/ET"] },
  { name: "password with a space, digits on both sides", input: "https://u:12345 67890@example.com/r", expected: "https://example.com/r", secrets: ["12345", "67890"] },
  { name: "password with a space, digits-only first part", input: "https://u:123 S3CRET@example.com/r", expected: "https://example.com/r", secrets: ["123", "S3CRET"] },
  { name: "percent-encoded query", input: `/go?u=https%3A%2F%2Fexample.com%2F%3Ftoken%3D${SECRET}%26fps%3D30 failed`, expected: "/go?u=https%3A%2F%2Fexample.com%2F%3Ftoken%3D<redacted>%26fps%3D30 failed", secrets: [SECRET] },
  { name: "percent-encoded query, encoded twice", input: `u=x%253Fa%253D1%2526key%253D${SECRET}%2526fps%253D30`, expected: "u=x%253Fa%253D1%2526key%253D<redacted>%2526fps%253D30", secrets: [SECRET] },
  { name: "plain user:pass", input: `https://user:${SECRET}@example.com/o/r.git`, expected: "https://example.com/o/r.git", secrets: [SECRET] },
  { name: "query value", input: `GET https://example.com/live?token=${SECRET}&fps=30 failed: 403`, expected: "GET https://example.com/live?token=<redacted>&fps=30 failed: 403", secrets: [SECRET] },
  { name: "query value before a URL with a credential", input: `token=${SECRET}1 for https://u:${SECRET}2@example.com/x`, expected: "token=<redacted> for https://example.com/x", secrets: [SECRET] },
  { name: "query value containing @: the URL rule and the name's both apply", input: "https://example.com/live?password=S3@CRET&fps=30 failed: 403", expected: "https://<redacted>&fps=30 failed: 403", secrets: ["S3", "CRET"] },
  { name: "query value containing a space, another pair after it", input: "srt://example.com:9000?passphrase=S3 CRET words&latency=200 failed", expected: "srt://example.com:9000?passphrase=<redacted>&latency=200 failed", secrets: ["S3", "CRET", "words"] },
  { name: "query value containing quotes, brackets and #", input: `https://example.com/live?token=S3'(x)#CRET failed`, expected: "https://example.com/live?token=<redacted> failed", secrets: ["S3", "CRET"] },
  { name: "query value inside parentheses, then a full stop", input: `(see https://example.com/live?token=${SECRET}).`, expected: "(see https://example.com/live?token=<redacted>).", secrets: [SECRET] },
  { name: "query value inside quotes", input: `open 'https://example.com/live?access_token=${SECRET}': 403`, expected: "open 'https://example.com/live?access_token=<redacted>': 403", secrets: [SECRET] },
  { name: "query value named key", input: `GET https://example.com/v3?part=id&key=${SECRET}: 403`, expected: "GET https://example.com/v3?part=id&key=<redacted>: 403", secrets: [SECRET] },
  { name: "query value of a signed link", input: `refused a redirect to https://example.com/a.jpg?X-Amz-Algorithm=AWS4&X-Amz-Credential=${SECRET}1%2Fs3&X-Amz-Expires=9&X-Amz-Signature=${SECRET}2`, expected: "refused a redirect to https://example.com/a.jpg?X-Amz-Algorithm=AWS4&X-Amz-Credential=<redacted>&X-Amz-Expires=9&X-Amz-Signature=<redacted>", secrets: [SECRET] },
  { name: "scp form with a secret", input: `git clone user:${SECRET}@example.com:o/r.git`, expected: "git clone example.com:o/r.git", secrets: [SECRET] },
  { name: "scp form with a secret, alone on the line", input: "u:S3CRET@example.com:repo.git", expected: "example.com:repo.git", secrets: ["S3CRET"] },
  { name: "scp form without a secret", input: "git clone git@example.com:o/r.git", expected: "git clone git@example.com:o/r.git", secrets: [] }, // hygiene-allow: scp form, no address
  { name: "ssh://", input: `ssh://git:${SECRET}@example.com:22/o/r.git`, expected: "ssh://example.com:22/o/r.git", secrets: [SECRET] },
  { name: "stream id, a publish login", input: `srt://example.com:8890?streamid=publish:cam:video:${SECRET}&latency=200 failed`, expected: "srt://example.com:8890?streamid=publish:cam:video:<redacted>&latency=200 failed", secrets: [SECRET] },
  { name: "stream id, a read login, percent-encoded", input: `srt://example.com:8890?streamid=read%3Acam%3Avideo%3A${SECRET} failed`, expected: "srt://example.com:8890?streamid=read%3Acam%3Avideo%3A<redacted> failed", secrets: [SECRET] },
  { name: "three URLs on one line", input: `a https://u:${SECRET}1@example.com/ b http://v:${SECRET}2@example.org/ c ssh://w:${SECRET}3@example.net/`, expected: "a https://example.com/ b http://example.org/ c ssh://example.net/", secrets: [SECRET] },
  { name: "token as the user name, cut by the bound inside it", input: "https://ghp_S3CRETTOKEN0123456789@github.com/o/r", expected: "https://", secrets: ["ghp_S3", "S3CRET", "TOKEN"], bound: 20 }, // hygiene-allow: a fake token on the host it is for
  { name: "two URLs on one line", input: `a https://u:${SECRET}1@example.com/ b http://v:${SECRET}2@example.org/ c`, expected: "a https://example.com/ b http://example.org/ c", secrets: [SECRET] },
  { name: "unparseable authority: a control character in the host", input: `https://user:${SECRET}@exa\u0001mple.com/x`, expected: "https:///x", secrets: [SECRET] },
  { name: "unparseable authority: a control character, no @", input: "https://exa\u0001mple.com/x", expected: "https:///x", secrets: [] },
  { name: "unparseable authority: an unbalanced bracket", input: `https://user:${SECRET}@[2001:db8::1/x`, expected: "https:///x", secrets: [SECRET] },
  { name: "URL at the end of a line", input: `fatal: https://u:${SECRET}@example.com\nnext`, expected: "fatal: https://example.com\nnext", secrets: [SECRET] },
  { name: "URL at the start of a line", input: `https://u:${SECRET}@example.com/ failed`, expected: "https://example.com/ failed", secrets: [SECRET] },
  { name: "URL followed by a comma", input: `see https://u:${SECRET}@example.com, then`, expected: "see https://example.com, then", secrets: [SECRET] },
  { name: "URL followed by a full stop", input: `at https://u:${SECRET}@example.com.`, expected: "at https://example.com.", secrets: [SECRET] },
  { name: "URL inside double quotes", input: `"https://u:${SECRET}@example.com/o/r.git"`, expected: '"https://example.com/o/r.git"', secrets: [SECRET] },
  { name: "URL inside parentheses", input: `(https://u:${SECRET}@example.com)`, expected: "(https://example.com)", secrets: [SECRET] },
  { name: "URL inside single quotes", input: `fatal: unable to access 'https://u:${SECRET}@example.com/o/r.git/': 403`, expected: "fatal: unable to access 'https://example.com/o/r.git/': 403", secrets: [SECRET] },
  { name: "user name containing +", input: `https://a+b:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "user name containing @", input: `https://me@example.org:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "user name containing a space", input: `https://us er:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "user name non-ASCII", input: `https://jürgen:${SECRET}@example.com/x`, expected: "https://example.com/x", secrets: [SECRET] },
  { name: "userinfo longer than 4096 across the cut", input: `fatal: https://u:${SECRET}${BIG}@example.com/`, expected: "fatal: https://", secrets: [SECRET], bound: 100 },
  { name: "userinfo longer than 4096 across the cut, a space in it", input: `fatal: https://u:S3 CRET${BIG}@example.com/`, expected: "fatal: https://", secrets: ["S3", "CRET"], bound: 100 },
  { name: "value that ends in a header's name", input: `GITHUB_TOKEN=x,cookie: a=${SECRET}`, expected: "GITHUB_TOKEN=<redacted>: <redacted>", secrets: [SECRET] },
  { name: "value that starts with a header", input: `GITHUB_TOKEN=cookie:a=${SECRET}1; b=${SECRET}2`, expected: "GITHUB_TOKEN=<redacted>", secrets: [SECRET] },
  { name: "x-access-token with no scheme", input: `remote x-access-token:${SECRET}@example.com/o/r.git: 403`, expected: "remote x-access-token:<redacted>@example.com/o/r.git: 403", secrets: [SECRET] },
  { name: "x-access-token with no scheme, an @ in the token", input: "x-access-token:S3@CRET@example.com/o/r.git", expected: "x-access-token:<redacted>@example.com/o/r.git", secrets: ["S3", "CRET"] },
  { name: "x-access-token with no scheme, cut by the bound before its @", input: `remote x-access-token:${SECRET}${BIG}@example.com/`, expected: "remote x-access-token:<redacted>", secrets: [SECRET], bound: 100 },
];

test("the credential table: rows sorted by name, each one once", () => {
  const names = ROWS.map((r) => r.name.toLowerCase());
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, names.length);
});

for (const row of ROWS) {
  test(`credential table: ${row.name}`, () => {
    const direct = row.cutTail ? withoutCredentials(withoutSeveredFirstLine(row.input, true)) : row.bound ? withoutCredentials(row.input, row.bound) : withoutCredentials(row.input);
    assert.equal(direct, row.expected);
    const paths: [string, string][] = [
      ["withoutCredentials", direct],
      ["scrub", row.cutTail ? scrub(withoutSeveredFirstLine(row.input, true), 100_000) : scrub(row.input, row.bound ?? 100_000)],
      ["the /log buffer", (addLogLine("info", row.cutTail ? withoutSeveredFirstLine(row.input, true) : row.input), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(row.input, row.cutTail === true))],
    ];
    for (const [path, out] of paths) for (const secret of row.secrets) assert.ok(!out.includes(secret), `${path} let ${JSON.stringify(secret)} through: ${JSON.stringify(out.slice(0, 200))}`);
  });
}

// A result-log tail (the last 4000 characters of a run's output) or a replayed update.log
// line can start anywhere inside a URL: cut at every offset from the scheme's first
// letter through the credential, no piece of the secret of 3 or more characters survives
// on any path.
const CUT_URL = "https://u:S3CRETW0RD@github.com/o/r.git"; // hygiene-allow: a fake credential on the host it is for
const CUT_SECRET = "S3CRETW0RD";
for (let offset = 0; offset <= 12; offset++) {
  test(`a tail cut ${offset} characters into a credentialled URL leaks no piece of it`, () => {
    const tail = `${CUT_URL.slice(offset)}/': 403\n[update] git fetch failed`;
    const outs: [string, string][] = [
      ["scrub", scrub(withoutSeveredFirstLine(tail, true), 100_000)],
      ["the /log buffer", (addLogLine("info", withoutSeveredFirstLine(tail, true)), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(tail, true))],
    ];
    for (const [path, out] of outs) {
      for (let k = 0; k + 3 <= CUT_SECRET.length; k++) {
        const piece = CUT_SECRET.slice(k, k + 3);
        assert.ok(!out.includes(piece), `${path}, cut at ${offset}: ${JSON.stringify(piece)} survived in ${JSON.stringify(out)}`);
      }
    }
  });
}

// Review 5's 43 inputs, and every table row, through all three paths in one loop: the
// paths may differ in how they hide a file path, never in a credential. Left out: a line
// break inside a password, which no rule here reads as one credential, and the reviewer's
// "//server/share@SEKRET", whose marker sits where a host goes.
const ATTACK: [string, string[]][] = [
  ["https://u:p\tSEKRETtab@host/r", ["SEKRETtab"]],
  ["https://u:SEK\u00a0RETnbsp@host/r", ["SEK", "RETnbsp"]],
  ['"https://u:SEK RETq@host"', ["SEK", "RETq"]],
  ["https://u:123 SEKRETdig@host/r", ["123", "SEKRETdig"]],
  ["https://u:12345 67890@host/r", ["12345", "67890"]],
  ["https://host/p#frag@x SEKfrag", []],
  ["https://u:SEK%40RET%2Fpct@host/r", ["SEK", "RET%2Fpct"]],
  ["https://ghp_SEKRETTOKEN@github.com/o/r.git", ["ghp_SEKRETTOKEN"]], // hygiene-allow: a fake token on the host it is for
  ["https://u:https://SEKRETurl@host/r", ["SEKRETurl"]],
  ["https://a.com/r?u=https://u:SEKRETnest@h/x", ["SEKRETnest"]],
  ["HTTPS://U:SEKRETcase@HOST/r", ["SEKRETcase"]],
  ["git+ssh://u:SEKRETgs@host/r", ["SEKRETgs"]],
  ["://u:SEKRETnoscheme@host/r", ["SEKRETnoscheme"]],
  ["https://u:SEKRETv6@[fe80::1%25eth0]:8080/r", ["SEKRETv6"]],
  ['{"remote":"https://u:SEKRETjson@h/r"}', ["SEKRETjson"]],
  ["<https://u:SEKRETangle@h/r>", ["SEKRETangle"]],
  ["url=https://u:SEKRETeq@h/r", ["SEKRETeq"]],
  ["git clone https://u:SEKRETclone@h/r.git dest", ["SEKRETclone"]],
  ["\\\\server\\share https://u:SEKRETunc@h", ["SEKRETunc"]],
  ["fatal: could not read Username for 'https://u:SEKRETquote@github.com': x", ["SEKRETquote"]], // hygiene-allow: a fake credential on the host it is for
  ["u:SEKRETscp@host:repo.git", ["SEKRETscp"]],
  ["https://u p:SEKRETspuser@host/r", ["SEKRETspuser"]],
  ["https://u:SEK?RETq2@host/r", ["SEK", "RETq2"]],
  ["https://u:SEK#RETh@host/r", ["SEK", "RETh"]],
  ["https://u:SEK/RETs@host/r", ["SEK", "RETs"]],
  ["ssh://git:SEKRETssh@host:22/r", ["SEKRETssh"]],
  ["(https://u:SEKRETparen@h)", ["SEKRETparen"]],
  ["https://u:SEKRET\u2028ls@host", ["SEKRET", "ls"]],
  ["https://u:SEKRET\u0085nel@host", ["SEKRET", "nel"]],
  ["https://u:SEKRETdup@h https://v:SEKRET2@h2", ["SEKRETdup", "SEKRET2"]],
  ["remote: https://user:SEKRETport@host:8443/path", ["SEKRETport"]],
  ["https://:SEKRETnouser@host/r", ["SEKRETnouser"]],
  ["https://u:SEKRET@@host/r", ["SEKRET"]],
  ["https://u:SEKRET@", ["SEKRET"]],
  ["https://SEKRETonly@", ["SEKRETonly"]],
];

test("every table row and review 5's inputs carry no credential on any of the three paths", () => {
  const all: [string, string[]][] = [...ATTACK, ...ROWS.filter((r) => !r.bound && !r.cutTail).map((r): [string, string[]] => [r.input, r.secrets])];
  for (const [input, secrets] of all) {
    const outs: [string, string][] = [
      ["scrub", scrub(input, 100_000)],
      ["the /log buffer", (addLogLine("info", input), getLogLines().at(-1)!.msg)],
      ["the result-log tail", replyText(withoutSeveredFirstLine(input, false))],
    ];
    for (const [path, out] of outs) for (const secret of secrets) assert.ok(!out.includes(secret), `${path} let ${JSON.stringify(secret)} through from ${JSON.stringify(input)}: ${JSON.stringify(out)}`);
  }
});

// Every name whose value is a credential: sorted, one per line.
for (const name of [
  "access_token",
  "api_key",
  "api_password",
  "api_token",
  "auth_token",
  "authorization",
  "aws_secret_access_key",
  "client_secret",
  "cloudflare_api_token",
  "cookie",
  "credential",
  "db_password",
  "device_code",
  "github_token",
  "hmac",
  "id_token",
  "jwt",
  "pass",
  "passphrase",
  "passwd",
  "password",
  "privateKey",
  "proxy-authorization",
  "pw",
  "pwd",
  "refresh_token",
  "safespace_id",
  "secret",
  "set-cookie",
  "sig",
  "signature",
  "streamKey",
  "token",
  "user_pass",
  "x-access-token",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-signature",
  "x-api-key",
  "x-auth-key",
  "x-auth-token",
  "x-device-token",
  "x-goog-api-key",
  "x-stage-update-token",
] as const) {
  test(`the value of ${name} is taken out of a query and of JSON`, () => {
    assert.equal(withoutCredentials(`/o?${name}=${SECRET}&fps=30 failed`), `/o?${name}=<redacted>&fps=30 failed`);
    assert.equal(withoutCredentials(`{"${name}":"${SECRET}","fps":30}`), `{"${name}":"<redacted>","fps":30}`);
  });
}

// Lines this app writes, and what it reads back, that name a token, a secret, a password or a
// key and hold none: whole on every path.
const APP_LINES = [
  '[cues] refused POST /api/cues/run/start: Authorization is not "Bearer <token>" — the scheme is part of the value',
  "[cues] refused GET /api/cues: no Authorization header",
  '[cues] minted a token for "Stream Deck"',
  "[cues] revoked a token",
  "[encryption] could not restrict encryption.key to its owner (EPERM); anyone who can read it can decrypt secrets.bin.",
  "[integration-manager] cleared 2 stored credential(s) on youtube: clientSecret, refreshToken",
  "[integration-manager] ignoring a non-string credential on obs: password arrived as number. ",
  "[integration-manager] PCO credential check failed: 401",
  "[kiosk-presence] 500 device secrets are already held, so the oldest are being dropped",
  "[output-helper] m1 showed a token other than the one pinned for screen s1, so it gets the holding screen",
  "[prodcom] hiding text that matches a keyword marked sensitive in ProdCom",
  "[publish] could not read the publishing token: ENOENT: no such file",
  "[secrets] save FAILED (EACCES). Nothing was changed in memory",
  "[sensource] token rejected 12s after issue — another instance may be using the same API client",
  "[shure:rx1] ch2 RF interference: RF_INT_DET=CRITICAL",
  "[video-import] 3 feeds added, passwords=0 ports=1",
  "[wireless] updateConnection — c1 patch keys: password, name",
  "[youtube] disconnected, refresh token cleared",
  "GET /api/plans?page_token=abc&key_frame=2&tokens=3&secretary=x&bypass=1 failed: 502",
  "SyntaxError: Unexpected token = in JSON at position 4",
  "GET /api/history/live?serviceKey=2026-12-27T15:00:00Z failed: 404",
  "[osc] auth: ok, sign=+ key=F13 code=ECONNREFUSED",
  '[pco] item {"key":"F13","code":"ENOENT","auth":"none","itemKey":"i1","timeSignature":"4/4","keySignature":"G"}',
  "[prodcom] unhandled frame type=none keys=token,body",
  '[publish] publicKey=abc123, sort key: name, unknown key "foo", 2 tokens used, pass: 12 of 14',
  "[shure:rx1] SAMPLE — unrecognized channel token: 4",
  '[wireless] {"highPass":80,"needsPassword":true,"tokenExpiresAt":1767000000,"token_type":"Bearer"}',
  'allowed ["authorization","content-type","x-api-key","accept"]',
  'patch ["password","port2"], pass = 12 of 14, key = F13, password => text',
  "srt://example.com:8890?streamid=publish:cam failed",
];
for (const line of APP_LINES) {
  test(`no over-removal: ${line}`, () => {
    addLogLine("info", line);
    assert.deepEqual([withoutCredentials(line), scrub(line), getLogLines().at(-1)!.msg, replyText(line)], [line, line, line, line]);
  });
}

// A line is scrubbed again wherever it is logged again.
test("text already scrubbed comes through as it is", () => {
  for (const text of ROWS.filter((r) => !/https?:.*<redacted>&|@/.test(r.expected)).map((r) => r.expected)) assert.equal(withoutCredentials(text), text);
});

// 1 MB of each character the parser stops on, and the shapes that make it look ahead,
// in time proportional to their length.
test("withoutCredentials, scrub: 1 MB of adversarial text in well under 500 ms each", () => {
  const MB = 1_000_000;
  const inputs = ["//".repeat(MB / 2), "@".repeat(MB), " ".repeat(MB), "x:" + "@".repeat(MB), "https://u:p ".repeat(MB / 12) + "@", "https://h ".repeat(MB / 10) + "a:b@", "a:@x".repeat(MB / 4), "https://u:p@[".repeat(MB / 13), "s://".repeat(MB / 4),
    "token".repeat(MB / 5), "token ".repeat(MB / 6), "token=".repeat(MB / 6), "token= ".repeat(MB / 7), '"token":'.repeat(MB / 8), "token:Bearer ".repeat(MB / 13), "token" + " ".repeat(MB), "token=" + "a".repeat(MB), "token=" + "'a".repeat(MB / 2), "token=" + ";".repeat(MB), 'token="' + "a".repeat(MB), 'token="a\n'.repeat(MB / 9), '"cookie":['.repeat(MB / 10), "cookie:\n".repeat(MB / 8), "x-access-token:@&".repeat(MB / 17), "x-access-token:" + "@".repeat(MB),
    "GITHUB_TOKEN=".repeat(MB / 13), '"cookie":a'.repeat(MB / 10), 
    "token%3Da%26".repeat(MB / 12), "token%3D".repeat(MB / 8), "token = ".repeat(MB / 8), "token" + " ".repeat(MB) + "=", "streamid=publish:a:b:".repeat(MB / 21), '"cookie","'.repeat(MB / 10), 
    '"cookie":[\n"a",'.repeat(MB / 15), '"cookie":["' + '",\n"'.repeat(MB / 5), 
    "cookie=".repeat(MB / 7), "cookie=a=;".repeat(MB / 10), "authorization=digest ".repeat(MB / 21), "?token=a ".repeat(MB / 9), "&token=a b" + "&".repeat(MB), 
    "\\".repeat(MB), "/" + "\\".repeat(MB), "\\/".repeat(MB / 2), "\\/\\/a@b".repeat(MB / 7), "https:/".repeat(MB / 7), "https:\\/\\/h" + "\\".repeat(MB), "a@b\\".repeat(MB / 4), "token" + "\\".repeat(MB)];
  for (const text of inputs) {
    for (const [fn, f] of [["withoutCredentials", withoutCredentials], ["scrub", (x: string) => scrub(x, 100_000)]] as const) {
      const t0 = performance.now();
      f(text);
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `${fn} took ${ms.toFixed(0)} ms on ${JSON.stringify(text.slice(0, 16))}...`);
    }
  }
});
