// The one constant-time comparison for a presented secret, and the gates on it.
//
// WHAT IS NOT TESTED, and why: the timing itself. The difference between a `===`
// that stops at the first byte and one that stops at the last is tens of
// nanoseconds, under a SHA-256 that costs far more and varies per call, so a
// statistical test would be a coin flip on a loaded CI box. And a test reading
// source for the word `timingSafeEqual` is satisfied by a comment.
//
// What holds it instead: each gate is driven for real while crypto.timingSafeEqual
// is spied on, and must hand it two 32-byte digests for a right secret and a
// wrong one alike. A bare `===` never calls it. The log gate, the screen device
// secret, a cue confirmation and an integration save's credential are pinned the
// same way in log-routes.test.ts, kiosk-devices-store.test.ts,
// routes/cue-routes.test.ts and settings-integration-writes.test.ts; the cue
// token is pinned here.
//
// Those pin the gates that exist. A new one written with `===` is caught by the
// scan at the end of this file, which lists every comparison of something named
// like a secret in main/ and the Worker against an exact allowed list.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import ts from "typescript";
import { REPO, scanSource } from "./fixtures/ast-scan.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("secret-compare-");

const { secretsMatch } = await import("./secret-compare.js");
const { cueTokens } = await import("./cue-tokens.js");

const digestLengths = (spy: { mock: { calls: { arguments: unknown[] }[] } }) =>
  spy.mock.calls.map((c) => [(c.arguments[0] as Buffer).length, (c.arguments[1] as Buffer).length]);

describe("secretsMatch", () => {
  test("the same secret matches, and anything else does not", () => {
    assert.equal(secretsMatch("tok-1", "tok-1"), true);
    for (const other of ["tok-2", "tok-", "tok-1 ", "", "tök-1", "tok-1\u0000"]) {
      assert.equal(secretsMatch(other, "tok-1"), false, JSON.stringify(other));
    }
  });

  test("secrets of different lengths are refused rather than thrown at", (t) => {
    const spy = t.mock.method(crypto, "timingSafeEqual");
    assert.equal(secretsMatch("t", "a-much-longer-stored-secret"), false);
    assert.deepEqual(digestLengths(spy), [[32, 32]]);
  });

  test("nothing stored, or a stored value that is not a string, matches nothing and does not throw", () => {
    assert.equal(secretsMatch("tok-1", undefined), false);
    assert.equal(secretsMatch("123", 123 as unknown as string), false);
  });
});

describe("a cue token is compared in constant time", () => {
  test("a right and a wrong token are both judged by timingSafeEqual, over 32-byte digests", async (t) => {
    const { secret } = await cueTokens.mint("the test");
    const spy = t.mock.method(crypto, "timingSafeEqual");
    assert.equal((await cueTokens.verify(secret))?.label, "the test");
    assert.equal(await cueTokens.verify(`${secret}x`), null);
    const sameLength = secret.slice(0, -1) + (secret.endsWith("a") ? "b" : "a");
    assert.equal(await cueTokens.verify(sameLength), null);
    // No token at all is refused before anything is compared.
    assert.equal(await cueTokens.verify(""), null);
    assert.equal(await cueTokens.verify(null), null);
    assert.deepEqual(digestLengths(spy), [[32, 32], [32, 32], [32, 32]]);
  });
});

// ── No secret is compared with `===` where a caller could time it ──────────────
//
// The spied tests pin the gates that exist; this catches a new one. It parses
// every non-test source file in main/ and the Worker's src/ (fixtures/ast-scan.ts)
// and lists each equality, `Object.is`, and string compare (STRING_COMPARES) with
// a side NAMED like a secret: the last word of its identifier, property, string
// key or `.get("…")` key is in SECRET_WORDS, plural or not. A literal, `undefined`
// or `typeof` side is a presence check and is not listed. The list must equal
// ALLOWED, where each entry says why it is not a presented secret.
//
// It goes by names: a secret in a variable called `s`, a lookup keyed by one, a
// `switch`, or `presented === expected` passes it.

const ROOTS = ["main", "publish/servicecue/src"];
const SECRET_WORDS = new Set(["apikey", "authorization", "bearer", "credential", "digest", "hash", "hmac", "nonce", "pass", "passphrase", "passwd", "password", "pin", "secret", "token"]);
const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const STRING_COMPARES = new Set(["endsWith", "includes", "indexOf", "lastIndexOf", "localeCompare", "startsWith"]);

/** Product source: no tests, no test fakes (`fixtures/`, `*-harness.ts`), no declarations. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "fixtures") out.push(...sourceFiles(rel));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|\.d\.ts$|-harness\.ts$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

/** Is any of these a secret's name? Its last word, or last two run together
 *  (`apiKey`), plural or not: `tokens` is a token, and `pass` is not `pas`. */
