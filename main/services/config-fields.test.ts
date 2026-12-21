// config-fields.test.ts — the builders return the field objects the descriptors
// used to spell out, key for key. A placeholder that was not given is not a key
// at all: a descriptor compared with deepEqual tells `undefined` from absent.

import assert from "node:assert/strict";
import { test } from "node:test";

import { hostField, portField, secretField } from "./config-fields.js";

test("a host field is a text field keyed host", () => {
  assert.deepEqual(hostField("Smaart Host", "192.168.1.50"), { key: "host", label: "Smaart Host", type: "text", placeholder: "192.168.1.50" });
});

test("a port field is a number field keyed port", () => {
  assert.deepEqual(portField("API Port", "26000"), { key: "port", label: "API Port", type: "number", placeholder: "26000" });
});

test("a secret field is a password field under the key it is given", () => {
  assert.deepEqual(secretField("apiKey", "API Key", "(optional)"), { key: "apiKey", label: "API Key", type: "password", placeholder: "(optional)" });
});

test("no placeholder given means no placeholder key", () => {
  for (const f of [hostField("H"), portField("P"), secretField("k", "K")]) {
    assert.equal("placeholder" in f, false, JSON.stringify(f));
  }
});

test("key order is key, label, type, placeholder, as the descriptors wrote them", () => {
  assert.deepEqual(Object.keys(hostField("H", "p")), ["key", "label", "type", "placeholder"]);
});