function secretLike(names: readonly string[]): boolean {
  return names.some((name) => {
    const w = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).filter(Boolean);
    return [w.at(-1) ?? "", w.slice(-2).join("")].some((x) => SECRET_WORDS.has(x) || SECRET_WORDS.has(x.replace(/s$/, "")));
  });
}

function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}

const FALLBACKS = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);

/** What an operand is called: `token`, `device.token`, `headers["authorization"]`,
 *  `token.trim()`, `bearer(req)`, `clean(x.token)` and `params.get("token")` are all
 *  named for what they read. `a ?? b` and `c ? a : b` carry both names. */
function namesOf(expr: ts.Expression): string[] {
  const e = unwrap(expr);
  if (ts.isIdentifier(e)) return [e.text];
  if (ts.isPropertyAccessExpression(e)) return [e.name.text];
  if (ts.isElementAccessExpression(e)) {
    const arg = e.argumentExpression;
    return ts.isStringLiteralLike(arg) ? [arg.text] : namesOf(e.expression);
  }
  if (ts.isBinaryExpression(e) && FALLBACKS.has(e.operatorToken.kind)) return [...namesOf(e.left), ...namesOf(e.right)];
  if (ts.isConditionalExpression(e)) return [...namesOf(e.whenTrue), ...namesOf(e.whenFalse)];
  if (ts.isCallExpression(e)) {
    const callee = unwrap(e.expression);
    const arg = e.arguments[0];
    // A key read by name: `params.get("token")`, `headers.get("authorization")`.
    const key = arg && ts.isStringLiteralLike(arg) ? [arg.text] : [];
    // A method on a secret is still the secret: `token.trim()`.
    if (ts.isPropertyAccessExpression(callee)) return [...key, ...namesOf(callee.expression)];
    // A function of a secret is still the secret: `clean(token)`, `bearer(req)`.
    if (ts.isIdentifier(callee)) return [callee.text, ...key, ...(arg ? namesOf(arg) : [])];
  }
  return [];
}

const PRESENCE = new Set([ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.TypeOfExpression, ts.SyntaxKind.VoidExpression]);

/** A literal, `undefined`, `void 0` or a `typeof`: a presence or shape check. */
function notASecret(expr: ts.Expression): boolean {
  const e = unwrap(expr);
  return ts.isLiteralExpression(e) || PRESENCE.has(e.kind) || (ts.isIdentifier(e) && e.text === "undefined") || (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand));
}

/** A comparison with a side named like a secret. */
function comparesSecrets(node: ts.Node): boolean {
  const named = (a: ts.Expression, b: ts.Expression) => !notASecret(a) && !notASecret(b) && (secretLike(namesOf(a)) || secretLike(namesOf(b)));
  if (ts.isBinaryExpression(node)) return EQUALITY.has(node.operatorToken.kind) && named(node.left, node.right);
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrap(node.expression);
  const [a, b] = node.arguments;
  if (!ts.isPropertyAccessExpression(callee) || !a) return false;
  if (callee.name.text === "is" && ts.isIdentifier(callee.expression) && callee.expression.text === "Object") return !!b && named(a, b);
  return STRING_COMPARES.has(callee.name.text) && named(callee.expression, a);
}

/** Every comparison in `file` with a side named like a secret, as `<file>:<function>: <expression>`. */
const secretComparisonsIn = (file: string, text?: string): string[] =>
  scanSource(file, comparesSecrets, text).map(({ node, at }) => `${at}: ${node.getText().replace(/\s+/g, " ")}`);

// Each entry: the comparison, then why it is not a presented secret timed by a
// caller. Sorted, one per line: two branches adding different entries merge
// without a conflict, and an add plus a remove is not the same as no change. The
// scan is a multiset: two equal comparisons in one function are two entries.
const CONTENT_HASH = "a content hash of a public document or image, to skip sending it again; not a secret";
const STORED_PLOT_LINK = "the server's own StagePlots link secrets, matched against its pending-removal queue; no request carries one";
const ALLOWED: readonly (readonly [site: string, reason: string])[] = [
  ["main/services/integration-manager.ts:setConfig: clearedSecrets.includes(k)", "a list of credential key names, not their values"],
  ["main/services/pco-path.ts:constructor: token !== CHECKED", "a private brand symbol proving a path part was checked, not a credential"],
  ["main/services/resi-service.ts:configure: nextPass !== this.password", "the saved password against the one the running client holds; both are the server's own"],
  ["main/services/resi-service.ts:isAccount: password === this.password", "whether a fetched login token still belongs to the configured account; both sides are stored"],
  ["main/services/sensource-service.ts:sessionFor: s.cfg.apiToken === cfg.apiToken", "whether a Test reuses the live or spare session for the same stored credentials; both sides are the server's own"],
  ["main/services/sensource-service.ts:sessionFor: s.cfg.clientSecret === cfg.clientSecret", "whether a Test reuses the live or spare session for the same stored credentials; both sides are the server's own"],
  ["main/services/servicecue-publisher.ts:already: run.refused.get(doc) === hash", CONTENT_HASH],
  ["main/services/servicecue-publisher.ts:already: run.refused.get(key) === hash", CONTENT_HASH],
  ["main/services/servicecue-publisher.ts:already: run.sent.get(doc) === hash", CONTENT_HASH],
  ["main/services/servicecue-publisher.ts:already: run.sent.get(key) === hash", CONTENT_HASH],
  ["main/services/servicecue-publisher.ts:trickleRun: run.trickling === pass", "a Promise for the trickle loop's current pass, not a password"],
  ["main/services/stage-controller.ts:rollBack: entry.owner === token", "a Symbol naming which write owns a field, not a credential"],
  ["main/services/stageplots-doc.ts:sortPending: a.secret.localeCompare(b.secret)", "orders the queue of StagePlots link secrets the server made; nothing is presented"],
  ["main/services/stageplots-publish.ts:isGone: g.secret === e.secret", STORED_PLOT_LINK],
  ["main/services/stageplots-publish.ts:isStuck: g.secret === e.secret", STORED_PLOT_LINK],
  ["main/services/stageplots-publish.ts:promote: e.secret === secret", STORED_PLOT_LINK],
  ["main/services/stageplots-publish.ts:regenerate: e.secret === pub.secret", STORED_PLOT_LINK],
  ["main/services/stageplots-publish.ts:sendFresh: e.secret === secret", STORED_PLOT_LINK],
  ["main/services/stageplots-publish.ts:sendVenue: opts.required.includes(u.hash)", CONTENT_HASH],
  ["main/services/stageplots-publish.ts:takeBack: e.secret === secret", STORED_PLOT_LINK],
  ["main/services/stageplots-publish.ts:takeBack: e.secret === secret", STORED_PLOT_LINK],
  ["main/services/video/probe-scheduler.ts:sameTarget: a.password === b.password", "two stored feed targets, compared to decide whether to probe again; neither is presented"],
];

describe("secrets are compared with secretsMatch", () => {
  test("every other comparison of something named like a secret is listed, with its reason", () => {
    const found = ROOTS.flatMap(sourceFiles)
      .flatMap((f) => secretComparisonsIn(f))
      .sort();
    const sites = ALLOWED.map(([site]) => site);
    assert.deepEqual(found, sites);
    assert.deepEqual(sites, [...sites].sort(), "ALLOWED is not sorted");
  });

  test("the scan sees each shape it claims to, and nothing in a comment or a string", () => {
    const sample = `
      // token === presented
      const note = "token === presented";
      function gate(token: string, presented: string, device: { token: string }, headers: Record<string, string>, tokens: string[], tokenId: number) {
        if (token === presented) return 1;
        if (device.token !== presented) return 2;
        if (headers["authorization"] == presented) return 3;
        if (bearer(presented) != device.token) return 4;
        if (presented.trim() === apiKey) return 5;
        if (presented.startsWith(token)) return 6;
        if (tokens.includes(presented)) return 7;
        if ((presented as string)! === secrets[0]) return 8;
        if (token === "" || token !== undefined || typeof token === "string" || token === null || \`\${token}\` === "x") return 9;
        if (tokens.length === 0 || tokenId === 3 || headers.authorization.startsWith("Bearer ")) return 10;
        if (presented === (stored.token ?? "")) return 11;
        if (url.searchParams.get("token") === expected) return 12;
        if (Object.is(presented, token)) return 13;
        if (pass === presented || t.hash === hash) return 14;
        if (clean(presented) === (ok ? device.token : fallback)) return 15;
      }`;
    assert.deepEqual(secretComparisonsIn("sample.ts", sample), [
      "sample.ts:gate: token === presented",
      "sample.ts:gate: device.token !== presented",
      'sample.ts:gate: headers["authorization"] == presented',
      "sample.ts:gate: bearer(presented) != device.token",
      "sample.ts:gate: presented.trim() === apiKey",
      "sample.ts:gate: presented.startsWith(token)",
      "sample.ts:gate: tokens.includes(presented)",
      "sample.ts:gate: (presented as string)! === secrets[0]",
      'sample.ts:gate: presented === (stored.token ?? "")',
      'sample.ts:gate: url.searchParams.get("token") === expected',
      "sample.ts:gate: Object.is(presented, token)",
      "sample.ts:gate: pass === presented",
      "sample.ts:gate: t.hash === hash",
      "sample.ts:gate: clean(presented) === (ok ? device.token : fallback)",
    ]);
  });
});
